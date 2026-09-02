import { execFile } from "node:child_process";
import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createChatCompletion } from "./api-client.mjs";
import { probeMediaStreams } from "./audio-capture.mjs";
import { extractJsonObject } from "./contracts.mjs";
import { readJson, writeJson, writeText } from "./files.mjs";
import {
  mapReplayVirtualTimeToVideoMs,
  readReplayTimingArtifact,
  replayTimingSidecarPath
} from "./replay-timing.mjs";
import {
  readReplayProbeEvidence,
  replayProbeEvidencePath
} from "./replay-probe-evidence.mjs";
import {
  enrichSameReplayTargetTiming,
  judgeFinalTraceSuiteImageReview
} from "./image-final-suite-judge.mjs";

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT_PATH = join(HERE, "..", "prompts", "final-suite-judge.system.md");
const VISUAL_QUALITY_RUBRIC_PATH = join(
  HERE,
  "..",
  "rubrics",
  "final-video-visual-quality.md"
);
const VISUAL_QUALITY_RUBRIC_VERSION = 2;
const VISUAL_QUALITY_SCORE_RANGE = Object.freeze({ minimum: 0, maximum: 50 });
const DEFAULT_MAX_SUBMISSION_VIDEO_BYTES = 2.5 * 1024 * 1024;
const SUBMISSION_TRANSCODE_CACHE_VERSION = 1;
const SUBMISSION_TRANSCODE_PROFILES = Object.freeze([
  Object.freeze({ name: "native-quality", crf: 23, maxWidth: null, maxFps: null }),
  Object.freeze({ name: "native-compact", crf: 30, maxWidth: null, maxFps: null }),
  Object.freeze({ name: "width-960", crf: 30, maxWidth: 960, maxFps: null }),
  Object.freeze({ name: "width-960-fps-18", crf: 30, maxWidth: 960, maxFps: 18 }),
  Object.freeze({ name: "width-640-fps-12", crf: 30, maxWidth: 640, maxFps: 12 })
]);

async function loadFinalSuiteSystemPrompt() {
  const [judgePrompt, visualQualityRubric] = await Promise.all([
    readFile(SYSTEM_PROMPT_PATH, "utf8"),
    readFile(VISUAL_QUALITY_RUBRIC_PATH, "utf8")
  ]);
  return [
    judgePrompt.trim(),
    "SEPARATE FULL-REPLAY VISUAL-QUALITY RUBRIC (apply only when visualQualityAssessment.required is true):",
    visualQualityRubric.trim()
  ].join("\n\n");
}

export async function judgeFinalTraceSuite({
  profile,
  suite,
  selectionReport,
  videoDir,
  runDir,
  resume = false,
  onProgress = () => {}
}) {
  const absoluteRunDir = resolve(runDir);
  const primary = await judgeFinalTraceSuiteVideoPrimary({
    profile,
    suite,
    selectionReport,
    videoDir,
    runDir: join(absoluteRunDir, "video-primary"),
    resume,
    onProgress: stageProgress(onProgress, "video_primary")
  });
  const primaryReport = aggregateFinalSuiteJudgments({
    suite,
    selectionReport: primary.selectionReport,
    results: primary.results
  });
  const targetIdsByTrace = collectImageReviewTargets(primaryReport, primary.results);
  const requestedTargetIds = new Set(Object.values(targetIdsByTrace).flat());

  let reviewResults = [];
  if (requestedTargetIds.size > 0) {
    const imageReview = await judgeFinalTraceSuiteImageReview({
      profile: {
        ...profile,
        model: profile.imageReviewModel || "gpt-5.6-sol"
      },
      suite,
      selectionReport: primary.selectionReport,
      videoDir,
      runDir: join(absoluteRunDir, "image-review"),
      targetIdsByTrace,
      resume,
      onProgress: stageProgress(onProgress, "image_review")
    });
    reviewResults = imageReview.results;
  }

  const results = mergeVideoAndImageReviewResults(primary.results, reviewResults, {
    requestedTargetIds
  });
  for (const result of results) {
    const stem = `${String(result.traceIndex).padStart(2, "0")}-${safeName(result.traceName)}`;
    await writeJson(join(absoluteRunDir, "results", `${stem}.judge.json`), result);
  }
  const report = aggregateFinalSuiteJudgments({
    suite,
    selectionReport: primary.selectionReport,
    results
  });
  const upgradedTargetIds = report.targets.passedTargetIds.filter(
    (targetId) => requestedTargetIds.has(targetId)
  );
  report.model = profile.model;
  report.review = {
    strategy: "full_video_primary_then_failed_target_image_review_or",
    decisionRule: "video_pass_or_image_review_pass",
    primaryModel: profile.model,
    imageReviewModel: profile.imageReviewModel || "gpt-5.6-sol",
    primaryFailedTargetCount: requestedTargetIds.size,
    imageReviewTraceTargetCount: Object.values(targetIdsByTrace)
      .reduce((sum, targetIds) => sum + targetIds.length, 0),
    upgradedTargetCount: upgradedTargetIds.length,
    upgradedTargetIds,
    remainingFailedTargetIds: [...requestedTargetIds]
      .filter((targetId) => !upgradedTargetIds.includes(targetId))
      .sort()
  };
  await writeJson(join(absoluteRunDir, "review-summary.json"), report.review);
  return report;
}

