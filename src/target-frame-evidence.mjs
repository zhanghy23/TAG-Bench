import { execFile } from "node:child_process";
import {
  mkdir,
  readFile,
  readdir,
  stat,
  unlink,
  writeFile
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const FRAME_PATTERN = /^frame-\d{4}\.jpg$/;
const CACHE_VERSION = 1;

export async function prepareTargetFrameEvidence({
  videoPath,
  outputDir,
  triggerTimeMs,
  attentionWindowMs,
  maxFrames = 48,
  maxTotalBytes = 8 * 1024 * 1024,
  denseFps = 30,
  tailFps = 10
}) {
  const sourcePath = resolve(videoPath);
  const destination = resolve(outputDir);
  const source = await stat(sourcePath);
  const video = await probeDecodedVideo(sourcePath);
  const selection = selectTargetFrameIndices(video.frameTimestampsMs, {
    triggerTimeMs,
    attentionWindowMs,
    maxFrames,
    denseFps,
    tailFps
  });
  await mkdir(destination, { recursive: true });
  const manifestPath = join(destination, "frames.json");
  const cacheKey = {
    sourcePath,
    sourceSize: source.size,
    sourceMtimeMs: Math.trunc(source.mtimeMs),
    sourceFrameIndices: selection.sourceFrameIndices,
    timestampsMs: selection.timestampsMs,
    maxTotalBytes
  };
  const cached = await readCache(manifestPath, destination, cacheKey);
  if (cached) return { ...cached, cacheHit: true, manifestPath };

  const attempts = [];
  let chosen = null;
  for (const encoding of encodingPlans(video.width)) {
    await clearFrames(destination);
    const outputPattern = join(destination, "frame-%04d.jpg");
    await execFileAsync("ffmpeg", buildExtractionArgs(
      sourcePath,
      outputPattern,
      selection.sourceFrameIndices,
      encoding
    ), { maxBuffer: 10 * 1024 * 1024 });
    const names = (await readdir(destination)).filter((name) => FRAME_PATTERN.test(name)).sort();
    const paths = names.map((name) => join(destination, name));
    const sizes = await Promise.all(paths.map((path) => stat(path)));
    const totalBytes = sizes.reduce((sum, item) => sum + item.size, 0);
    attempts.push({ ...encoding, totalBytes });
    if (paths.length !== selection.sourceFrameIndices.length) {
      throw new Error(
        `frame extraction produced ${paths.length}/${selection.sourceFrameIndices.length} frames`
      );
    }
    chosen = { names, paths, totalBytes, encoding };
    if (totalBytes <= maxTotalBytes) break;
  }
  if (!chosen || chosen.totalBytes > maxTotalBytes) {
    throw new Error(
      `target frame evidence cannot fit maxTotalBytes=${maxTotalBytes}; smallest=${chosen?.totalBytes ?? "unknown"}`
    );
  }

  const frames = chosen.paths.map((path, index) => ({
    imageIndex: index + 1,
    path,
    sourceFrameIndex: selection.sourceFrameIndices[index],
    timestampMs: selection.timestampsMs[index],
    deltaFromTriggerMs: selection.timestampsMs[index] - selection.triggerTimeMs
  }));
  const manifest = {
    version: CACHE_VERSION,
    cacheKey,
    source: {
      path: sourcePath,
      width: video.width,
      height: video.height,
      durationMs: video.durationMs,
      averageFrameRate: video.averageFrameRate,
      decodedFrameCount: video.frameTimestampsMs.length,
      timestampBasis: "decoded_frame_pts"
    },
    selection,
    extraction: {
      encoding: "jpeg",
      jpegQuality: chosen.encoding.jpegQuality,
      maxWidth: chosen.encoding.maxWidth,
      spatiallyScaled: Boolean(chosen.encoding.maxWidth),
      temporalInterpolation: false,
      screenshotDuringReplay: false,
      attempts
    },
    totalBytes: chosen.totalBytes,
    frameFiles: chosen.names
  };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { ...manifest, frames, cacheHit: false, manifestPath };
}

export function selectTargetFrameIndices(frameTimestampsMs, {
  triggerTimeMs,
  attentionWindowMs,
  maxFrames = 48,
  denseFps = 30,
  tailFps = 10
}) {
  if (!Array.isArray(frameTimestampsMs) || frameTimestampsMs.length === 0) {
    throw new Error("decoded frame timestamps are required");
  }
  const trigger = nonNegative(triggerTimeMs, "triggerTimeMs");
  const rawWindow = Array.isArray(attentionWindowMs) ? attentionWindowMs : [];
  const start = Math.max(0, Number(rawWindow[0] ?? trigger - 350));
  const end = Math.max(start, Number(rawWindow[1] ?? trigger + 2500));
  const denseEnd = Math.min(end, trigger + 1200);
  const selected = new Set();
  addNearestSamples(selected, frameTimestampsMs, start, denseEnd, denseFps);
  if (denseEnd < end) addNearestSamples(selected, frameTimestampsMs, denseEnd, end, tailFps);
  selected.add(nearestIndex(frameTimestampsMs, trigger));
  selected.add(nearestIndex(frameTimestampsMs, start));
  selected.add(nearestIndex(frameTimestampsMs, end));
  let indices = [...selected].sort((a, b) => a - b);
  const limit = positiveInteger(maxFrames, "maxFrames");
  if (indices.length > limit) {
    const triggerIndex = nearestIndex(frameTimestampsMs, trigger);
    const keep = new Set([indices[0], indices.at(-1), triggerIndex]);
    for (const index of uniformPick(indices, Math.max(0, limit - keep.size))) keep.add(index);
    indices = [...keep].sort((a, b) => a - b).slice(0, limit);
  }
  return {
    mode: "target_trigger_dense_actual_pts",
    triggerTimeMs: Math.round(trigger),
    attentionWindowMs: [Math.round(start), Math.round(end)],
    denseWindowMs: [Math.round(start), Math.round(denseEnd)],
    requestedDenseFps: Number(denseFps),
    requestedTailFps: Number(tailFps),
    maxFrames: limit,
    sourceFrameIndices: indices,
    timestampsMs: indices.map((index) => frameTimestampsMs[index]),
    timestampBasis: "decoded_frame_pts",
    temporalInterpolation: false
  };
}

export async function buildTargetImageParts(evidence) {
  const parts = [];
  for (const frame of evidence.frames) {
    parts.push({
      type: "text",
      text: `Frame ${frame.imageIndex}/${evidence.frames.length}: video PTS ${(frame.timestampMs / 1000).toFixed(3)}s; ${formatDelta(frame.deltaFromTriggerMs)} trigger.`
    });
    const image = await readFile(frame.path);
    parts.push({
      type: "image_url",
      image_url: {
        url: `data:image/jpeg;base64,${image.toString("base64")}`,
        detail: "original"
      }
    });
  }
  return parts;
}

export function buildExtractionArgs(inputPath, outputPattern, frameIndices, {
  jpegQuality,
  maxWidth
}) {
  const select = frameIndices.map((index) => `eq(n\\,${index})`).join("+");
  const filters = [`select=${select}`];
  if (maxWidth) filters.push(`scale='min(iw,${maxWidth})':-2`);
  return [
    "-y", "-loglevel", "error", "-i", inputPath,
    "-map", "0:v:0", "-vsync", "0",
    "-vf", filters.join(","),
    "-q:v", String(jpegQuality),
    "-start_number", "1", outputPattern
  ];
}

async function probeDecodedVideo(path) {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error", "-select_streams", "v:0", "-show_frames",
    "-show_entries", "frame=best_effort_timestamp_time:stream=width,height,avg_frame_rate:format=duration",
    "-of", "json", path
  ], { maxBuffer: 50 * 1024 * 1024 });
  const payload = JSON.parse(stdout);
  const stream = payload.streams?.[0];
  const raw = (payload.frames || [])
    .map((frame) => Number(frame.best_effort_timestamp_time) * 1000)
    .filter(Number.isFinite);
  if (!stream || raw.length === 0) throw new Error(`ffprobe returned no decoded frames for ${path}`);
  const origin = raw[0];
  return {
    width: Number(stream.width),
    height: Number(stream.height),
    durationMs: Math.round(Number(payload.format?.duration) * 1000),
    averageFrameRate: stream.avg_frame_rate || null,
    frameTimestampsMs: raw.map((value) => Math.max(0, Math.round(value - origin)))
  };
}

