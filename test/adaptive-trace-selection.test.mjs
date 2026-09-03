import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  createAdaptiveSelectionPlan,
  runAdaptiveTraceSelection
} from "../src/adaptive-trace-selection.mjs";

test("plans only instrumented probes while preserving original trace numbers", () => {
  const { suite, instrumentation } = fixture();
  const plan = createAdaptiveSelectionPlan(suite, instrumentation);

  assert.equal(plan.summary.sourceTraces, 4);
  assert.equal(plan.summary.instrumentedProbes, 3);
  assert.equal(plan.summary.excludedTraces, 1);
  assert.deepEqual(
    plan.eligibleRanking.map((item) => item.originalTraceNumber),
    [3, 2, 1]
  );
  assert.deepEqual(
    plan.excluded.map((item) => ({
      traceNumber: item.originalTraceNumber,
      status: item.status
    })),
    [{ traceNumber: 4, status: "skipped" }]
  );
});

test("preserves visual fallback and direct unmet classifications", () => {
  const visualFixture = fixture();
  visualFixture.suite.probePlans[3] = {
    ...visualFixture.suite.probePlans[3],
    status: "visual_fallback",
    reason: "no safe anchor",
    visualProbe: { triggerQuestion: "trigger?", effectQuestion: "effect?" }
  };
  visualFixture.instrumentation.entries[3].status = "visual_fallback";
  const visualPlan = createAdaptiveSelectionPlan(
    visualFixture.suite,
    visualFixture.instrumentation
  );
  assert.equal(visualPlan.excluded[0].status, "visual_fallback");
  assert.equal(visualPlan.summary.visualFallbackTraces, 1);

  const skipFixture = fixture();
  skipFixture.suite.probePlans[3] = {
    ...skipFixture.suite.probePlans[3],
    status: "skip",
    reason: "requirement not implemented",
    finalDecision: { requirementSatisfied: false }
  };
  skipFixture.instrumentation.entries[3].status = "skip";
  const skipPlan = createAdaptiveSelectionPlan(
    skipFixture.suite,
    skipFixture.instrumentation
  );
  assert.equal(skipPlan.excluded[0].status, "skip");
  assert.equal(skipPlan.excluded[0].requirementSatisfied, false);
  assert.equal(skipPlan.summary.unmetRequirementTraces, 1);
});

test("preserves an instrumentation fallback as composite_required dynamic coverage", () => {
  const fallbackFixture = fixture();
  fallbackFixture.suite.probePlans[3] = {
    ...fallbackFixture.suite.probePlans[3],
    status: "single_probe"
  };
  fallbackFixture.instrumentation.entries[3] = {
    traceName: "excluded-d",
    probeId: null,
    status: "composite_required",
    verificationMode: "composite_required",
    reason: "single-probe instrumentation failed after 3 attempts"
  };

  const plan = createAdaptiveSelectionPlan(
    fallbackFixture.suite,
    fallbackFixture.instrumentation
  );

  assert.equal(plan.excluded[0].status, "composite_required");
  assert.equal(plan.excluded[0].verificationMode, "composite_required");
  assert.equal(plan.excluded[0].probeId, null);
});

