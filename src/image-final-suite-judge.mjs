import { execFile } from "node:child_process";
import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createChatCompletion } from "./api-client.mjs";
import { extractJsonObject } from "./contracts.mjs";
import { readJson, writeJson, writeText } from "./files.mjs";
import {
  mapReplayVirtualTimeToVideoMs,
  readReplayTimingArtifact,
  replayTimingSidecarPath
} from "./replay-timing.mjs";
import {
  matchedReplayProbeTiming,
  readReplayProbeEvidence,
  replayProbeEvidencePath
} from "./replay-probe-evidence.mjs";
import {
  buildTargetImageParts,
  prepareTargetFrameEvidence
} from "./target-frame-evidence.mjs";
import { traceObservation } from "./trace-observation.mjs";

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT_PATH = join(
  HERE,
  "..",
  "prompts",
  "final-suite-image-review.system.md"
);
// The router's JSON body includes base64 overhead. Keep encoded JPEG payloads
// below ~3 MB while preserving the selected frame sequence and native size.
const DEFAULT_MAX_TARGET_FRAME_BYTES = 2_250_000;

export async function judgeFinalTraceSuiteImageReview({
  profile,
  suite,
  selectionReport,
  videoDir,
  runDir,
  targetIdsByTrace = null,
  resume = false,
  onProgress = () => {}
}) {
  validateInputs(suite, selectionReport);
  assertImageJudgeModel(profile.model);
  const absoluteVideoDir = resolve(videoDir);
  const absoluteRunDir = resolve(runDir);
  const systemPrompt = await readFile(SYSTEM_PROMPT_PATH, "utf8");
  const catalog = new Map(suite.evaluationCatalog.map((entry) => [entry.targetId, entry]));
  const selectedByName = new Map(
    selectionReport.selected.map((entry) => [entry.outputTraceName, entry])
  );
  const effectiveSelectionReport = structuredClone(selectionReport);
  const results = [];

  for (const [index, trace] of suite.traces.entries()) {
    const stem = `${String(index + 1).padStart(2, "0")}-${safeName(trace.name)}`;
    const selection = selectedByName.get(trace.name);
    const requestedTargetIds = targetIdsForTrace(targetIdsByTrace, trace.name);
    const baseTargets = (trace.coverage || []).filter(
      (targetId) => requestedTargetIds === null || requestedTargetIds.has(targetId)
    ).map((targetId) => {
      const entry = catalog.get(targetId);
      if (!entry) throw new Error(`trace ${trace.name} references unknown target ${targetId}`);
      return compactTarget(entry);
    });
    if (baseTargets.length === 0) continue;
    const inputVideo = await findReplayVideo(absoluteVideoDir, stem);
    const [replayTiming, probeEvidence, durationMs] = await Promise.all([
      readReplayTimingArtifact(inputVideo),
      readReplayProbeEvidence(inputVideo),
      probeDurationMs(inputVideo)
    ]);
    if (!replayTiming) {
      throw new Error(`missing exact replay timing sidecar ${replayTimingSidecarPath(inputVideo)}`);
    }
    const assignedTargets = [];
    for (const target of baseTargets) {
      const enriched = enrichSameReplayTargetTiming(target, {
        trace,
        replayTiming,
        probeEvidence,
        durationMs
      });
      if (enriched.triggerTiming) {
        assignedTargets.push(enriched);
      } else {
        markReplayTraceIssue(
          effectiveSelectionReport,
          target.targetId,
          target.verificationMode === "visual_fallback"
            ? "The final replay has no valid observation marker timing for offline frame evidence."
            : "The source Probe did not pass again in this exact final replay, so no VLM outcome verdict was requested."
        );
      }
    }

    const resultPath = join(absoluteRunDir, "results", `${stem}.judge.json`);
    if (resume && await exists(resultPath)) {
      const saved = validateImageJudgeResult(
        await readJson(resultPath),
        assignedTargets.map((target) => target.targetId)
      );
      results.push(saved);
      onProgress({ type: "resumed", index, total: suite.traces.length, trace, result: saved });
      continue;
    }
    if (assignedTargets.length === 0) {
      onProgress({
        type: "completed",
        index,
        total: suite.traces.length,
        trace,
        result: { targetResults: [] }
      });
      continue;
    }

    const traceInput = {
      version: 2,
      traceIndex: index + 1,
      traceName: trace.name,
      purpose: trace.purpose || "",
      assignedTargetCount: assignedTargets.length,
      assignedTargets,
      evidenceTransport: "target_specific_image_list",
      timing: {
        mapping: "same_replay_probe_recorded_piecewise_to_decoded_frame_pts",
        replayTimingSidecar: replayTimingSidecarPath(inputVideo),
        replayProbeEvidence: replayProbeEvidencePath(inputVideo),
        screenshotDuringReplay: false,
        temporalInterpolation: false
      },
      replay: {
        durationMs,
        plannedDurationMs: selection?.replayDurationMs ?? null,
        sourceVideo: inputVideo
      }
    };
    await writeJson(join(absoluteRunDir, "inputs", `${stem}.input.json`), traceInput);
    onProgress({
      type: "judging",
      index,
      total: suite.traces.length,
      trace,
      durationMs,
      targetCount: assignedTargets.length,
      batchCount: assignedTargets.length,
      mediaTransport: "target_specific_image_list"
    });

    const targetResults = [];
    const frameEvidenceByTarget = {};
    for (const [targetIndex, target] of assignedTargets.entries()) {
      const suffix = `target-${String(targetIndex + 1).padStart(3, "0")}-${safeName(target.targetId)}`;
      const batchResultPath = join(absoluteRunDir, "batches", `${stem}.${suffix}.judge.json`);
      if (resume && await exists(batchResultPath)) {
        const saved = validateImageJudgeResult(await readJson(batchResultPath), [target.targetId]);
        targetResults.push(saved.targetResults[0]);
        onProgress({
          type: "resumed_batch", index, total: suite.traces.length, trace,
          batchIndex: targetIndex, batchCount: assignedTargets.length
        });
        continue;
      }
      const frameEvidence = await prepareTargetFrameEvidence({
        videoPath: inputVideo,
        outputDir: join(absoluteRunDir, "frames", stem, safeName(target.targetId)),
        triggerTimeMs: target.triggerTiming.videoTimeMs,
        attentionWindowMs: target.triggerTiming.attentionWindowMs,
        maxFrames: Number(profile.maxTargetFrames || 48),
        maxTotalBytes: Math.min(
          Number(profile.maxTargetFrameBytes || DEFAULT_MAX_TARGET_FRAME_BYTES),
          DEFAULT_MAX_TARGET_FRAME_BYTES
        ),
        denseFps: Number(profile.targetDenseFps || 30),
        tailFps: Number(profile.targetTailFps || 10)
      });
      frameEvidenceByTarget[target.targetId] = frameEvidence.manifestPath;
      const targetMetadata = {
        ...traceInput,
        assignedTargetCount: 1,
        assignedTargets: [target],
        targetFrameEvidence: {
          manifest: frameEvidence.manifestPath,
          source: frameEvidence.source,
          selection: frameEvidence.selection,
          extraction: frameEvidence.extraction,
          totalBytes: frameEvidence.totalBytes,
          submittedFrames: frameEvidence.frames.map(({ path, ...frame }) => frame)
        }
      };
      await writeJson(join(absoluteRunDir, "inputs", `${stem}.${suffix}.input.json`), targetMetadata);
      onProgress({
        type: "judging_batch",
        index,
        total: suite.traces.length,
        trace,
        batchIndex: targetIndex,
        batchCount: assignedTargets.length,
        targetCount: 1,
        frameCount: frameEvidence.frames.length,
        sourceFrameCount: frameEvidence.source.decodedFrameCount,
        samplingMode: frameEvidence.selection.mode,
        timestampBasis: frameEvidence.selection.timestampBasis,
        triggerTimingHintsAvailable: 1,
        jpegQuality: frameEvidence.extraction.jpegQuality,
        scaled: frameEvidence.extraction.spatiallyScaled
      });
      const imageParts = await buildTargetImageParts(frameEvidence);
      const response = await createChatCompletion(
        {
          ...profile,
          jsonMode: false,
          stream: false,
          temperature: undefined,
          maxTokens: Math.min(2500, Math.max(1200, Number(profile.maxTokens || 1800))),
          timeoutMs: Math.max(Number(profile.timeoutMs || 0), 180000)
        },
        [
          { role: "system", content: systemPrompt },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: [
                  "Judge one benchmark requirement from an ordered image sequence extracted after replay completed.",
                  "The source Probe passed in this exact recorded replay. Judge only whether the expected visible outcome occurred.",
                  "Each image label gives its actual decoded video PTS and exact delta from the Probe trigger. Images are non-uniformly sampled; never derive time from image index or average FPS.",
                  "Inspect the dense images around delta 0 first, then the later tail images. Cite the submitted frame indices and PTS used for the verdict.",
                  JSON.stringify(targetMetadata, null, 2)
                ].join("\n\n")
              },
              ...imageParts
            ]
          }
        ],
        `Final Suite Image Judge ${trace.name} ${target.targetId}`
      );
      await writeText(join(absoluteRunDir, "raw", `${stem}.${suffix}.raw.txt`), response.text);
      await writeJson(join(absoluteRunDir, "raw", `${stem}.${suffix}.response.json`), response.payload);
      const validated = validateImageJudgeResult(
        extractJsonObject(response.text, `Final Suite Image Judge ${trace.name} ${target.targetId}`),
        [target.targetId]
      );
      await writeJson(batchResultPath, validated);
      targetResults.push(validated.targetResults[0]);
    }

    const validated = validateImageJudgeResult({
      version: 2,
      targetResults,
      summary: `Judged ${targetResults.length} target-specific frame sequence(s).`
    }, assignedTargets.map((target) => target.targetId));
    validated.traceIndex = index + 1;
    validated.traceName = trace.name;
    validated.videoPath = inputVideo;
    validated.videoDurationMs = durationMs;
    validated.audioAvailable = false;
    validated.mediaTransport = "target_specific_image_list";
    validated.frameEvidenceByTarget = frameEvidenceByTarget;
    validated.plannedDurationMs = selection?.replayDurationMs ?? null;
    await writeJson(resultPath, validated);
    results.push(validated);
    onProgress({ type: "completed", index, total: suite.traces.length, trace, result: validated });
  }

  return { results, selectionReport: effectiveSelectionReport };
}