async function judgeFinalTraceSuiteVideoPrimary({
  profile,
  suite,
  selectionReport,
  videoDir,
  runDir,
  resume = false,
  onProgress = () => {}
}) {
  validateInputs(suite, selectionReport);
  const absoluteVideoDir = resolve(videoDir);
  const absoluteRunDir = resolve(runDir);
  const systemPrompt = await loadFinalSuiteSystemPrompt();
  const catalog = new Map(
    suite.evaluationCatalog.map((entry) => [entry.targetId, entry])
  );
  const selectedByName = new Map(
    selectionReport.selected.map((entry) => [entry.outputTraceName, entry])
  );
  const effectiveSelectionReport = structuredClone(selectionReport);
  const results = [];

  for (const [index, trace] of suite.traces.entries()) {
    const stem = `${String(index + 1).padStart(2, "0")}-${safeName(trace.name)}`;
    const selection = selectedByName.get(trace.name);
    const baseAssignedTargets = (trace.coverage || []).map((targetId) => {
      const entry = catalog.get(targetId);
      if (!entry) throw new Error(`trace ${trace.name} references unknown target ${targetId}`);
      return compactTarget(entry);
    });
    const inputVideo = await findReplayVideo(absoluteVideoDir, stem);
    const [replayTiming, probeEvidence] = await Promise.all([
      readReplayTimingArtifact(inputVideo),
      readReplayProbeEvidence(inputVideo)
    ]);
    if (!replayTiming) {
      throw new Error(`missing exact replay timing sidecar ${replayTimingSidecarPath(inputVideo)}`);
    }
    const mp4Path = join(absoluteRunDir, "mp4", `${stem}.mp4`);
    const submittedVideo = await ensureMp4(
      inputVideo,
      mp4Path,
      Number(profile.maxSubmissionVideoBytes || DEFAULT_MAX_SUBMISSION_VIDEO_BYTES)
    );
    const durationMs = await probeDurationMs(submittedVideo);
    const mediaStreams = await probeMediaStreams(submittedVideo);
    const audioStream = mediaStreams.find((stream) => stream.codec_type === "audio");
    const audioAvailable = Boolean(audioStream);
    const videoMetadata = await stat(submittedVideo);
    const maxBytes = Number(profile.maxVideoBytes || 50 * 1024 * 1024);
    if (videoMetadata.size > maxBytes) {
      throw new Error(`${stem} MP4 is ${videoMetadata.size} bytes, above judge.maxVideoBytes=${maxBytes}`);
    }

    const assignedTargets = [];
    for (const target of baseAssignedTargets) {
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
            ? "The final replay has no valid observation marker timing for video evidence."
            : "The source Probe did not pass again in this exact final replay, so no VLM outcome verdict was requested."
        );
      }
    }
    const resultPath = join(absoluteRunDir, "results", `${stem}.judge.json`);
    if (resume && await exists(resultPath)) {
      try {
        const saved = validateFinalSuiteJudgeResult(
          await readJson(resultPath),
          assignedTargets.map((target) => target.targetId),
          { requireVisualQuality: true }
        );
        results.push(saved);
        onProgress({ type: "resumed", index, total: suite.traces.length, trace, result: saved });
        continue;
      } catch (error) {
        onProgress({
          type: "invalid_cache",
          index,
          total: suite.traces.length,
          trace,
          path: resultPath,
          reason: error.message
        });
      }
    }
    const targetBatches = assignedTargets.length > 0
      ? splitIntoBatches(
          assignedTargets,
          Number(profile.maxTargetsPerVideoCall || 12)
        )
      : [[]];
    const requestMetadata = {
      version: 1,
      traceIndex: index + 1,
      traceName: trace.name,
      purpose: trace.purpose || "",
      assignedTargetCount: assignedTargets.length,
      assignedTargets,
      triggerTimingHints: {
        available: assignedTargets.filter((target) => target.triggerTiming).length,
        assigned: assignedTargets.length,
        mapping: "same_replay_probe_recorded_piecewise",
        timingSidecar: replayTimingSidecarPath(inputVideo),
        probeEvidenceSidecar: replayProbeEvidencePath(inputVideo),
        note: "Focus hints use Probe evidence captured in this exact replay and map the browser virtual clock onto recorded video wall time; they do not prove the expected outcome."
      },
      replay: {
        durationMs,
        plannedDurationMs: selection?.replayDurationMs ?? null,
        sourceVideo: inputVideo,
        submittedVideo,
        audioAvailable,
        audioCodec: audioStream?.codec_name || null,
        audioSampleRate: audioStream?.sample_rate ? Number(audioStream.sample_rate) : null,
        audioChannels: audioStream?.channels ?? null
      }
    };
    await writeJson(join(absoluteRunDir, "inputs", `${stem}.input.json`), requestMetadata);
    onProgress({ type: "judging", index, total: suite.traces.length, trace, durationMs, targetCount: assignedTargets.length, batchCount: targetBatches.length });

    const videoBase64 = (await readFile(submittedVideo)).toString("base64");
    const batchResults = [];
    for (const [batchIndex, batchTargets] of targetBatches.entries()) {
      const batchNumber = batchIndex + 1;
      const requireVisualQuality = batchIndex === 0;
      const batchSuffix = `batch-${String(batchNumber).padStart(2, "0")}`;
      const batchResultPath = join(absoluteRunDir, "batches", `${stem}.${batchSuffix}.judge.json`);
      if (resume && await exists(batchResultPath)) {
        try {
          batchResults.push(validateFinalSuiteJudgeResult(
            await readJson(batchResultPath),
            batchTargets.map((target) => target.targetId),
            { requireVisualQuality }
          ));
          onProgress({ type: "resumed_batch", index, total: suite.traces.length, trace, batchIndex, batchCount: targetBatches.length });
          continue;
        } catch (error) {
          onProgress({
            type: "invalid_batch_cache",
            index,
            total: suite.traces.length,
            trace,
            batchIndex,
            batchCount: targetBatches.length,
            path: batchResultPath,
            reason: error.message
          });
        }
      }

      const batchMetadata = {
        ...requestMetadata,
        assignedTargetCount: batchTargets.length,
        assignedTargets: batchTargets,
        batch: { index: batchNumber, count: targetBatches.length, allVideoTargets: assignedTargets.length },
        visualQualityAssessment: {
          required: requireVisualQuality,
          rubricVersion: VISUAL_QUALITY_RUBRIC_VERSION,
          scoreRange: {
            ...VISUAL_QUALITY_SCORE_RANGE,
            integer: true,
            quantized: false
          },
          aggregation: "one_rating_per_replay_then_unweighted_game_mean",
          requirementContext: requireVisualQuality
            ? baseAssignedTargets.map((target) => ({
                targetId: target.targetId,
                requirement: target.requirement,
                expectedOutcome: target.expectedOutcome
              }))
            : []
        }
      };
      await writeJson(join(absoluteRunDir, "inputs", `${stem}.${batchSuffix}.input.json`), batchMetadata);
      onProgress({ type: "judging_batch", index, total: suite.traces.length, trace, batchIndex, batchCount: targetBatches.length, targetCount: batchTargets.length });

      const response = await createChatCompletion(
        {
          ...profile,
          jsonMode: false,
          stream: false,
          temperature: 0,
          maxTokens: Math.max(Number(profile.maxTokens || 0), 6000),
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
                  "Evaluate this final selected replay.",
                  "The harness has already established that every assigned target's trigger condition was reached. Do not re-judge trigger entry; judge only the expected downstream effect.",
                  "When a target includes triggerTiming, focus first on its mapped approximateVideoTimeSeconds and attentionWindowSeconds (allowing the stated frame-level tolerance). The timing only identifies where to look and is not evidence that the expected outcome occurred. If the expected effect is absent there, inspect the rest of the replay before returning fail.",
                  audioAvailable
                    ? "Judge every assigned target independently from visible and audible replay evidence."
                    : "Judge every assigned target independently from visible replay evidence; this file has no audio stream.",
                  requireVisualQuality
                    ? "Also inspect the complete replay and score its technical visual presentation and rendering style exactly once using the supplied visual-quality rubric. This score is independent of target pass/fail decisions."
                    : "Do not return visualQuality in this batch; this replay was already scored in its first target batch.",
                  JSON.stringify(batchMetadata, null, 2)
                ].join("\n\n")
              },
              {
                type: "video_url",
                video_url: {
                  url: `data:video/mp4;base64,${videoBase64}`
                }
              }
            ]
          }
        ],
        `Final Suite VLM Judge ${trace.name} ${batchSuffix}`
      );
      await writeText(join(absoluteRunDir, "raw", `${stem}.${batchSuffix}.raw.txt`), response.text);
      await writeJson(join(absoluteRunDir, "raw", `${stem}.${batchSuffix}.response.json`), response.payload);
      const batchResult = validateFinalSuiteJudgeResult(
        extractJsonObject(response.text, `Final Suite VLM Judge ${trace.name} ${batchSuffix}`),
        batchTargets.map((target) => target.targetId),
        { requireVisualQuality }
      );
      await writeJson(batchResultPath, batchResult);
      batchResults.push(batchResult);
    }

    const validated = validateFinalSuiteJudgeResult({
      version: 1,
      targetResults: batchResults.flatMap((result) => result.targetResults),
      summary: batchResults.map((result) => result.summary).join(" "),
      visualQuality: batchResults[0].visualQuality
    }, assignedTargets.map((target) => target.targetId), { requireVisualQuality: true });
    validated.traceIndex = index + 1;
    validated.traceName = trace.name;
    validated.videoPath = submittedVideo;
    validated.videoDurationMs = durationMs;
    validated.audioAvailable = audioAvailable;
    validated.mediaTransport = "full_video_primary";
    validated.plannedDurationMs = selection?.replayDurationMs ?? null;
    await writeJson(resultPath, validated);
    results.push(validated);
    onProgress({ type: "completed", index, total: suite.traces.length, trace, result: validated });
  }

  return { results, selectionReport: effectiveSelectionReport };
}