test("selects hardest uncovered traces, repairs only their own failure, and skips covered traces", async () => {
  const directory = await mkdtemp(join(tmpdir(), "adaptive-selection-"));
  const { suite, instrumentation } = fixture();
  const verificationCalls = [];
  const repairCalls = [];
  let traceTwoAttempts = 0;

  const verifySuite = async ({ suite: currentSuite, traceNumbers }) => {
    const traceNumber = traceNumbers[0];
    verificationCalls.push(traceNumber);
    const trace = currentSuite.traces[traceNumber - 1];
    if (traceNumber === 3) {
      return verification({
        traceNumber,
        trace,
        probeId: "probe-c",
        status: "passed",
        passedProbeIds: ["probe-c", "probe-a"]
      });
    }
    if (traceNumber === 2) {
      traceTwoAttempts++;
      return verification({
        traceNumber,
        trace,
        probeId: "probe-b",
        status: traceTwoAttempts === 1 ? "failed" : "passed",
        passedProbeIds: traceTwoAttempts === 1 ? [] : ["probe-b"]
      });
    }
    throw new Error(`trace ${traceNumber} should have been removed by coverage`);
  };
  const repairTraces = async ({ suite: currentSuite, traceNumbers, outputDir }) => {
    const traceNumber = traceNumbers[0];
    repairCalls.push(traceNumber);
    const repaired = structuredClone(currentSuite);
    repaired.traces[traceNumber - 1].purpose = "repaired purpose";
    return {
      traceSuite: repaired,
      reportPath: join(outputDir, "repair-report.json"),
      report: {
        results: [{
          traceNumber,
          traceName: repaired.traces[traceNumber - 1].name,
          status: "completed",
          resolution: "own probe passed",
          rounds: [{}]
        }]
      }
    };
  };

  try {
    const output = await runAdaptiveTraceSelection({
      profile: {},
      sourceRoot: "/fixture/source",
      suite,
      instrumentation,
      url: "http://fixture.test/index.html",
      outputDir: directory,
      verifySuite,
      repairTraces
    });

    assert.equal(output.report.status, "completed");
    assert.deepEqual(verificationCalls, [3, 2, 2]);
    assert.deepEqual(repairCalls, [2]);
    assert.deepEqual(
      output.report.iterations.map((item) => item.status),
      ["selected", "selected", "covered_without_replay"]
    );
    assert.deepEqual(
      output.report.selected.map((item) => item.originalTraceNumber),
      [3, 2]
    );
    assert.deepEqual(output.report.summary, {
      sourceTraces: 4,
      eligibleTraces: 3,
      excludedTraces: 1,
      visualFallbackTraces: 0,
      unmetRequirementTraces: 0,
      processedCandidates: 3,
      replayedCandidates: 2,
      replayExecutions: 3,
      repairInvocations: 1,
      repairedSelectedTraces: 1,
      selectedTraces: 2,
      redundantTraces: 1,
      unresolvedCandidates: 0,
      coveredProbes: 3,
      uncoveredProbes: 0
    });
    assert.deepEqual(
      output.traceSuite.traces.map((trace) => trace.name),
      ["hard-c", "medium-b"]
    );
    assert.deepEqual(
      output.traceSuite.traces[0].coverage,
      ["target-c", "target-a"]
    );
    assert.deepEqual(
      output.traceSuite.traces[1].coverage,
      ["target-b"]
    );
    assert.equal(output.traceSuite.traces[1].purpose, "repaired purpose");
    assert.deepEqual(
      output.traceSuite.scenarios.map((scenario) => scenario.targetId),
      ["target-c", "target-b"]
    );
    assert.deepEqual(
      output.instrumentation.entries.map((entry) => entry.probeId),
      ["probe-c", "probe-b"]
    );
    const probeA = output.report.coverage.find(
      (item) => item.probeId === "probe-a"
    );
    assert.equal(probeA.status, "covered");
    assert.equal(probeA.selectedByOriginalTraceNumber, 3);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("resumes after the last completed candidate without replaying prior selections", async () => {
  const directory = await mkdtemp(join(tmpdir(), "adaptive-selection-resume-"));
  const { suite, instrumentation } = fixture();
  const firstCalls = [];
  const resumedCalls = [];

  try {
    await assert.rejects(
      runAdaptiveTraceSelection({
        profile: {},
        sourceRoot: "/fixture/source",
        suite,
        instrumentation,
        url: "http://fixture.test/index.html",
        outputDir: directory,
        verifySuite: async ({ suite: currentSuite, traceNumbers }) => {
          const traceNumber = traceNumbers[0];
          firstCalls.push(traceNumber);
          if (traceNumber === 2) throw new Error("simulated interruption");
          return verification({
            traceNumber,
            trace: currentSuite.traces[traceNumber - 1],
            probeId: "probe-c",
            status: "passed",
            passedProbeIds: ["probe-c", "probe-a"]
          });
        }
      }),
      /simulated interruption/
    );

    const output = await runAdaptiveTraceSelection({
      profile: {},
      sourceRoot: "/fixture/source",
      suite,
      instrumentation,
      url: "http://fixture.test/index.html",
      outputDir: directory,
      resume: true,
      verifySuite: async ({ suite: currentSuite, traceNumbers }) => {
        const traceNumber = traceNumbers[0];
        resumedCalls.push(traceNumber);
        return verification({
          traceNumber,
          trace: currentSuite.traces[traceNumber - 1],
          probeId: "probe-b",
          status: "passed",
          passedProbeIds: ["probe-b"]
        });
      },
      repairTraces: async () => {
        throw new Error("repair should not run");
      }
    });

    assert.deepEqual(firstCalls, [3, 2]);
    assert.deepEqual(resumedCalls, [2]);
    assert.equal(output.report.status, "completed");
    assert.deepEqual(
      output.report.selected.map((item) => item.originalTraceNumber),
      [3, 2]
    );
    assert.deepEqual(
      output.report.iterations.map((item) => item.status),
      ["selected", "selected", "covered_without_replay"]
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("resume retries a trace whose repair ended with an execution error", async () => {
  const directory = await mkdtemp(join(tmpdir(), "adaptive-selection-retry-"));
  const { suite, instrumentation } = fixture();
  const resumedCalls = [];

  try {
    const interrupted = await runAdaptiveTraceSelection({
      profile: {},
      sourceRoot: "/fixture/source",
      suite,
      instrumentation,
      url: "http://fixture.test/index.html",
      outputDir: directory,
      verifySuite: async ({ suite: currentSuite, traceNumbers }) => {
        const traceNumber = traceNumbers[0];
        if (traceNumber === 3) {
          return verification({
            traceNumber,
            trace: currentSuite.traces[traceNumber - 1],
            probeId: "probe-c",
            status: "passed",
            passedProbeIds: ["probe-c", "probe-a"]
          });
        }
        return verification({
          traceNumber,
          trace: currentSuite.traces[traceNumber - 1],
          probeId: "probe-b",
          status: "failed",
          passedProbeIds: []
        });
      },
      repairTraces: async ({ suite: currentSuite, traceNumbers, outputDir }) => ({
        traceSuite: structuredClone(currentSuite),
        reportPath: join(outputDir, "repair-report.json"),
        report: {
          results: [{
            traceNumber: traceNumbers[0],
            traceName: currentSuite.traces[traceNumbers[0] - 1].name,
            status: "error",
            error: "replayer exited with 1",
            rounds: []
          }]
        }
      })
    });
    assert.equal(interrupted.report.status, "completed_with_uncovered");
    assert.equal(interrupted.report.summary.uncoveredProbes, 1);

    const output = await runAdaptiveTraceSelection({
      profile: {},
      sourceRoot: "/fixture/source",
      suite,
      instrumentation,
      url: "http://fixture.test/index.html",
      outputDir: directory,
      resume: true,
      verifySuite: async ({ suite: currentSuite, traceNumbers }) => {
        const traceNumber = traceNumbers[0];
        resumedCalls.push(traceNumber);
        return verification({
          traceNumber,
          trace: currentSuite.traces[traceNumber - 1],
          probeId: "probe-b",
          status: "passed",
          passedProbeIds: ["probe-b"]
        });
      },
      repairTraces: async () => {
        throw new Error("repair should not run after the successful retry");
      }
    });

    assert.deepEqual(resumedCalls, [2]);
    assert.equal(output.report.status, "completed");
    assert.equal(output.report.retryHistory.length, 1);
    assert.equal(output.report.retryHistory[0].originalTraceNumber, 2);
    assert.equal(output.report.summary.uncoveredProbes, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function fixture() {
  const traces = [
    trace("easy-a", "target-a", [
      { t: 0, type: "pointer.click" }
    ]),
    trace("medium-b", "target-b", [
      { t: 0, type: "pointer.click" },
      { t: 100, type: "marker", label: "middle" },
      { t: 200, type: "pointer.click" }
    ]),
    trace("hard-c", "target-c", [
      { t: 0, type: "pointer.move" },
      { t: 100, type: "pointer.click" },
      { t: 200, type: "marker", label: "middle" },
      { t: 300, type: "pointer.down" },
      { t: 400, type: "pointer.up" }
    ]),
    trace("excluded-d", "target-d", [
      { t: 0, type: "pointer.click" },
      { t: 100, type: "marker", label: "one" },
      { t: 200, type: "marker", label: "two" },
      { t: 300, type: "pointer.click" },
      { t: 400, type: "pointer.click" }
    ])
  ];
  const scenarios = traces.map((item, index) => ({
    targetId: item.coverage[0],
    originalTarget: `target ${index + 1}`,
    expectedOutcome: {
      description: `outcome ${index + 1}`,
      judge: "vlm"
    }
  }));
  const suite = {
    version: 2,
    name: "fixture",
    scenarioVersion: 1,
    scenarios,
    probePlanVersion: 4,
    probePlans: traces.map((item, index) => ({
      targetId: scenarios[index].targetId,
      traceName: item.name
    })),
    triggerSpecVersion: 4,
    traces,
    triggerSpecs: traces.map((item, index) => ({
      traceName: item.name,
      targetId: scenarios[index].targetId,
      probeAssertion: { type: "reached", minimumCount: 1 }
    }))
  };
  const instrumentation = {
    version: 2,
    mode: "llm_exact_replacement",
    instrumentedRoot: "/fixture/instrumented",
    entries: [
      entry("easy-a", "probe-a"),
      entry("medium-b", "probe-b"),
      entry("hard-c", "probe-c"),
      {
        traceName: "excluded-d",
        status: "skipped",
        reason: "not source grounded"
      }
    ],
    summary: { total: 4, instrumented: 3, skipped: 1 }
  };
  return { suite, instrumentation };
}

function trace(name, targetId, events) {
  return {
    version: 1,
    name,
    purpose: `${name} purpose`,
    coverage: [targetId],
    viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
    target: { randomSeed: `${name}-seed` },
    timing: { fps: 60, maxDurationMs: 10000 },
    events
  };
}

function entry(traceName, probeId) {
  return {
    traceName,
    probeId,
    status: "instrumented"
  };
}

function verification({
  traceNumber,
  trace,
  probeId,
  status,
  passedProbeIds
}) {
  return {
    version: 1,
    suiteName: "fixture",
    selectedTraceNumbers: [traceNumber],
    summary: {
      total: 1,
      passed: status === "passed" ? 1 : 0,
      failed: status === "failed" ? 1 : 0
    },
    results: [{
      index: traceNumber - 1,
      traceName: trace.name,
      purpose: trace.purpose,
      probeId,
      assertion: { type: "reached", minimumCount: 1 },
      status,
      reason: status === "passed" ? "own probe reached" : "own probe not reached",
      passedProbeIds,
      failedProbeIds: [],
      observedProbeIds: passedProbeIds,
      probeResults: [],
      probeRecords: {},
      runtimeErrors: []
    }]
  };
}