export function enrichSameReplayTargetTiming(target, {
  trace,
  replayTiming,
  probeEvidence,
  durationMs
}) {
  let virtualTriggerMs = null;
  let basis = null;
  if (target.verificationMode === "visual_fallback") {
    const observation = traceObservation(trace);
    virtualTriggerMs = observation?.markerTimeMs ?? null;
    basis = observation ? "same_replay_trace_observation_marker" : null;
  } else if (target.probeId) {
    const matched = matchedReplayProbeTiming(probeEvidence, target.probeId);
    virtualTriggerMs = matched?.atMs ?? null;
    basis = matched?.basis ?? null;
  }
  if (virtualTriggerMs === null || virtualTriggerMs === undefined ||
      !Number.isFinite(Number(virtualTriggerMs))) return { ...target };
  const videoTimeMs = mapReplayVirtualTimeToVideoMs(replayTiming, virtualTriggerMs, {
    submittedVideoDurationMs: durationMs
  });
  if (videoTimeMs === null) return { ...target };
  const observationMs = Math.max(1500, Math.min(
    5000,
    Number(target.recommendedObservationMs || trace?.timing?.postTriggerObservationMs || 2500)
  ));
  const startMs = mapReplayVirtualTimeToVideoMs(
    replayTiming,
    Math.max(0, virtualTriggerMs - 350),
    { submittedVideoDurationMs: durationMs }
  ) ?? Math.max(0, videoTimeMs - 350);
  const endMs = mapReplayVirtualTimeToVideoMs(
    replayTiming,
    virtualTriggerMs + observationMs,
    { submittedVideoDurationMs: durationMs }
  ) ?? Math.min(durationMs, videoTimeMs + observationMs);
  return {
    ...target,
    triggerTiming: {
      status: "confirmed_same_replay",
      probeId: target.probeId,
      replayVirtualTimeMs: Math.round(virtualTriggerMs),
      videoTimeMs,
      videoTimeSeconds: round(videoTimeMs / 1000, 3),
      approximateVideoTimeMs: videoTimeMs,
      approximateVideoTimeSeconds: round(videoTimeMs / 1000, 3),
      attentionWindowMs: [Math.round(startMs), Math.round(Math.min(durationMs, endMs))],
      attentionWindowSeconds: [
        round(startMs / 1000, 3),
        round(Math.min(durationMs, endMs) / 1000, 3)
      ],
      basis,
      mapping: "same_replay_probe_recorded_piecewise",
      mappingVersion: replayTiming.version,
      toleranceMs: Math.max(
        80,
        Math.ceil(Number(replayTiming.video?.frameDurationMs || 0) * 2)
      )
    }
  };
}

