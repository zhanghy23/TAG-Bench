import { execFile } from "node:child_process";
import { mkdir, readFile, stat } from "node:fs/promises";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createChatCompletion } from "./api-client.mjs";
import { probeMediaStreams } from "./audio-capture.mjs";
import { extractJsonObject } from "./contracts.mjs";
import { readJson, writeJson, writeText } from "./files.mjs";

const execFileAsync = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT_PATH = join(HERE, "..", "prompts", "final-suite-judge.system.md");
const DEFAULT_MAX_SUBMISSION_VIDEO_BYTES = 2.5 * 1024 * 1024;

export const VISUAL_QUALITY_RUBRIC = Object.freeze([
  { id: "motion_fluidity", label: "Motion fluidity", weight: 0.25 },
  { id: "visual_aesthetics", label: "Visual aesthetics", weight: 0.20 },
  { id: "readability", label: "Readability and clarity", weight: 0.15 },
  { id: "thematic_coherence", label: "Thematic coherence", weight: 0.15 },
  { id: "interaction_feedback", label: "Interaction feedback", weight: 0.15 },
  { id: "composition_polish", label: "Composition and polish", weight: 0.10 }
]);

export async function judgeFinalTraceSuite({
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
  const systemPrompt = await readFile(SYSTEM_PROMPT_PATH, "utf8");
  const catalog = new Map(
    suite.evaluationCatalog.map((entry) => [entry.targetId, entry])
  );
  const selectedByName = new Map(
    selectionReport.selected.map((entry) => [entry.outputTraceName, entry])
  );
  const results = [];

  for (const [index, trace] of suite.traces.entries()) {
    const stem = `${String(index + 1).padStart(2, "0")}-${safeName(trace.name)}`;
    const assignedTargets = (trace.coverage || []).map((targetId) => {
      const entry = catalog.get(targetId);
      if (!entry) throw new Error(`trace ${trace.name} references unknown target ${targetId}`);
      return compactTarget(entry);
    });
    const resultPath = join(absoluteRunDir, "results", `${stem}.judge.json`);
    if (resume && await exists(resultPath)) {
      const saved = validateFinalSuiteJudgeResult(
        await readJson(resultPath),
        assignedTargets.map((target) => target.targetId)
      );
      results.push(saved);
      onProgress({ type: "resumed", index, total: suite.traces.length, trace, result: saved });
      continue;
    }

    const inputVideo = await findReplayVideo(absoluteVideoDir, stem);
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

    const selection = selectedByName.get(trace.name);
    const targetBatches = splitIntoBatches(
      assignedTargets,
      Number(profile.maxTargetsPerVideoCall || 12)
    );
    const requestMetadata = {
      version: 1,
      traceIndex: index + 1,
      traceName: trace.name,
      purpose: trace.purpose || "",
      assignedTargetCount: assignedTargets.length,
      assignedTargets,
      visualQualityRubric: VISUAL_QUALITY_RUBRIC,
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
      const batchSuffix = `batch-${String(batchNumber).padStart(2, "0")}`;
      const batchResultPath = join(absoluteRunDir, "batches", `${stem}.${batchSuffix}.judge.json`);
      if (resume && await exists(batchResultPath)) {
        batchResults.push(validateFinalSuiteJudgeResult(
          await readJson(batchResultPath),
          batchTargets.map((target) => target.targetId)
        ));
        onProgress({ type: "resumed_batch", index, total: suite.traces.length, trace, batchIndex, batchCount: targetBatches.length });
        continue;
      }

      const batchMetadata = {
        ...requestMetadata,
        assignedTargetCount: batchTargets.length,
        assignedTargets: batchTargets,
        batch: { index: batchNumber, count: targetBatches.length, allVideoTargets: assignedTargets.length }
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
                  audioAvailable
                    ? "Judge every assigned target independently from visible and audible replay evidence."
                    : "Judge every assigned target independently from visible replay evidence; this file has no audio stream.",
                  "Then score the video's overall visual quality using every supplied dimension.",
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
        batchTargets.map((target) => target.targetId)
      );
      await writeJson(batchResultPath, batchResult);
      batchResults.push(batchResult);
    }

    const validated = validateFinalSuiteJudgeResult({
      version: 1,
      targetResults: batchResults.flatMap((result) => result.targetResults),
      visualQuality: batchResults[0].visualQuality,
      summary: batchResults.map((result) => result.summary).join(" ")
    }, assignedTargets.map((target) => target.targetId));
    validated.traceIndex = index + 1;
    validated.traceName = trace.name;
    validated.videoPath = submittedVideo;
    validated.videoDurationMs = durationMs;
    validated.audioAvailable = audioAvailable;
    validated.plannedDurationMs = selection?.replayDurationMs ?? null;
    validated.visualQuality.overallScore = calculateVisualScore(
      validated.visualQuality.dimensions
    );
    await writeJson(resultPath, validated);
    results.push(validated);
    onProgress({ type: "completed", index, total: suite.traces.length, trace, result: validated });
  }

  return aggregateFinalSuiteJudgments({ suite, selectionReport, results });
}

export function validateFinalSuiteJudgeResult(result, expectedTargetIds) {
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
  if (!result.visualQuality || !Array.isArray(result.visualQuality.dimensions)) {
    throw new Error("visualQuality.dimensions must be an array");
  }
  const dimensions = new Map(VISUAL_QUALITY_RUBRIC.map((item) => [item.id, item]));
  const dimensionSeen = new Set();
  for (const item of result.visualQuality.dimensions) {
    if (!dimensions.has(item?.id)) throw new Error(`unknown visual dimension ${item?.id}`);
    if (dimensionSeen.has(item.id)) throw new Error(`duplicate visual dimension ${item.id}`);
    if (!Number.isFinite(Number(item.score)) || Number(item.score) < 0 || Number(item.score) > 10) {
      throw new Error(`visual dimension ${item.id} score must be in 0..10`);
    }
    if (typeof item.evidence !== "string" || !item.evidence.trim()) {
      throw new Error(`visual dimension ${item.id} requires evidence`);
    }
    if (!Array.isArray(item.issues)) throw new Error(`visual dimension ${item.id} issues must be an array`);
    dimensionSeen.add(item.id);
  }
  for (const id of dimensions.keys()) {
    if (!dimensionSeen.has(id)) throw new Error(`judge omitted visual dimension ${id}`);
  }
  if (typeof result.summary !== "string" || !result.summary.trim()) {
    throw new Error("final suite judge summary is required");
  }
  return result;
}

export function calculateVisualScore(dimensions) {
  const scores = new Map(dimensions.map((item) => [item.id, Number(item.score)]));
  const weighted = VISUAL_QUALITY_RUBRIC.reduce(
    (sum, rule) => sum + scores.get(rule.id) * rule.weight,
    0
  );
  return round(weighted, 2);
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
  const byTarget = new Map();
  const perVideo = results.map((result) => {
    for (const target of result.targetResults) {
      if (byTarget.has(target.targetId)) throw new Error(`target judged by multiple videos: ${target.targetId}`);
      byTarget.set(target.targetId, { ...target, traceName: result.traceName });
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
      visualScore: result.visualQuality.overallScore,
      dimensionScores: Object.fromEntries(
        result.visualQuality.dimensions.map((item) => [item.id, Number(item.score)])
      ),
      summary: result.summary
    };
  });
  const expectedEvaluated = new Set(suite.evaluationCatalog.map((entry) => entry.targetId));
  for (const targetId of expectedEvaluated) {
    if (!byTarget.has(targetId)) throw new Error(`final report is missing judged target ${targetId}`);
  }

  const totalDurationMs = perVideo.reduce((sum, item) => sum + Number(item.videoDurationMs), 0);
  if (!(totalDurationMs > 0)) throw new Error("total judged video duration must be positive");
  const weightedVisualScore = round(
    perVideo.reduce(
      (sum, item) => sum + item.visualScore * Number(item.videoDurationMs),
      0
    ) / totalDurationMs,
    2
  );
  const weightedDimensionScores = Object.fromEntries(
    VISUAL_QUALITY_RUBRIC.map((rule) => [
      rule.id,
      round(
        perVideo.reduce(
          (sum, item) => sum + item.dimensionScores[rule.id] * Number(item.videoDurationMs),
          0
        ) / totalDurationMs,
        2
      )
    ])
  );
  const passedTargetIds = [...byTarget.values()]
    .filter((target) => target.status === "pass")
    .map((target) => target.targetId)
    .sort();
  const failedTargetIds = [...byTarget.values()]
    .filter((target) => target.status === "fail")
    .map((target) => target.targetId)
    .sort();
  const statusCounts = countBy(allTargetRows, (row) => row.status);
  const sourceTargets = Number(selectionReport.summary?.sourceTraces || allTargetRows.length);
  return {
    version: 1,
    status: "completed",
    generatedAt: new Date().toISOString(),
    model: null,
    summary: {
      sourceTargets,
      triggerCoveredTargets: expectedEvaluated.size,
      vlmEvaluatedTargets: byTarget.size,
      vlmPassedTargets: passedTargetIds.length,
      vlmFailedTargets: failedTargetIds.length,
      achievedOfAllSourceTargets: round(passedTargetIds.length / sourceTargets, 4),
      achievedOfVlmEvaluatedTargets: round(passedTargetIds.length / byTarget.size, 4),
      ignoredUncoveredTargets: statusCounts.ignored_uncovered || 0,
      excludedTargets: statusCounts.excluded || 0,
      judgedVideos: perVideo.length,
      totalVideoDurationMs: totalDurationMs,
      durationWeightedVisualScore: weightedVisualScore
    },
    visualQuality: {
      scale: "0-10",
      aggregation: "actual-video-duration-weighted mean",
      overallScore: weightedVisualScore,
      dimensions: weightedDimensionScores,
      rubric: VISUAL_QUALITY_RUBRIC
    },
    targets: {
      passedTargetIds,
      failedTargetIds,
      notVlmEvaluated: allTargetRows
        .filter((row) => !byTarget.has(row.targetId))
        .map((row) => ({ targetId: row.targetId, status: row.status, reason: row.reason || null })),
      results: [...byTarget.values()].sort((a, b) => a.targetId.localeCompare(b.targetId))
    },
    videos: perVideo
  };
}

function validateInputs(suite, selectionReport) {
  if (!Array.isArray(suite?.traces) || !Array.isArray(suite?.evaluationCatalog)) {
    throw new Error("final Trace Suite requires traces and evaluationCatalog arrays");
  }
  if (!Array.isArray(selectionReport?.selected)) {
    throw new Error("final selection report requires selected array");
  }
  const assigned = suite.traces.flatMap((trace) => trace.coverage || []);
  if (new Set(assigned).size !== assigned.length) {
    throw new Error("final Trace Suite target assignments must be disjoint");
  }
  if (assigned.length !== suite.evaluationCatalog.length) {
    throw new Error("final Trace Suite must assign every evaluationCatalog target exactly once");
  }
}

function compactTarget(entry) {
  const scenario = entry.scenario || {};
  return {
    targetId: entry.targetId,
    requirement: scenario.originalTarget || entry.purpose || "",
    triggerState: scenario.triggerState?.description || "",
    expectedOutcome: scenario.expectedOutcome?.description || ""
  };
}

async function findReplayVideo(videoDir, stem) {
  for (const extension of [".mp4", ".webm", ".mov"]) {
    const path = join(videoDir, `${stem}${extension}`);
    if (await exists(path)) return path;
  }
  throw new Error(`missing replay video ${join(videoDir, `${stem}.webm`)}`);
}

async function ensureMp4(inputPath, outputPath, maxSubmissionBytes) {
  if (
    extname(inputPath).toLowerCase() === ".mp4" &&
    (await stat(inputPath)).size <= maxSubmissionBytes
  ) {
    return inputPath;
  }
  if (await exists(outputPath)) {
    const [inputMetadata, outputMetadata] = await Promise.all([
      stat(inputPath),
      stat(outputPath)
    ]);
    if (
      outputMetadata.size <= maxSubmissionBytes &&
      outputMetadata.mtimeMs >= inputMetadata.mtimeMs
    ) {
      return outputPath;
    }
  }
  await mkdir(dirname(outputPath), { recursive: true });
  try {
    await execFileAsync("ffmpeg", buildSubmissionTranscodeArgs(inputPath, outputPath), {
      maxBuffer: 10 * 1024 * 1024
    });
  } catch (error) {
    throw new Error(`ffmpeg failed for ${inputPath}: ${error.stderr || error.message}`);
  }
  const outputBytes = (await stat(outputPath)).size;
  if (outputBytes > maxSubmissionBytes) {
    throw new Error(
      `compressed MP4 ${outputPath} is ${outputBytes} bytes, above submission limit ${maxSubmissionBytes}`
    );
  }
  return outputPath;
}

export function buildSubmissionTranscodeArgs(inputPath, outputPath) {
  return [
    "-y", "-loglevel", "error", "-i", inputPath,
    "-map", "0:v:0", "-map", "0:a?",
    "-vf", "scale=640:-2:force_original_aspect_ratio=decrease,fps=12",
    "-c:v", "libx264", "-preset", "fast", "-crf", "30",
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
