import test from "node:test";
import assert from "node:assert/strict";
import { VirtualTimeline } from "../src/deterministic-runtime.mjs";
import {
  createReplayTimingRecorder,
  mapReplayVirtualTimeToVideoMs,
  validateReplayTimingArtifact
} from "../src/replay-timing.mjs";

test("records monotonic recording-wall anchors", () => {
  let nowMs = 100;
  const recorder = createReplayTimingRecorder({
    now: () => nowMs,
    recordingStartMs: 100,
    frameDurationMs: 1000 / 60
  });
  recorder.record(0, "recording_requested");
  nowMs = 900;
  recorder.record(0, "replay_ready");
  nowMs = 1125;
  recorder.record(100, "timeline_advance");

  const artifact = recorder.build({ videoDurationMs: 1500 });
  assert.equal(artifact.complete, true);
  assert.equal(artifact.samples.length, 3);
  assert.deepEqual(
    artifact.samples.map(({ pageVirtualMs, videoWallMs }) => [pageVirtualMs, videoWallMs]),
    [[0, 0], [0, 800], [100, 1025]]
  );
});

test("maps virtual time piecewise and preserves input-dispatch plateaus", () => {
  const timing = validateReplayTimingArtifact({
    version: 1,
    complete: true,
    clock: "browser_virtual_to_recording_wall",
    video: { durationMs: 8000, frameDurationMs: 16.667 },
    samples: [
      { pageVirtualMs: 0, videoWallMs: 0, reason: "recording_requested" },
      { pageVirtualMs: 0, videoWallMs: 1000, reason: "replay_ready" },
      { pageVirtualMs: 1000, videoWallMs: 2600, reason: "event_before" },
      { pageVirtualMs: 1000, videoWallMs: 3000, reason: "event_after" },
      { pageVirtualMs: 3000, videoWallMs: 7000, reason: "timeline_advance" }
    ]
  });

  assert.equal(mapReplayVirtualTimeToVideoMs(timing, 0), 1000);
  assert.equal(mapReplayVirtualTimeToVideoMs(timing, 500), 1800);
  assert.equal(mapReplayVirtualTimeToVideoMs(timing, 1000), 3000);
  assert.equal(mapReplayVirtualTimeToVideoMs(timing, 2000), 5000);
  assert.equal(mapReplayVirtualTimeToVideoMs(timing, -1), null);
  assert.equal(mapReplayVirtualTimeToVideoMs(timing, 4000), null);
});

test("rescales timing only when the submitted video duration changed", () => {
  const timing = {
    version: 1,
    complete: true,
    clock: "browser_virtual_to_recording_wall",
    video: { durationMs: 4000, frameDurationMs: 40 },
    samples: [
      { pageVirtualMs: 0, videoWallMs: 0 },
      { pageVirtualMs: 1000, videoWallMs: 2000 }
    ]
  };

  assert.equal(
    mapReplayVirtualTimeToVideoMs(timing, 500, { submittedVideoDurationMs: 8000 }),
    2000
  );
});

test("VirtualTimeline reports absolute browser virtual time after each frame", async () => {
  const advanced = [];
  const page = {
    clock: {
      async runFor(stepMs) {
        advanced.push(["clock", stepMs]);
      }
    }
  };
  const anchors = [];
  const timeline = new VirtualTimeline(page, {
    frameStepped: true,
    paced: false,
    frameMs: 10,
    virtualOffsetMs: 500,
    onAdvance: ({ virtualTimeMs }) => anchors.push(virtualTimeMs)
  });

  await timeline.advanceBy(25);
  assert.deepEqual(advanced, [["clock", 10], ["clock", 10], ["clock", 5]]);
  assert.deepEqual(anchors, [510, 520, 525]);
  assert.equal(timeline.virtualTimeMs, 525);
});