export function collectImageReviewTargets(primaryReport, primaryResults) {
  const failedTargetIds = new Set(primaryReport?.targets?.failedTargetIds || []);
  const targetIdsByTrace = {};
  for (const result of primaryResults || []) {
    const targetIds = (result.targetResults || [])
      .filter((target) => target.status === "fail" && failedTargetIds.has(target.targetId))
      .map((target) => target.targetId);
    if (targetIds.length > 0) targetIdsByTrace[result.traceName] = targetIds;
  }
  return targetIdsByTrace;
}

export function mergeVideoAndImageReviewResults(
  primaryResults,
  imageReviewResults,
  { requestedTargetIds = new Set() } = {}
) {
  const reviewByTraceAndTarget = new Map();
  for (const result of imageReviewResults || []) {
    for (const target of result.targetResults || []) {
      reviewByTraceAndTarget.set(`${result.traceName}\u0000${target.targetId}`, target);
    }
  }

  return (primaryResults || []).map((result) => {
    const targetResults = result.targetResults.map((primaryTarget) => {
      const primaryVideoJudgment = { ...primaryTarget };
      if (primaryTarget.status === "pass" || !requestedTargetIds.has(primaryTarget.targetId)) {
        return {
          ...primaryTarget,
          decisionSource: "primary_video",
          decisionRule: "video_pass_or_image_review_pass",
          primaryVideoJudgment,
          imageReviewJudgment: null
        };
      }
      const imageReviewJudgment = reviewByTraceAndTarget.get(
        `${result.traceName}\u0000${primaryTarget.targetId}`
      );
      if (!imageReviewJudgment) {
        throw new Error(
          `missing image review for primary failure ${result.traceName}/${primaryTarget.targetId}`
        );
      }
      const passedOnReview = imageReviewJudgment.status === "pass";
      return {
        ...primaryTarget,
        ...(passedOnReview
          ? {
              status: "pass",
              startMs: imageReviewJudgment.startMs,
              endMs: imageReviewJudgment.endMs,
              evidence: imageReviewJudgment.evidence,
              confidence: imageReviewJudgment.confidence,
              evidenceFrameIndices: imageReviewJudgment.evidenceFrameIndices,
              evidenceFrameTimesMs: imageReviewJudgment.evidenceFrameTimesMs
            }
          : {
              evidence: [
                `Primary video: ${primaryTarget.evidence}`,
                `Image review: ${imageReviewJudgment.evidence}`
              ].join(" "),
              confidence: Math.max(
                Number(primaryTarget.confidence || 0),
                Number(imageReviewJudgment.confidence || 0)
              )
            }),
        decisionSource: passedOnReview ? "image_review" : "video_and_image_review",
        decisionRule: "video_pass_or_image_review_pass",
        primaryVideoJudgment,
        imageReviewJudgment: { ...imageReviewJudgment }
      };
    });
    return {
      ...result,
      mediaTransport: "full_video_then_failed_target_image_review",
      targetResults,
      summary: `${result.summary} Image recheck applied to ${targetResults.filter(
        (target) => target.imageReviewJudgment
      ).length} primary-video failure(s).`
    };
  });
}

