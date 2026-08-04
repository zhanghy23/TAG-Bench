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
