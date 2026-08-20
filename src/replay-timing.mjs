import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const REPLAY_TIMING_VERSION = 1;

export function replayTimingSidecarPath(videoPath) {
  return `${videoPath}.timing.json`;
}

export function createReplayTimingRecorder({
  now,
  recordingStartMs,
  frameDurationMs = null
}) {
  if (typeof now !== "function") throw new Error("replay timing recorder requires now()");
  const startMs = finiteNonNegative(recordingStartMs, now());
  const samples = [];

  return {
    record(pageVirtualMs, reason = "timeline") {
      const virtualMs = finiteNonNegative(pageVirtualMs, null);
      if (virtualMs === null) return;
      const videoWallMs = Math.max(0, Number(now()) - startMs);
      const previous = samples.at(-1);
      samples.push({
        pageVirtualMs: round(virtualMs, 3),
        videoWallMs: round(Math.max(previous?.videoWallMs || 0, videoWallMs), 3),
        reason: String(reason || "timeline")
      });
    },

    build({ videoDurationMs, complete = true } = {}) {
      const durationMs = finitePositive(videoDurationMs, null);
      if (durationMs === null) {
        throw new Error("replay timing sidecar requires a positive video duration");
      }
      return validateReplayTimingArtifact({
        version: REPLAY_TIMING_VERSION,
        complete: Boolean(complete),
        clock: "browser_virtual_to_recording_wall",
        video: {
          durationMs: Math.round(durationMs),
          frameDurationMs: finitePositive(frameDurationMs, null)
        },
        samples
      });
    },

    get samples() {
      return samples.map((sample) => ({ ...sample }));
    }
  };
}

export function validateReplayTimingArtifact(value) {
  if (!value || typeof value !== "object") {
    throw new Error("replay timing sidecar must be an object");
  }
  if (value.version !== REPLAY_TIMING_VERSION) {
    throw new Error(`unsupported replay timing sidecar version ${value.version}`);
  }
  if (value.complete !== true) {
    throw new Error("replay timing sidecar is incomplete");
  }
  const durationMs = finitePositive(value.video?.durationMs, null);
  if (durationMs === null) {
    throw new Error("replay timing sidecar has no valid video duration");
  }
  if (!Array.isArray(value.samples) || value.samples.length < 2) {
    throw new Error("replay timing sidecar requires at least two samples");
  }

  let previousWallMs = -Infinity;
  const samples = value.samples.map((sample, index) => {
    const pageVirtualMs = finiteNonNegative(sample?.pageVirtualMs, null);
    const videoWallMs = finiteNonNegative(sample?.videoWallMs, null);
    if (pageVirtualMs === null || videoWallMs === null) {
      throw new Error(`replay timing sample ${index} is invalid`);
    }
    if (videoWallMs < previousWallMs) {
      throw new Error(`replay timing sample ${index} moves backwards in video time`);
    }
    previousWallMs = videoWallMs;
    return {
      pageVirtualMs,
      videoWallMs: Math.min(videoWallMs, durationMs),
      reason: String(sample?.reason || "timeline")
    };
  });

  return {
    version: REPLAY_TIMING_VERSION,
    complete: true,
    clock: "browser_virtual_to_recording_wall",
    video: {
      durationMs,
      frameDurationMs: finitePositive(value.video?.frameDurationMs, null)
    },
    samples
  };
}

export async function readReplayTimingArtifact(videoPath) {
  const path = replayTimingSidecarPath(videoPath);
  let value;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error(`invalid replay timing sidecar ${path}: ${error.message}`);
  }
  try {
    return validateReplayTimingArtifact(value);
  } catch (error) {
    throw new Error(`invalid replay timing sidecar ${path}: ${error.message}`);
  }
}

export function mapReplayVirtualTimeToVideoMs(
  artifact,
  pageVirtualMs,
  { submittedVideoDurationMs = null } = {}
) {
  const timing = validateReplayTimingArtifact(artifact);
  const queryMs = finiteNonNegative(pageVirtualMs, null);
  if (queryMs === null) return null;
  const groups = groupTimingSamples(timing.samples);
  if (!groups.length || queryMs < groups[0].pageVirtualMs || queryMs > groups.at(-1).pageVirtualMs) {
    return null;
  }

  let mappedMs = null;
  for (let index = 0; index < groups.length; index++) {
    const group = groups[index];
    if (queryMs === group.pageVirtualMs) {
      // An input dispatch can consume wall time without advancing the browser clock.
      // The latest sample at the same virtual timestamp is the first frame after it.
      mappedMs = group.lastVideoWallMs;
      break;
    }
    const next = groups[index + 1];
    if (!next || queryMs >= next.pageVirtualMs) continue;
    const spanMs = next.pageVirtualMs - group.pageVirtualMs;
    const ratio = (queryMs - group.pageVirtualMs) / spanMs;
    mappedMs = group.lastVideoWallMs +
      ratio * (next.firstVideoWallMs - group.lastVideoWallMs);
    break;
  }
  if (mappedMs === null) return null;

  const submittedDurationMs = finitePositive(submittedVideoDurationMs, timing.video.durationMs);
  const durationScale = submittedDurationMs / timing.video.durationMs;
  return Math.round(Math.max(0, Math.min(submittedDurationMs, mappedMs * durationScale)));
}

export async function probeMediaDurationMs(path, exec = execFileAsync) {
  const { stdout } = await exec("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=noprint_wrappers=1:nokey=1",
    path
  ]);
  const durationMs = Math.round(Number(stdout.trim()) * 1000);
  if (!(durationMs > 0)) throw new Error(`ffprobe returned invalid duration for ${path}`);
  return durationMs;
}

function groupTimingSamples(samples) {
  const sorted = samples
    .map((sample, index) => ({ ...sample, index }))
    .sort((a, b) => a.pageVirtualMs - b.pageVirtualMs || a.index - b.index);
  const groups = [];
  for (const sample of sorted) {
    const previous = groups.at(-1);
    if (previous?.pageVirtualMs === sample.pageVirtualMs) {
      previous.lastVideoWallMs = Math.max(previous.lastVideoWallMs, sample.videoWallMs);
      continue;
    }
    groups.push({
      pageVirtualMs: sample.pageVirtualMs,
      firstVideoWallMs: sample.videoWallMs,
      lastVideoWallMs: sample.videoWallMs
    });
  }
  return groups;
}

function finitePositive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function finiteNonNegative(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function round(value, digits) {
  const factor = 10 ** digits;
  return Math.round(Number(value) * factor) / factor;
}