function stageProgress(onProgress, judgeStage) {
  return (event) => onProgress({ ...event, judgeStage });
}

export function validateFinalSuiteJudgeResult(
  result,
  expectedTargetIds,
  { requireVisualQuality = false } = {}
) {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("final suite judge result must be an object");
  }
  if (result.version !== 1) throw new Error("final suite judge result.version must be 1");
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
    const confidence = Number(item.confidence);
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
      throw new Error(`target ${item.targetId} confidence must be in 0..1`);
    }
    for (const key of ["startMs", "endMs"]) {
      if (!Number.isFinite(Number(item[key])) || Number(item[key]) < 0) {
        throw new Error(`target ${item.targetId} ${key} must be non-negative`);
      }
    }
    if (Number(item.endMs) < Number(item.startMs)) {
      throw new Error(`target ${item.targetId} has an invalid evidence range`);
    }
    seen.add(item.targetId);
  }
  for (const targetId of expected) {
    if (!seen.has(targetId)) throw new Error(`judge omitted ${targetId}`);
  }
  if (typeof result.summary !== "string" || !result.summary.trim()) {
    throw new Error("final suite judge summary is required");
  }
  if (requireVisualQuality && !result.visualQuality) {
    throw new Error("final suite judge visualQuality is required for this replay");
  }
  if (result.visualQuality) {
    validateVideoVisualQuality(result.visualQuality);
  }
  return result;
}

export function validateVideoVisualQuality(visualQuality) {
  if (!visualQuality || typeof visualQuality !== "object" || Array.isArray(visualQuality)) {
    throw new Error("visualQuality must be an object");
  }
  if (visualQuality.rubricVersion !== VISUAL_QUALITY_RUBRIC_VERSION) {
    throw new Error(
      `visualQuality.rubricVersion must be ${VISUAL_QUALITY_RUBRIC_VERSION}`
    );
  }
  const dimensions = [
    ["technicalPresentation", visualQuality.technicalPresentation],
    ["renderingStyle", visualQuality.renderingStyle]
  ];
  for (const [name, dimension] of dimensions) {
    if (!dimension || typeof dimension !== "object" || Array.isArray(dimension)) {
      throw new Error(`visualQuality.${name} must be an object`);
    }
    const score = Number(dimension.score);
    if (
      !Number.isInteger(score) ||
      score < VISUAL_QUALITY_SCORE_RANGE.minimum ||
      score > VISUAL_QUALITY_SCORE_RANGE.maximum
    ) {
      throw new Error(
        `visualQuality.${name}.score must be an integer in ` +
        `${VISUAL_QUALITY_SCORE_RANGE.minimum}..${VISUAL_QUALITY_SCORE_RANGE.maximum}`
      );
    }
    if (typeof dimension.evidence !== "string" || !dimension.evidence.trim()) {
      throw new Error(`visualQuality.${name}.evidence is required`);
    }
  }
  const expectedTotal = Number(visualQuality.technicalPresentation.score) +
    Number(visualQuality.renderingStyle.score);
  if (Number(visualQuality.totalScore) !== expectedTotal) {
    throw new Error(
      `visualQuality.totalScore must equal the two dimension scores (${expectedTotal})`
    );
  }
  return visualQuality;
}

