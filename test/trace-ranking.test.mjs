import test from "node:test";
import assert from "node:assert/strict";
import {
  analyzeTraceDifficulty,
  rankTraceSuite
} from "../src/trace-ranking.mjs";

function trace(name, {
  events,
  startDelayMs = 0,
  maxDurationMs = 10000
}) {
  return {
    version: 1,
    name,
    purpose: `${name} purpose`,
    target: { startDelayMs, randomSeed: `${name}-seed` },
    timing: { fps: 60, maxDurationMs },
    events
  };
}

test("ranks interaction difficulty before replay duration", () => {
  const suite = {
    name: "fixture",
    traces: [
      trace("long-simple", {
        events: [
          { t: 0, type: "pointer.click" },
          { t: 9000, type: "wait" }
        ]
      }),
      trace("short-complex", {
        events: [
          { t: 0, type: "pointer.move" },
          { t: 100, type: "pointer.click" },
          { t: 200, type: "marker", label: "state reached" },
          { t: 300, type: "pointer.down" },
          { t: 400, type: "pointer.up" }
        ]
      })
    ]
  };

  const report = rankTraceSuite(suite);

  assert.deepEqual(
    report.ranking.map((item) => item.traceName),
    ["short-complex", "long-simple"]
  );
  assert.equal(report.strategy, "difficulty-desc,replay-duration-desc,original-index-asc");
});

test("uses replay duration and original order as deterministic tie breakers", () => {
  const suite = {
    traces: [
      trace("first", {
        startDelayMs: 500,
        events: [{ t: 100, type: "pointer.click", durationMs: 40 }]
      }),
      trace("longer", {
        startDelayMs: 500,
        events: [{ t: 300, type: "pointer.click", durationMs: 40 }]
      }),
      trace("third", {
        startDelayMs: 500,
        events: [{ t: 100, type: "pointer.click", durationMs: 40 }]
      })
    ]
  };

  const report = rankTraceSuite(suite);

  assert.deepEqual(
    report.ranking.map((item) => item.traceName),
    ["longer", "first", "third"]
  );
  assert.deepEqual(
    report.ranking.map((item) => item.originalTraceNumber),
    [2, 1, 3]
  );
});

test("calculates the replay timeline using the existing harness semantics", () => {
  const result = analyzeTraceDifficulty(
    trace("timeline", {
      startDelayMs: 500,
      events: [
        { t: 0, type: "pointer.move", durationMs: 200 },
        { t: 100, type: "pointer.click", durationMs: 40 },
        { t: 1000, type: "wait" }
      ]
    })
  );

  assert.equal(result.replayDurationMs, 1500);
  assert.equal(result.metrics.interactionCount, 2);
  assert.equal(result.metrics.stateDepth, 1);
});

test("includes the model-selected post-trigger observation window in replay duration", () => {
  const candidate = trace("observed", {
    startDelayMs: 500,
    events: [
      { t: 1000, type: "marker", label: "trigger state observation window" }
    ],
    maxDurationMs: 5000
  });
  candidate.timing.postTriggerObservationMs = 2400;

  const result = analyzeTraceDifficulty(candidate);

  assert.equal(result.replayDurationMs, 3900);
  assert.equal(result.metrics.postTriggerObservationMs, 2400);
});

test("rejects a suite whose trigger specs no longer align with traces", () => {
  const suite = {
    traces: [
      trace("first", { events: [] })
    ],
    triggerSpecs: [
      { traceName: "other" }
    ]
  };

  assert.throws(
    () => rankTraceSuite(suite),
    /does not match trace first/
  );
});