function addNearestSamples(selected, timestamps, start, end, fps) {
  const step = 1000 / Math.max(1, Number(fps) || 1);
  for (let time = start; time <= end + 0.001; time += step) {
    selected.add(nearestIndex(timestamps, time));
  }
}

function nearestIndex(timestamps, target) {
  let low = 0;
  let high = timestamps.length - 1;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (timestamps[middle] < target) low = middle + 1;
    else high = middle;
  }
  if (low === 0) return 0;
  return Math.abs(timestamps[low - 1] - target) <= Math.abs(timestamps[low] - target)
    ? low - 1
    : low;
}

function uniformPick(values, count) {
  if (count <= 0) return [];
  if (count >= values.length) return values;
  return Array.from({ length: count }, (_, index) =>
    values[Math.round(index * (values.length - 1) / Math.max(1, count - 1))]
  );
}

function encodingPlans(sourceWidth) {
  const plans = [
    { jpegQuality: 3, maxWidth: null },
    { jpegQuality: 7, maxWidth: null },
    { jpegQuality: 12, maxWidth: null }
  ];
  for (const width of [1280, 960, 720]) {
    if (sourceWidth > width) plans.push({ jpegQuality: 8, maxWidth: width });
  }
  return plans;
}

async function readCache(manifestPath, directory, cacheKey) {
  try {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (manifest.version !== CACHE_VERSION ||
        JSON.stringify(manifest.cacheKey) !== JSON.stringify(cacheKey)) return null;
    const frames = manifest.frameFiles.map((name, index) => ({
      imageIndex: index + 1,
      path: join(directory, name),
      sourceFrameIndex: manifest.selection.sourceFrameIndices[index],
      timestampMs: manifest.selection.timestampsMs[index],
      deltaFromTriggerMs: manifest.selection.timestampsMs[index] - manifest.selection.triggerTimeMs
    }));
    await Promise.all(frames.map((frame) => stat(frame.path)));
    return { ...manifest, frames };
  } catch {
    return null;
  }
}

async function clearFrames(directory) {
  const names = await readdir(directory);
  await Promise.all(names.filter((name) => FRAME_PATTERN.test(name)).map(
    (name) => unlink(join(directory, name))
  ));
}

function positiveInteger(value, label) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new Error(`${label} must be positive`);
  return number;
}

function nonNegative(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new Error(`${label} must be non-negative`);
  return number;
}

function formatDelta(value) {
  const delta = Number(value);
  if (Math.abs(delta) < 0.5) return "at";
  return `${(Math.abs(delta) / 1000).toFixed(3)}s ${delta < 0 ? "before" : "after"}`;
}