export function splitIntoBatches(items, requestedSize = 12) {
  const size = Number(requestedSize);
  if (!Number.isInteger(size) || size < 1 || size > 50) {
    throw new Error("maxTargetsPerVideoCall must be an integer in 1..50");
  }
  const batches = [];
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size));
  }
  return batches;
}

export function aggregateFinalSuiteJudgments({ suite, selectionReport, results }) {
  const allTargetRows = Array.isArray(selectionReport.coverage) ? selectionReport.coverage : [];
  const judgmentsByTarget = new Map();
  const visualQuality = aggregateVideoVisualQuality(results);
  const perVideo = results.map((result) => {
    for (const target of result.targetResults) {
      if (!judgmentsByTarget.has(target.targetId)) {
        judgmentsByTarget.set(target.targetId, []);
      }
      judgmentsByTarget.get(target.targetId).push({
        ...target,
        traceIndex: result.traceIndex,
        traceName: result.traceName,
        videoPath: result.videoPath
      });
    }
    const passed = result.targetResults.filter((target) => target.status === "pass").length;
    return {
      traceIndex: result.traceIndex,
      traceName: result.traceName,
      videoPath: result.videoPath,
      videoDurationMs: result.videoDurationMs,
      targetsJudged: result.targetResults.length,
      targetsPassed: passed,
      targetsFailed: result.targetResults.length - passed,
      summary: result.summary,
      ...(result.visualQuality
        ? {
            visualQuality: result.visualQuality,
            visualQualityScore: Number(result.visualQuality.totalScore)
          }
        : {})
    };
  });
  const dynamicCoverageTargetIds = new Set(
    allTargetRows.filter((row) => isDynamicTarget(row)).map((row) => row.targetId)
  );
  const expectedEvaluated = new Set(
    suite.evaluationCatalog
      .map((entry) => entry.targetId)
      .filter((targetId) => !dynamicCoverageTargetIds.has(targetId))
  );
  for (const targetId of expectedEvaluated) {
    if (!judgmentsByTarget.has(targetId)) {
      throw new Error(`final report is missing judged target ${targetId}`);
    }
  }

  const aggregatedJudgments = [...judgmentsByTarget.entries()].map(
    ([targetId, judgments]) => {
      const passing = judgments.filter((item) => item.status === "pass");
      const representative = passing[0] || judgments[0];
      return {
        ...representative,
        targetId,
        status: passing.length > 0 ? "pass" : "fail",
        judgmentCount: judgments.length,
        passingJudgmentCount: passing.length,
        failingJudgmentCount: judgments.length - passing.length,
        judgments
      };
    }
  );
  const aggregatedByTarget = new Map(
    aggregatedJudgments.map((item) => [item.targetId, item])
  );
  const passedTargetIds = aggregatedJudgments
    .filter((target) => target.status === "pass")
    .map((target) => target.targetId)
    .sort();
  const passedSet = new Set(passedTargetIds);
  const totalTargetIds = unique(
    allTargetRows.map((row) => row.targetId).filter(Boolean)
  );
  if (totalTargetIds.length === 0) {
    totalTargetIds.push(...unique(suite.evaluationCatalog.map((item) => item.targetId)));
  }
  const dynamicTargetIds = totalTargetIds.filter((targetId) => {
    if (passedSet.has(targetId)) return false;
    const row = allTargetRows.find((item) => item.targetId === targetId);
    return isDynamicTarget(row);
  }).sort();
  const dynamicSet = new Set(dynamicTargetIds);
  const failedTargetIds = totalTargetIds
    .filter((targetId) => !passedSet.has(targetId) && !dynamicSet.has(targetId))
    .sort();
  const targetResults = totalTargetIds.map((targetId) => {
    const judged = aggregatedByTarget.get(targetId);
    if (judged) return judged;
    const row = allTargetRows.find((item) => item.targetId === targetId) || {};
    const dynamic = dynamicSet.has(targetId);
    return {
      targetId,
      status: dynamic ? "dynamic" : "fail",
      verificationMode: ["skip", "skip_unmet"].includes(row.status)
        ? "skip"
        : row.verificationMode || row.status || "not_evaluated",
      evidence: row.reason || row.failureClassification?.reason ||
        (dynamic
          ? "The requirement is reserved for the dynamic score."
          : "No selected replay produced passing outcome evidence."),
      confidence: dynamic ? null : 1,
      startMs: null,
      endMs: null,
      traceName: null,
      judgmentCount: 0,
      passingJudgmentCount: 0,
      failingJudgmentCount: 0,
      judgments: [],
      failureClassification: row.failureClassification || null
    };
  }).sort((a, b) => a.targetId.localeCompare(b.targetId));
  const statusCounts = countBy(allTargetRows, (row) => row.status);
  const sourceTargets = totalTargetIds.length;
  const sourceProbeTargets = suite.evaluationCatalog.filter(
    (entry) => entry.verificationMode !== "visual_fallback"
  ).length;
  const visualFallbackTargets = suite.evaluationCatalog.length - sourceProbeTargets;
  const baseScore = scorePercent(passedTargetIds.length, sourceTargets);
  const dynamicScore = scorePercent(dynamicTargetIds.length, sourceTargets);
  const potentialScore = scorePercent(
    passedTargetIds.length + dynamicTargetIds.length,
    sourceTargets
  );
  const totalDurationMs = perVideo.reduce(
    (sum, item) => sum + Number(item.videoDurationMs || 0),
    0
  );
  return {
    version: 1,
    status: "completed",
    generatedAt: new Date().toISOString(),
    model: null,
    summary: {
      sourceTargets,
      triggerCoveredTargets: sourceProbeTargets,
      visualFallbackTargets,
      vlmEvaluatedTargets: judgmentsByTarget.size,
      vlmPassedTargets: passedTargetIds.length,
      vlmFailedTargets: aggregatedJudgments.filter(
        (item) => item.status === "fail"
      ).length,
      directlyUnmetTargets: allTargetRows.filter(
        (row) => row.status === "skip_unmet" || row.status === "skip"
      ).length,
      failedTargets: failedTargetIds.length,
      dynamicTargets: dynamicTargetIds.length,
      achievedOfAllSourceTargets: sourceTargets > 0
        ? round(passedTargetIds.length / sourceTargets, 4)
        : 0,
      achievedOfVlmEvaluatedTargets: judgmentsByTarget.size > 0
        ? round(passedTargetIds.length / judgmentsByTarget.size, 4)
        : 0,
      passRateScore: baseScore,
      dynamicScore,
      potentialScore,
      displayScore: `${baseScore.toFixed(2)} (+${dynamicScore.toFixed(2)})`,
      ignoredUncoveredTargets: statusCounts.ignored_uncovered || 0,
      excludedTargets: statusCounts.excluded || 0,
      judgedVideos: perVideo.length,
      totalVideoDurationMs: totalDurationMs,
      ...(visualQuality ? { visualQualityScore: visualQuality.score } : {})
    },
    score: {
      denominator: sourceTargets,
      passed: passedTargetIds.length,
      dynamic: dynamicTargetIds.length,
      base: baseScore,
      dynamicAddition: dynamicScore,
      potential: potentialScore,
      display: `${baseScore.toFixed(2)} (+${dynamicScore.toFixed(2)})`,
      ...(visualQuality ? { visualQuality: visualQuality.score } : {})
    },
    targets: {
      passedTargetIds,
      failedTargetIds,
      dynamicTargetIds,
      notVlmEvaluated: allTargetRows
        .filter((row) => !judgmentsByTarget.has(row.targetId))
        .map((row) => ({ targetId: row.targetId, status: row.status, reason: row.reason || null })),
      results: targetResults
    },
    videos: perVideo,
    ...(visualQuality ? { visualQuality } : {})
  };
}

