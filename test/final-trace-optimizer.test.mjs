import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  optimizeFinalTraceSelection,
  solveMinimumDurationCover
} from "../src/final-trace-optimizer.mjs";
import { buildProbeDefinitions } from "../src/trigger-verifier.mjs";

test("solves minimum duration first and trace count second", () => {
  const solution = solveMinimumDurationCover([
    candidate("all", 10, ["a", "b", "c", "d"]),
    candidate("left", 5, ["a", "b"]),
    candidate("right", 5, ["c", "d"]),
    candidate("slow", 20, ["a", "b", "c", "d"])
  ], ["a", "b", "c", "d"]);

  assert.equal(solution.totalReplayDurationMs, 10);
  assert.deepEqual(
    solution.selectedCandidates.map((item) => item.candidateId),
    ["all"]
  );
  assert.equal(solution.stats.dominatedCandidates, 1);
});

test("optimizes all real replay coverage including a trace whose own probe failed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "final-trace-optimizer-"));
  const suite = fixtureSuite();
  const instrumentation = fixtureInstrumentation();
  const paths = [];
  const passed = [
    ["probe-a", "probe-b"],
    ["probe-a"],
    ["probe-b"],
    ["probe-c"]
  ];

  try {
    for (let index = 0; index < suite.traces.length; index++) {
      const path = join(directory, "verification-" + (index + 1) + ".json");
      paths.push(path);
      await writeFile(path, JSON.stringify({
        version: 1,
        results: [{
          index,
          traceName: suite.traces[index].name,
          status: index === 3 ? "failed" : "passed",
          passedProbeIds: passed[index],
          observedProbeIds: passed[index],
          probeSummary: {
            total: 4,
            passed: passed[index].length,
            failed: 4 - passed[index].length
          }
        }]
      }));
    }
    const selectionReport = {
      version: 1,
      status: "completed_with_uncovered",
      iterations: suite.traces.map((trace, index) => ({
        eligibleRank: index + 1,
        originalTraceNumber: index + 1,
        traceName: trace.name,
        replayed: true,
        initialVerificationPath: paths[index],
        finalVerificationPath: paths[index]
      })),
      coverage: suite.traces.map((trace, index) => ({
        probeId: "probe-" + String.fromCharCode(97 + index),
        targetId: "target-" + String.fromCharCode(97 + index),
        originalTraceNumber: index + 1,
        originalTraceName: trace.name,
        status: index < 2 ? "covered" : "uncovered"
      })),
      artifacts: {}
    };

    const output = await optimizeFinalTraceSelection({
      suite,
      workingSuite: structuredClone(suite),
      instrumentation,
      selectionReport,
      selectionReportPath: join(directory, "selection-report.json")
    });

    assert.deepEqual(output.report.summary, {
      sourceTraces: 4,
      eligibleTargets: 4,
      excludedTargets: 0,
      candidateExecutions: 4,
      candidateExecutionsWithCoverage: 4,
      coverableTargets: 3,
      ignoredUncoveredTargets: 1,
      visualFallbackTargets: 0,
      directlyUnmetTargets: 0,
      codeIssueTargets: 0,
      replayTraceIssueTargets: 0,
      selectedTraces: 3,
      totalReplayDurationMs: 80
    });
    assert.deepEqual(
      output.report.selected.map((item) => item.candidateId),
      ["trace-004-initial", "trace-002-initial", "trace-003-initial"]
    );
    assert.equal(
      output.report.coverage.find((item) => item.probeId === "probe-d").status,
      "ignored_uncovered"
    );
    assert.equal(output.traceSuite.evaluationCatalog.length, 3);
    assert.equal(output.traceSuite.traces.length, 3);
    assert.equal(output.instrumentation.entries.length, 3);
    assert.ok(
      output.report.selected.some(
        (item) => item.candidateId === "trace-004-initial"
      )
    );

    const definitions = buildProbeDefinitions({
      suite: output.traceSuite,
      instrumentation: output.instrumentation
    });
    assert.deepEqual(
      definitions.map((item) => item.probeId),
      ["probe-a", "probe-b", "probe-c"]
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("keeps one visual-only replay when every execution has zero probe coverage", async () => {
  const directory = await mkdtemp(join(tmpdir(), "final-trace-zero-coverage-"));
  const suite = fixtureSuite();
  const instrumentation = fixtureInstrumentation();

  try {
    const variants = [];
    for (const [index, trace] of suite.traces.entries()) {
      const tracePath = join(directory, `trace-${index + 1}.json`);
      const verificationPath = join(directory, `verification-${index + 1}.json`);
      await writeFile(tracePath, JSON.stringify(trace));
      await writeFile(verificationPath, JSON.stringify({
        version: 1,
        results: [{
          index,
          traceName: trace.name,
          status: "failed",
          passedProbeIds: [],
          observedProbeIds: []
        }]
      }));
      variants.push({
        variantId: `zero-${index + 1}`,
        originalTraceNumber: index + 1,
        traceName: trace.name,
        phase: "discovery",
        tracePath,
        verificationPath,
        replayDurationMs: trace.events.at(-1).t,
        passedProbeIds: []
      });
    }
    const selectionReport = {
      version: 2,
      status: "completed_with_uncovered",
      iterations: [],
      variants,
      coverage: suite.traces.map((trace, index) => ({
        probeId: `probe-${String.fromCharCode(97 + index)}`,
        targetId: `target-${String.fromCharCode(97 + index)}`,
        originalTraceNumber: index + 1,
        originalTraceName: trace.name,
        status: index === 0 ? "replay_trace_issue" : "uncovered",
        ...(index === 0
          ? {
              failureClassification: {
                classification: "replay_trace_issue",
                reason: "the trigger could not be replayed reliably"
              }
            }
          : {})
      })),
      artifacts: {}
    };

    const output = await optimizeFinalTraceSelection({
      suite,
      workingSuite: structuredClone(suite),
      instrumentation,
      selectionReport,
      selectionReportPath: join(directory, "selection-report.json")
    });

    assert.equal(output.report.status, "completed");
    assert.equal(output.report.summary.coverableTargets, 0);
    assert.equal(output.report.summary.selectedTraces, 1);
    assert.equal(output.report.summary.totalReplayDurationMs, 20);
    assert.equal(output.report.summary.replayTraceIssueTargets, 1);
    assert.equal(output.report.summary.ignoredUncoveredTargets, 3);
    assert.equal(output.report.selected[0].verificationMode, "visual_only");
    assert.deepEqual(output.report.selected[0].assignedProbeIds, []);
    assert.deepEqual(output.report.selected[0].assignedTargetIds, []);
    assert.equal(output.report.visualOnlyFallback.sourceCandidateId, "variant-zero-4");
    assert.equal(output.traceSuite.traces.length, 1);
    assert.deepEqual(output.traceSuite.traces[0].coverage, []);
    assert.deepEqual(output.traceSuite.evaluationCatalog, []);
    assert.deepEqual(output.instrumentation.entries, []);
    assert.deepEqual(
      output.report.coverage.map((item) => item.status),
      ["replay_trace_issue", "ignored_uncovered", "ignored_uncovered", "ignored_uncovered"]
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("optimizes verified executions from a wave selection report", async () => {
  const directory = await mkdtemp(join(tmpdir(), "final-wave-optimizer-"));
  const suite = fixtureSuite();
  const instrumentation = fixtureInstrumentation();
  const variantSpecs = [
    { id: "v0001-w0-t001-trace-a", traceIndex: 0, probes: ["probe-a", "probe-b"] },
    { id: "v0002-w1-t004-trace-d", traceIndex: 3, probes: ["probe-b", "probe-c", "probe-d"] }
  ];

  try {
    const variants = [];
    for (const spec of variantSpecs) {
      const trace = suite.traces[spec.traceIndex];
      const tracePath = join(directory, spec.id + ".json");
      const verificationPath = join(directory, spec.id + "-verification.json");
      await writeFile(tracePath, JSON.stringify(trace));
      await writeFile(verificationPath, JSON.stringify({
        version: 1,
        results: [{
          index: spec.traceIndex,
          traceName: trace.name,
          status: "passed",
          passedProbeIds: spec.probes,
          observedProbeIds: spec.probes
        }]
      }));
      variants.push({
        variantId: spec.id,
        originalTraceNumber: spec.traceIndex + 1,
        traceName: trace.name,
        phase: spec.traceIndex === 0 ? "discovery" : "repair",
        tracePath,
        verificationPath,
        replayDurationMs: trace.events.at(-1).t,
        passedProbeIds: spec.probes
      });
    }
    const selectionReport = {
      version: 2,
      strategy: "wavefront-verified-donor-reuse",
      status: "completed",
      iterations: [],
      variants,
      coverage: suite.traces.map((trace, index) => ({
        probeId: "probe-" + String.fromCharCode(97 + index),
        targetId: "target-" + String.fromCharCode(97 + index),
        originalTraceNumber: index + 1,
        originalTraceName: trace.name,
        status: "covered"
      })),
      artifacts: {}
    };

    const output = await optimizeFinalTraceSelection({
      suite,
      workingSuite: structuredClone(suite),
      instrumentation,
      selectionReport,
      selectionReportPath: join(directory, "selection-report.json")
    });

    assert.equal(output.report.summary.candidateExecutions, 2);
    assert.equal(output.report.summary.coverableTargets, 4);
    assert.equal(output.report.summary.selectedTraces, 2);
    assert.deepEqual(
      output.report.selected.map((item) => item.candidateId).sort(),
      variantSpecs.map((item) => "variant-" + item.id).sort()
    );
    assert.equal(
      output.traceSuite.traces.filter(
        (trace) => trace.coverage.includes("target-b")
      ).length,
      2
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("keeps visual fallback traces and records skipped requirements as directly unmet", async () => {
  const directory = await mkdtemp(join(tmpdir(), "final-trace-dispositions-"));
  const suite = fixtureSuite();
  const instrumentation = fixtureInstrumentation();
  const verificationPath = join(directory, "verification.json");
  suite.probePlans[2] = {
    ...suite.probePlans[2],
    status: "visual_fallback",
    reason: "implemented canvas effect has no safe source anchor",
    visualProbe: {
      triggerQuestion: "Was the trigger opportunity reached?",
      effectQuestion: "Was the effect visible?",
      triggerEvidence: ["interaction visible"],
      expectedOutcome: ["effect visible"]
    }
  };
  suite.triggerSpecs[2] = {
    traceName: suite.traces[2].name,
    targetId: suite.scenarios[2].targetId,
    status: "visual_fallback",
    probeAssertion: null,
    visualProbe: suite.probePlans[2].visualProbe
  };
  instrumentation.entries[2] = {
    traceName: suite.traces[2].name,
    probeId: null,
    status: "visual_fallback"
  };
  suite.probePlans[3] = {
    ...suite.probePlans[3],
    status: "skip",
    reason: "candidate omits the requirement",
    finalDecision: { requirementSatisfied: false }
  };
  instrumentation.entries[3] = {
    traceName: suite.traces[3].name,
    probeId: null,
    status: "skip",
    requirementSatisfied: false
  };
  await writeFile(verificationPath, JSON.stringify({
    version: 1,
    results: [{
      index: 0,
      traceName: suite.traces[0].name,
      status: "passed",
      passedProbeIds: ["probe-a", "probe-b"],
      observedProbeIds: ["probe-a", "probe-b"]
    }]
  }));
  const selectionReport = {
    version: 2,
    status: "completed",
    iterations: [],
    variants: [{
      variantId: "source-a",
      originalTraceNumber: 1,
      traceName: suite.traces[0].name,
      phase: "discovery",
      tracePath: join(directory, "trace-a.json"),
      verificationPath
    }],
    coverage: [
      coverageRow(suite, 0, "probe-a", "covered"),
      coverageRow(suite, 1, "probe-b", "covered"),
      coverageRow(suite, 2, null, "visual_fallback"),
      coverageRow(suite, 3, null, "skip", "candidate omits the requirement")
    ],
    artifacts: {}
  };
  await writeFile(selectionReport.variants[0].tracePath, JSON.stringify(suite.traces[0]));

  try {
    const output = await optimizeFinalTraceSelection({
      suite,
      workingSuite: structuredClone(suite),
      instrumentation,
      selectionReport,
      selectionReportPath: join(directory, "selection-report.json")
    });

    assert.equal(output.report.summary.visualFallbackTargets, 1);
    assert.equal(output.report.summary.directlyUnmetTargets, 1);
    assert.equal(output.traceSuite.traces.length, 2);
    assert.equal(output.traceSuite.evaluationCatalog.length, 3);
    assert.equal(
      output.traceSuite.evaluationCatalog.find(
        (item) => item.targetId === "target-c"
      ).verificationMode,
      "visual_fallback"
    );
    assert.equal(
      output.report.coverage.find((item) => item.targetId === "target-d").status,
      "skip_unmet"
    );
    assert.ok(
      output.report.selected.some((item) => item.candidateId === "visual-target-c")
    );
    assert.equal(buildProbeDefinitions({
      suite: output.traceSuite,
      instrumentation: output.instrumentation
    }).length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

function coverageRow(suite, index, probeId, status, reason = null) {
  return {
    probeId,
    targetId: suite.scenarios[index].targetId,
    originalTraceNumber: index + 1,
    originalTraceName: suite.traces[index].name,
    status,
    reason
  };
}

function candidate(candidateId, replayDurationMs, passedProbeIds) {
  return { candidateId, replayDurationMs, passedProbeIds };
}

function fixtureSuite() {
  const durations = [100, 30, 30, 20];
  const traces = durations.map((duration, index) => {
    const suffix = String.fromCharCode(97 + index);
    return {
      version: 1,
      name: "trace-" + suffix,
      purpose: "purpose " + suffix,
      coverage: ["target-" + suffix],
      viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
      target: { randomSeed: "seed-" + suffix },
      timing: { fps: 60, maxDurationMs: 1000 },
      events: [{ t: duration, type: "wait" }]
    };
  });
  const scenarios = traces.map((trace, index) => ({
    targetId: trace.coverage[0],
    originalTarget: "target " + (index + 1),
    expectedOutcome: { description: "outcome", judge: "vlm" }
  }));
  return {
    version: 2,
    name: "optimizer-fixture",
    traces,
    scenarios,
    probePlans: traces.map((trace, index) => ({
      traceName: trace.name,
      targetId: scenarios[index].targetId
    })),
    triggerSpecs: traces.map((trace, index) => ({
      traceName: trace.name,
      targetId: scenarios[index].targetId,
      probeAssertion: { type: "reached", minimumCount: 1 }
    }))
  };
}

function fixtureInstrumentation() {
  return {
    version: 2,
    instrumentedRoot: "/fixture/instrumented",
    entries: ["a", "b", "c", "d"].map((suffix) => ({
      traceName: "trace-" + suffix,
      probeId: "probe-" + suffix,
      status: "instrumented"
    })),
    summary: { total: 4, instrumented: 4, skipped: 0 }
  };
}