function targetIdsForTrace(targetIdsByTrace, traceName) {
  if (targetIdsByTrace === null || targetIdsByTrace === undefined) return null;
  const values = targetIdsByTrace instanceof Map
    ? targetIdsByTrace.get(traceName)
    : targetIdsByTrace[traceName];
  return new Set(Array.isArray(values) ? values : values instanceof Set ? values : []);
}

export function validateImageJudgeResult(result, expectedTargetIds) {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("image judge result must be an object");
  }
  if (![1, 2].includes(result.version)) throw new Error("image judge result.version must be 2");
  if (!Array.isArray(result.targetResults)) throw new Error("targetResults must be an array");
  const expected = new Set(expectedTargetIds);
  const seen = new Set();
  for (const item of result.targetResults) {
    if (!expected.has(item?.targetId)) throw new Error(`unknown judged target ${item?.targetId}`);
    if (seen.has(item.targetId)) throw new Error(`duplicate judged target ${item.targetId}`);
    if (!new Set(["pass", "fail"]).has(item.status)) {
      throw new Error(`target ${item.targetId} status must be pass or fail`);
    }
    if (typeof item.evidence !== "string" || !item.evidence.trim()) {
      throw new Error(`target ${item.targetId} requires concise evidence`);
    }
    if (!Array.isArray(item.evidenceFrameIndices) || item.evidenceFrameIndices.length === 0 ||
        item.evidenceFrameIndices.some((value) => !Number.isInteger(Number(value)) || Number(value) < 1)) {
      throw new Error(`target ${item.targetId} requires evidenceFrameIndices`);
    }
    if (!Array.isArray(item.evidenceFrameTimesMs) ||
        item.evidenceFrameTimesMs.length !== item.evidenceFrameIndices.length ||
        item.evidenceFrameTimesMs.some((value) => !Number.isFinite(Number(value)) || Number(value) < 0)) {
      throw new Error(`target ${item.targetId} requires aligned evidenceFrameTimesMs`);
    }
    const confidence = Number(item.confidence);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new Error(`target ${item.targetId} confidence must be in 0..1`);
    }
    item.startMs = Math.min(...item.evidenceFrameTimesMs.map(Number));
    item.endMs = Math.max(...item.evidenceFrameTimesMs.map(Number));
    seen.add(item.targetId);
  }
  for (const targetId of expected) {
    if (!seen.has(targetId)) throw new Error(`judge omitted ${targetId}`);
  }
  if (typeof result.summary !== "string" || !result.summary.trim()) {
    throw new Error("image judge summary is required");
  }
  return result;
}

