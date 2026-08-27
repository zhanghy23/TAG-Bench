import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildTargetImageParts,
  buildExtractionArgs,
  selectTargetFrameIndices
} from "../src/target-frame-evidence.mjs";
import {
  matchedReplayProbeTiming,
  validateReplayProbeEvidence
} from "../src/replay-probe-evidence.mjs";
import {
  enrichSameReplayTargetTiming,
  validateImageJudgeResult
} from "../src/image-final-suite-judge.mjs";

test("selects actual decoded frames densely around the trigger without interpolation", () => {
  const timestamps = Array.from({ length: 181 }, (_, index) => index * 33);
  const plan = selectTargetFrameIndices(timestamps, {
    triggerTimeMs: 2000,
    attentionWindowMs: [1650, 4500],
    maxFrames: 48,
    denseFps: 30,
    tailFps: 10
  });

  assert.equal(plan.mode, "target_trigger_dense_actual_pts");
  assert.equal(plan.timestampBasis, "decoded_frame_pts");
  assert.equal(plan.temporalInterpolation, false);
  assert.ok(plan.sourceFrameIndices.length <= 48);
  assert.ok(plan.timestampsMs.some((value) => Math.abs(value - 2000) <= 33));
  assert.ok(plan.timestampsMs.every((value) => timestamps.includes(value)));
});

test("frame extraction selects source frame indices and does not add an FPS filter", () => {
  const args = buildExtractionArgs("replay.webm", "frame-%04d.jpg", [3, 4, 8], {
    jpegQuality: 3,
    maxWidth: null
  });
  const filter = args[args.indexOf("-vf") + 1];

  assert.match(filter, /eq\(n\\,3\)/);
  assert.equal(filter.includes("fps="), false);
});

test("image payload uses the high-detail value accepted by configurable judge models", async () => {
  const directory = await mkdtemp(join(tmpdir(), "target-frame-evidence-"));
  const path = join(directory, "frame.jpg");
  try {
    await writeFile(path, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    const parts = await buildTargetImageParts({
      frames: [{
        imageIndex: 1,
        timestampMs: 1200,
        deltaFromTriggerMs: 0,
        path
      }]
    });
    assert.equal(parts[1].type, "image_url");
    assert.equal(parts[1].image_url.detail, "xhigh");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("uses a passed Probe timestamp captured in the exact final replay", () => {
  const evidence = validateReplayProbeEvidence({
    version: 1,
    complete: true,
    snapshot: {
      records: {
        "p:one": {
          assertionEvaluation: {
            passed: true,
            matchedObservation: { sequence: 4, atMs: 1200 }
          },
          observations: []
        }
      }
    }
  });
  assert.deepEqual(matchedReplayProbeTiming(evidence, "p:one"), {
    atMs: 1200,
    basis: "same_replay_matched_observation"
  });

  const target = enrichSameReplayTargetTiming({
    targetId: "target-001",
    probeId: "p:one",
    verificationMode: "source_probe",
    recommendedObservationMs: 2000
  }, {
    trace: { timing: { postTriggerObservationMs: 2000 } },
    probeEvidence: evidence,
    durationMs: 5000,
    replayTiming: {
      version: 1,
      complete: true,
      clock: "browser_virtual_to_recording_wall",
      video: { durationMs: 5000, frameDurationMs: 33 },
      samples: [
        { pageVirtualMs: 0, videoWallMs: 500, reason: "ready" },
        { pageVirtualMs: 1200, videoWallMs: 1800, reason: "event" },
        { pageVirtualMs: 3200, videoWallMs: 4000, reason: "observation_end" }
      ]
    }
  });

  assert.equal(target.triggerTiming.status, "confirmed_same_replay");
  assert.equal(target.triggerTiming.videoTimeMs, 1800);
  assert.equal(target.triggerTiming.mapping, "same_replay_probe_recorded_piecewise");
});

test("does not emit a trigger timing when the exact replay Probe failed", () => {
  const target = enrichSameReplayTargetTiming({
    targetId: "target-001",
    probeId: "p:one",
    verificationMode: "source_probe"
  }, {
    trace: {},
    durationMs: 1000,
    replayTiming: {
      version: 1,
      complete: true,
      clock: "browser_virtual_to_recording_wall",
      video: { durationMs: 1000, frameDurationMs: 33 },
      samples: [
        { pageVirtualMs: 0, videoWallMs: 0, reason: "ready" },
        { pageVirtualMs: 1000, videoWallMs: 1000, reason: "end" }
      ]
    },
    probeEvidence: {
      snapshot: {
        records: {
          "p:one": { assertionEvaluation: { passed: false }, observations: [] }
        }
      }
    }
  });
  assert.equal("triggerTiming" in target, false);
});

test("requires image-index and PTS citations from the image review model", () => {
  const valid = {
    version: 2,
    targetResults: [{
      targetId: "target-001",
      status: "pass",
      evidenceFrameIndices: [4, 5],
      evidenceFrameTimesMs: [1200, 1233],
      evidence: "effect appears",
      confidence: 0.9
    }],
    summary: "pass"
  };
  assert.equal(validateImageJudgeResult(valid, ["target-001"]), valid);
  assert.throws(
    () => validateImageJudgeResult({
      ...valid,
      targetResults: [{ ...valid.targetResults[0], evidenceFrameIndices: [] }]
    }, ["target-001"]),
    /evidenceFrameIndices/
  );
});