export function aggregateVideoVisualQuality(results) {
  const ratings = (results || [])
    .map((result) => result.visualQuality)
    .filter(Boolean);
  if (ratings.length === 0) return null;
  if (ratings.length !== (results || []).length) {
    throw new Error("visual quality must be present for every judged replay video");
  }
  for (const rating of ratings) validateVideoVisualQuality(rating);
  return {
    version: 1,
    rubricVersion: VISUAL_QUALITY_RUBRIC_VERSION,
    aggregation: "unweighted_mean_across_judged_replay_videos",
    videosScored: ratings.length,
    maximumScore: 100,
    technicalPresentationAverage: round(
      ratings.reduce((sum, rating) => sum + Number(rating.technicalPresentation.score), 0) /
        ratings.length,
      2
    ),
    renderingStyleAverage: round(
      ratings.reduce((sum, rating) => sum + Number(rating.renderingStyle.score), 0) /
        ratings.length,
      2
    ),
    score: round(
      ratings.reduce((sum, rating) => sum + Number(rating.totalScore), 0) /
        ratings.length,
      2
    )
  };
}

function validateInputs(suite, selectionReport) {
  if (!Array.isArray(suite?.traces) || !Array.isArray(suite?.evaluationCatalog)) {
    throw new Error("final Trace Suite requires traces and evaluationCatalog arrays");
  }
  if (!Array.isArray(selectionReport?.selected)) {
    throw new Error("final selection report requires selected array");
  }
  const catalogIds = new Set(suite.evaluationCatalog.map((item) => item.targetId));
  const assigned = new Set();
  for (const trace of suite.traces) {
    const coverage = trace.coverage || [];
    if (new Set(coverage).size !== coverage.length) {
      throw new Error(`final Trace ${trace.name} contains duplicate target coverage`);
    }
    for (const targetId of coverage) {
      if (!catalogIds.has(targetId)) {
        throw new Error(`final Trace ${trace.name} references unknown target ${targetId}`);
      }
      assigned.add(targetId);
    }
  }
  for (const targetId of catalogIds) {
    if (!assigned.has(targetId)) {
      throw new Error(`final Trace Suite does not assign evaluation target ${targetId}`);
    }
  }
}

function isDynamicTarget(row) {
  if (!row) return false;
  if (row.verificationMode === "composite_required" ||
      row.status === "composite_required") {
    return true;
  }
  return row.status === "replay_trace_issue" ||
    row.failureClassification?.classification === "replay_trace_issue";
}

function scorePercent(numerator, denominator) {
  if (!(denominator > 0)) return 0;
  return round(Number(numerator) / Number(denominator) * 100, 2);
}

