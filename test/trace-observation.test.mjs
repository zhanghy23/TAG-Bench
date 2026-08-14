import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeTraceObservation,
  traceObservation,
  traceReplayDurationMs
} from "../src/trace-observation.mjs";
import { replayEvents } from "../src/replayer.mjs";

function fixtureTrace(overrides = {}) {
  return {
    version: 1,
    name: "fixture",
    target: { startDelayMs: 500 },
    timing: {
      fps: 60,
      maxDurationMs: 2500,
      postTriggerObservationMs: 1800
    },
    events: [
      { t: 1000, type: "marker", label: "trigger state observation window" }
    ],
    ...overrides
  };
}

test("normalization appends a wait through the model-selected observation window", () => {
  const trace = normalizeTraceObservation(fixtureTrace());

  assert.deepEqual(trace.events.at(-1), { t: 2800, type: "wait" });
  assert.equal(trace.timing.maxDurationMs, 2800);
  assert.equal(traceReplayDurationMs(trace), 3300);
});

test("normalization uses the scenario fallback when the Trace omits the duration", () => {
  const input = fixtureTrace({
    timing: { fps: 60, maxDurationMs: 4000 }
  });
  const trace = normalizeTraceObservation(input, {
    fallbackDurationMs: 2200
  });

  assert.equal(trace.timing.postTriggerObservationMs, 2200);
  assert.deepEqual(trace.events.at(-1), { t: 3200, type: "wait" });
});

test("observation metadata requires exactly one canonical trigger marker", () => {
  assert.throws(
    () => traceObservation(fixtureTrace({ events: [] }), { required: true }),
    /exactly one/
  );
});

test("normalization rejects an observation window beyond the hard Trace limit", () => {
  assert.throws(
    () => normalizeTraceObservation(fixtureTrace({
      timing: {
        fps: 60,
        maxDurationMs: 60000,
        postTriggerObservationMs: 2000
      },
      events: [
        { t: 59000, type: "marker", label: "trigger state observation window" }
      ]
    })),
    /beyond 60000ms/
  );
});

test("replayer advances through the declared observation window without an explicit wait", async () => {
  const advancedTo = [];
  const trace = fixtureTrace({
    timing: {
      fps: 60,
      maxDurationMs: 3000,
      postTriggerObservationMs: 1800
    }
  });
  await replayEvents({}, trace, {
    strict: true,
    timeline: {
      async advanceTo(time) {
        advancedTo.push(time);
      }
    }
  });

  assert.deepEqual(advancedTo, [1000, 2800]);
});