function compactTarget(entry) {
  const scenario = entry.scenario || {};
  return {
    targetId: entry.targetId,
    probeId: entry.probeId || null,
    assertion: entry.assertion || null,
    requirement: scenario.originalTarget || entry.purpose || "",
    condition: scenario.targetCondition || scenario.triggerState?.description || "",
    triggerState: scenario.triggerState?.description || "",
    expectedOutcome: scenario.expectedOutcome?.description || "",
    recommendedObservationMs: positiveOrNull(scenario.observationPlan?.recommendedDurationMs),
    verificationMode: entry.verificationMode || "source_probe",
    visualProbe: entry.verificationMode === "visual_fallback" ? entry.visualProbe || null : null
  };
}

function markReplayTraceIssue(selectionReport, targetId, reason) {
  for (const row of selectionReport.coverage || []) {
    if (row.targetId !== targetId) continue;
    row.status = "replay_trace_issue";
    row.requirementSatisfied = false;
    row.reason = reason;
    row.failureClassification = {
      classification: "replay_trace_issue",
      reason
    };
  }
}

function validateInputs(suite, selectionReport) {
  if (!Array.isArray(suite?.traces) || !Array.isArray(suite?.evaluationCatalog)) {
    throw new Error("final Trace Suite requires traces and evaluationCatalog arrays");
  }
  if (!Array.isArray(selectionReport?.selected) || !Array.isArray(selectionReport?.coverage)) {
    throw new Error("final selection report requires selected and coverage arrays");
  }
}

function assertImageJudgeModel(model) {
  const value = String(model || "").trim().toLowerCase();
  if (value !== "gpt-5.6-sol" && !value.endsWith("/gpt-5.6-sol")) {
    throw new Error(`v8.3 final Judge requires gpt-5.6-sol, received ${JSON.stringify(model)}`);
  }
}

async function findReplayVideo(videoDir, stem) {
  for (const extension of [".webm", ".mp4", ".mov"]) {
    const path = join(videoDir, `${stem}${extension}`);
    if (await exists(path)) return path;
  }
  throw new Error(`missing replay video ${join(videoDir, `${stem}.webm`)}`);
}

async function probeDurationMs(path) {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1", path
  ]);
  const durationMs = Math.round(Number(stdout.trim()) * 1000);
  if (!(durationMs > 0)) throw new Error(`ffprobe returned no positive duration for ${path}`);
  return durationMs;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function safeName(value) {
  return String(value || "trace").toLowerCase().replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "trace";
}

function positiveOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round((Number(value) + Number.EPSILON) * factor) / factor;
}
