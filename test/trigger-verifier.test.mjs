import test from "node:test";
import assert from "node:assert/strict";
import {
  evaluateProbeAssertion,
  evaluateProbeSnapshot,
  verifyTriggerSuite
} from "../src/trigger-verifier.mjs";

test("uses a fresh browser instance for every trace", async () => {
  let launches = 0;
  let closes = 0;
  const traces = [
    { name: "first", purpose: "first purpose" },
    { name: "second", purpose: "second purpose" }
  ];
  const suite = {
    name: "fixture",
    traces,
    triggerSpecs: traces.map((trace) => ({
      traceName: trace.name,
      probeAssertion: { type: "reached", minimumCount: 1 }
    }))
  };
  const instrumentation = {
    entries: traces.map((trace) => ({
      traceName: trace.name,
      status: "not_instrumented",
      reason: "fixture"
    }))
  };
  const playwright = {
    chromium: {
      async launch() {
        launches++;
        return {
          async close() {
            closes++;
          }
        };
      }
    }
  };

  const report = await verifyTriggerSuite({
    suite,
    instrumentation,
    url: "http://fixture.test/index.html",
    playwright
  });

  assert.equal(launches, traces.length);
  assert.equal(closes, traces.length);
  assert.equal(report.results.length, traces.length);
});

test("can verify only selected one-based trace numbers", async () => {
  let launches = 0;
  const traces = [
    { name: "first", purpose: "first purpose" },
    { name: "second", purpose: "second purpose" }
  ];
  const suite = {
    name: "fixture",
    traces,
    triggerSpecs: traces.map((trace) => ({
      traceName: trace.name,
      probeAssertion: { type: "reached", minimumCount: 1 }
    }))
  };
  const instrumentation = {
    entries: traces.map((trace) => ({
      traceName: trace.name,
      status: "not_instrumented",
      reason: "fixture"
    }))
  };
  const playwright = {
    chromium: {
      async launch() {
        launches++;
        return { async close() {} };
      }
    }
  };

  const report = await verifyTriggerSuite({
    suite,
    instrumentation,
    url: "http://fixture.test/index.html",
    traceNumbers: [2],
    playwright
  });

  assert.equal(launches, 1);
  assert.deepEqual(report.selectedTraceNumbers, [2]);
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0].index, 1);
  assert.equal(report.results[0].traceName, "second");
});

test("evaluates reached and expression-result probe assertions", () => {
  const reached = evaluateProbeAssertion(
    { type: "reached", minimumCount: 1 },
    { count: 2, observations: [] }
  );
  assert.equal(reached.passed, true);

  const expression = evaluateProbeAssertion(
    { type: "expression_result", operator: "===", expected: true },
    {
      count: 2,
      observations: [
        { kind: "expression_result", value: false },
        { kind: "expression_result", value: true }
      ]
    }
  );
  assert.equal(expression.passed, true);
  assert.equal(expression.matchedObservation.value, true);
});

test("fails when a probe is absent or no observation satisfies the assertion", () => {
  assert.equal(
    evaluateProbeAssertion({ type: "reached", minimumCount: 1 }, null).passed,
    false
  );
  const expression = evaluateProbeAssertion(
    { type: "expression_result", operator: "===", expected: 5 },
    {
      count: 2,
      observations: [
        { kind: "expression_result", value: 1 },
        { kind: "expression_result", value: 2 }
      ]
    }
  );
  assert.equal(expression.passed, false);
});

test("evaluates before-and-after state transitions", () => {
  const result = evaluateProbeAssertion(
    { type: "state_transition", operator: "increased" },
    {
      count: 2,
      observations: [
        { kind: "state", phase: "before", value: 2 },
        { kind: "state", phase: "after", value: 3 }
      ]
    }
  );
  assert.equal(result.passed, true);
  assert.deepEqual(result.matchedTransition, { before: 2, after: 3 });
});

test("evaluates a complete probe catalog from one replay snapshot", () => {
  const definitions = [
    {
      probeId: "probe-a",
      traceIndex: 0,
      traceNumber: 1,
      traceName: "first",
      purpose: "first purpose",
      assertion: { type: "reached", minimumCount: 1 }
    },
    {
      probeId: "probe-b",
      traceIndex: 1,
      traceNumber: 2,
      traceName: "second",
      purpose: "second purpose",
      assertion: { type: "expression_result", operator: "===", expected: true }
    },
    {
      probeId: "probe-c",
      traceIndex: 2,
      traceNumber: 3,
      traceName: "third",
      purpose: "third purpose",
      assertion: { type: "state_value", operator: ">=", expected: 4 }
    }
  ];
  const results = evaluateProbeSnapshot(definitions, {
    "probe-a": { count: 1, observations: [] },
    "probe-b": {
      count: 1,
      observations: [{ kind: "expression_result", value: false }]
    }
  });

  assert.deepEqual(
    results.map(({ probeId, observed, status }) => ({
      probeId,
      observed,
      status
    })),
    [
      { probeId: "probe-a", observed: true, status: "passed" },
      { probeId: "probe-b", observed: true, status: "failed" },
      { probeId: "probe-c", observed: false, status: "failed" }
    ]
  );
});