function compactTarget(entry) {
  const scenario = entry.scenario || {};
  return {
    targetId: entry.targetId,
    probeId: entry.probeId || null,
    requirement: scenario.originalTarget || entry.purpose || "",
    condition: scenario.targetCondition || scenario.triggerState?.description || "",
    triggerState: scenario.triggerState?.description || "",
    expectedOutcome: scenario.expectedOutcome?.description || "",
    recommendedObservationMs: positiveNumberOrNull(
      scenario.observationPlan?.recommendedDurationMs
    ),
    verificationMode: entry.verificationMode || "source_probe",
    visualProbe: entry.verificationMode === "visual_fallback"
      ? entry.visualProbe || null
      : null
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

async function readSelectionVerification(selection) {
  if (!selection?.verificationPath) return null;
  try {
    return await readJson(selection.verificationPath);
  } catch {
    return null;
  }
}

export function enrichTargetsWithTriggerTimings(
  targets,
  { verification, trace, durationMs, replayTiming }
) {
  const timingsByProbeId = indexPassedProbeTimings(verification);
  const videoDurationMs = positiveNumberOrNull(durationMs);
  const traceObservationMs = positiveNumberOrNull(
    trace?.timing?.postTriggerObservationMs
  );

  return targets.map((target) => {
    if (!target?.probeId || target.verificationMode === "visual_fallback") {
      return { ...target };
    }
    const probeTiming = timingsByProbeId.get(target.probeId);
    if (!probeTiming) return { ...target };
    if (!replayTiming || videoDurationMs === null) return { ...target };

    const approximateVideoTimeMs = mapReplayVirtualTimeToVideoMs(
      replayTiming,
      probeTiming.atMs,
      { submittedVideoDurationMs: videoDurationMs }
    );
    if (approximateVideoTimeMs === null) return { ...target };
    const requestedObservationMs = target.recommendedObservationMs ||
      traceObservationMs || 2000;
    const observationMs = Math.max(1500, Math.min(12000, requestedObservationMs));
    const mappedAttentionStartMs = mapReplayVirtualTimeToVideoMs(
      replayTiming,
      Math.max(0, probeTiming.atMs - 500),
      { submittedVideoDurationMs: videoDurationMs }
    );
    const mappedAttentionEndMs = mapReplayVirtualTimeToVideoMs(
      replayTiming,
      probeTiming.atMs + observationMs,
      { submittedVideoDurationMs: videoDurationMs }
    );
    const attentionStartMs = mappedAttentionStartMs ?? Math.max(0, approximateVideoTimeMs - 500);
    const attentionEndMs = clamp(
      mappedAttentionEndMs ?? approximateVideoTimeMs + observationMs,
      attentionStartMs,
      videoDurationMs
    );
    const toleranceMs = Math.max(
      80,
      Math.ceil(Number(replayTiming.video?.frameDurationMs || 0) * 2)
    );

    return {
      ...target,
      triggerTiming: {
        status: "confirmed",
        probeId: target.probeId,
        recordedProbeTimeMs: Math.round(probeTiming.atMs),
        approximateVideoTimeMs,
        approximateVideoTimeSeconds: round(approximateVideoTimeMs / 1000, 2),
        attentionWindowMs: [attentionStartMs, attentionEndMs],
        attentionWindowSeconds: [
          round(attentionStartMs / 1000, 2),
          round(attentionEndMs / 1000, 2)
        ],
        toleranceMs,
        basis: probeTiming.basis,
        mapping: "recorded_piecewise",
        mappingVersion: replayTiming.version
      }
    };
  });
}

function indexPassedProbeTimings(verification) {
  const timings = new Map();
  const passedProbeIds = new Set(
    Array.isArray(verification?.passedProbeIds) ? verification.passedProbeIds : []
  );
  for (const traceResult of verification?.results || []) {
    addPassedProbeTiming(timings, traceResult, traceResult?.record, passedProbeIds);
    for (const probeResult of traceResult?.probeResults || []) {
      addPassedProbeTiming(
        timings,
        probeResult,
        traceResult?.probeRecords?.[probeResult?.probeId],
        passedProbeIds
      );
    }
  }
  return timings;
}

function addPassedProbeTiming(timings, result, record, passedProbeIds) {
  const probeId = result?.probeId;
  if (!probeId) return;
  if (result.status !== "passed" && !passedProbeIds.has(probeId)) return;
  const timing = matchedProbeTiming(result, record);
  if (!timing) return;
  const existing = timings.get(probeId);
  if (!existing || timing.atMs < existing.atMs) {
    timings.set(probeId, timing);
  }
}

function matchedProbeTiming(result, record) {
  const evaluation = result?.evaluation || {};
  const directCandidates = [
    [evaluation.matchedObservation?.atMs, "matched_observation"],
    [evaluation.matchedTransition?.atMs, "matched_transition"],
    [evaluation.matchedTransition?.to?.atMs, "matched_transition_to"],
    [evaluation.matchedTransition?.after?.atMs, "matched_transition_after"]
  ];
  for (const [value, basis] of directCandidates) {
    const atMs = nonNegativeNumber(value, null);
    if (atMs !== null) return { atMs, basis };
  }

  const observations = Array.isArray(record?.observations) ? record.observations : [];
  if (evaluation.matchedSequence !== null && evaluation.matchedSequence !== undefined) {
    const matched = observations.find(
      (observation) => observation?.sequence === evaluation.matchedSequence
    );
    const atMs = nonNegativeNumber(matched?.atMs, null);
    if (atMs !== null) return { atMs, basis: "matched_sequence" };
  }
  const firstObservedAtMs = observations
    .map((observation) => nonNegativeNumber(observation?.atMs, null))
    .filter((value) => value !== null)
    .sort((a, b) => a - b)[0];
  return firstObservedAtMs === undefined
    ? null
    : { atMs: firstObservedAtMs, basis: "first_passed_probe_observation" };
}

function positiveNumberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function nonNegativeNumber(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function clamp(value, minimum, maximum = null) {
  const lowerBounded = Math.max(Number(minimum), Number(value));
  return maximum === null || !Number.isFinite(Number(maximum))
    ? lowerBounded
    : Math.min(Number(maximum), lowerBounded);
}

function unique(values) {
  return [...new Set(values)];
}

async function findReplayVideo(videoDir, stem) {
  for (const extension of [".mp4", ".webm", ".mov"]) {
    const path = join(videoDir, `${stem}${extension}`);
    if (await exists(path)) return path;
  }
  throw new Error(`missing replay video ${join(videoDir, `${stem}.webm`)}`);
}

async function ensureMp4(inputPath, outputPath, maxSubmissionBytes) {
  const inputMetadata = await stat(inputPath);
  if (
    extname(inputPath).toLowerCase() === ".mp4" &&
    inputMetadata.size <= maxSubmissionBytes
  ) {
    return inputPath;
  }

  const cachePath = `${outputPath}.transcode.json`;
  if (await hasReusableSubmissionTranscode({
    outputPath,
    cachePath,
    inputMetadata,
    maxSubmissionBytes
  })) {
    return outputPath;
  }

  await mkdir(dirname(outputPath), { recursive: true });
  const attempts = [];
  for (const transcodeProfile of SUBMISSION_TRANSCODE_PROFILES) {
    try {
      await execFileAsync(
        "ffmpeg",
        buildSubmissionTranscodeArgs(inputPath, outputPath, transcodeProfile),
        { maxBuffer: 10 * 1024 * 1024 }
      );
    } catch (error) {
      throw new Error(
        `ffmpeg failed for ${inputPath} using ${transcodeProfile.name}: ${error.stderr || error.message}`
      );
    }

    const outputBytes = (await stat(outputPath)).size;
    attempts.push(`${transcodeProfile.name}=${outputBytes}`);
    if (outputBytes <= maxSubmissionBytes) {
      await writeJson(cachePath, {
        version: SUBMISSION_TRANSCODE_CACHE_VERSION,
        inputSizeBytes: inputMetadata.size,
        inputMtimeMs: inputMetadata.mtimeMs,
        maxSubmissionBytes,
        profile: transcodeProfile,
        outputSizeBytes: outputBytes
      });
      return outputPath;
    }
  }

  throw new Error(
    `compressed MP4 ${outputPath} remains above submission limit ${maxSubmissionBytes} after adaptive attempts: ${attempts.join(", ")}`
  );
}

async function hasReusableSubmissionTranscode({
  outputPath,
  cachePath,
  inputMetadata,
  maxSubmissionBytes
}) {
  if (!(await exists(outputPath)) || !(await exists(cachePath))) return false;
  let cache;
  try {
    cache = await readJson(cachePath);
  } catch {
    return false;
  }
  const outputMetadata = await stat(outputPath);
  return cache?.version === SUBMISSION_TRANSCODE_CACHE_VERSION &&
    Number(cache.inputSizeBytes) === inputMetadata.size &&
    Number(cache.inputMtimeMs) === inputMetadata.mtimeMs &&
    Number(cache.maxSubmissionBytes) === maxSubmissionBytes &&
    outputMetadata.size <= maxSubmissionBytes;
}

export function getSubmissionTranscodeProfiles() {
  return SUBMISSION_TRANSCODE_PROFILES.map((profile) => ({ ...profile }));
}

export function buildSubmissionTranscodeArgs(
  inputPath,
  outputPath,
  transcodeProfile = SUBMISSION_TRANSCODE_PROFILES[0]
) {
  const filters = [];
  if (Number(transcodeProfile.maxWidth) > 0) {
    filters.push(`scale='trunc(min(iw\\,${Number(transcodeProfile.maxWidth)})/2)*2':-2`);
  }
  filters.push("pad=ceil(iw/2)*2:ceil(ih/2)*2");
  if (Number(transcodeProfile.maxFps) > 0) {
    filters.push(`fps=${Number(transcodeProfile.maxFps)}`);
  }

  return [
    "-y", "-loglevel", "error", "-i", inputPath,
    "-map", "0:v:0", "-map", "0:a?",
    "-vf", filters.join(","),
    "-c:v", "libx264", "-preset", "fast", "-crf", String(transcodeProfile.crf),
    "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "64k", "-ac", "1",
    "-movflags", "+faststart",
    outputPath
  ];
}

async function probeDurationMs(path) {
  try {
    const { stdout } = await execFileAsync("ffprobe", [
      "-v", "error", "-show_entries", "format=duration",
      "-of", "default=noprint_wrappers=1:nokey=1", path
    ]);
    const durationMs = Math.round(Number(stdout.trim()) * 1000);
    if (durationMs > 0) return durationMs;
  } catch (error) {
    throw new Error(`ffprobe failed for ${path}: ${error.stderr || error.message}`);
  }
  throw new Error(`ffprobe returned no positive duration for ${path}`);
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
  return String(value || "trace")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "trace";
}

function countBy(items, keyFn) {
  return items.reduce((result, item) => {
    const key = keyFn(item);
    result[key] = (result[key] || 0) + 1;
    return result;
  }, {});
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round((Number(value) + Number.EPSILON) * factor) / factor;
}
