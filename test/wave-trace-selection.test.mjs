import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  rankDonorVariants,
  runWaveTraceSelection
} from "../src/wave-trace-selection.mjs";

test("discovers coverage before repair and offers verified traces as generic donors", async () => {
  const outputDir = await mkdtemp(join(tmpdir(), "wave-selection-"));
  const { suite, instrumentation } = fixture();
  const calls = [];
  let mediumVerifications = 0;

  const verifySuite = async ({ suite: currentSuite, traceNumbers }) => {
    const traceNumber = traceNumbers[0];
    calls.push(`verify:${traceNumber}`);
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
      mediumVerifications++;
      return verification({
        traceNumber,
        trace,
        probeId: "probe-b",
        status: mediumVerifications === 1 ? "failed" : "passed",
        passedProbeIds: mediumVerifications === 1 ? [] : ["probe-b"]
      });
    }
    throw new Error(`trace ${traceNumber} should be skipped after probe-a coverage`);
  };

  const repairTraces = async ({
    suite: currentSuite,
    traceNumbers,
    donorVariants,
    outputDir: repairDir
  }) => {
    const traceNumber = traceNumbers[0];
    calls.push(`repair:${traceNumber}`);
    assert.equal(traceNumber, 2);
    assert.ok(donorVariants.some((donor) =>
      donor.originalTraceNumber === 3 && donor.passedProbeIds.includes("probe-c")
    ));
    const repaired = structuredClone(currentSuite);
    repaired.traces[traceNumber - 1].purpose = "repaired from verified prerequisite";
    const trace = repaired.traces[traceNumber - 1];
    const roundTracePath = join(repairDir, "executed-round-trace.json");
    await writeFile(roundTracePath, JSON.stringify({
      ...trace,
      events: [
        ...trace.events,
        { t: 950, type: "screenshot", path: "checkpoint.png" }
      ]
    }));
    return {
      traceSuite: repaired,
      reportPath: join(repairDir, "repair-report.json"),
      report: {
        results: [{
          traceNumber,
          traceName: trace.name,
          status: "completed",
          resolution: "own probe passed",
          reuseDecision: {
            mode: "donor_prefix",
            donorVariantId: donorVariants[0].variantId,
            cutoff: { eventIndex: 0 },
            reason: "verified donor reaches the shared prerequisite"
          },
          donorVariantId: donorVariants[0].variantId,
          rounds: [{
            roundNumber: 1,
            tracePath: roundTracePath,
            imagePaths: [],
            finalProbe: verification({
              traceNumber,
              trace,
              probeId: "probe-b",
              status: "passed",
              passedProbeIds: ["probe-b"]
            }).results[0],
            review: {
              progress: {
                advancedSincePrevious: true,
                stateSummary: "shared prerequisite reached"
              }
            }
          }],
          trace
        }]
      }
    };
  };

  try {
    const output = await runWaveTraceSelection({
      profile: {},
      sourceRoot: "/fixture/source",
      suite,
      instrumentation,
      url: "http://fixture.test/index.html",
      outputDir,
      repairWaves: 2,
      repairRoundsPerWave: 3,
      verifySuite,
      repairTraces
    });

    assert.deepEqual(calls, ["verify:3", "verify:2", "repair:2", "verify:2"]);
    assert.equal(output.report.status, "completed");
    assert.equal(output.report.waves[0].phase, "discovery");
    assert.equal(output.report.waves[0].newlyCoveredProbes, 2);
    assert.equal(output.report.waves[1].phase, "repair");
    assert.equal(output.report.waves[1].newlyCoveredProbes, 1);
    assert.equal(output.report.summary.coveredProbes, 3);
    assert.equal(output.report.summary.uncoveredProbes, 0);
    assert.equal(output.report.summary.repairInvocations, 1);
    assert.deepEqual(
      output.traceSuite.traces.map((trace) => trace.name),
      ["hard-c", "medium-b"]
    );
    const repairedIteration = output.report.iterations.find(
      (item) => item.phase === "repair" && item.originalTraceNumber === 2
    );
    assert.equal(repairedIteration.repair.reuseDecision.mode, "donor_prefix");
    assert.equal(repairedIteration.repair.roundVariantIds.length, 1);
    assert.equal(
      output.report.variants.some((item) => item.phase === "repair_round"),
      true
    );
    assert.equal(
      output.traceSuite.traces.some((trace) =>
        trace.events.some((event) => event.type === "screenshot")
      ),
      false
    );
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

test("preserves probe-verified partial donor confidence across retry runs", async () => {
  const outputDir = await mkdtemp(join(tmpdir(), "wave-selection-retry-donor-"));
  const { suite, instrumentation } = fixture();
  suite.scenarios[0].originalTarget = "The shared prerequisite is ready.";
  suite.scenarios[0].activation = "Reach the shared prerequisite.";
  suite.traces[1].events.push({ t: 1200, type: "wait" });

  try {
    const parent = await runWaveTraceSelection({
      profile: {},
      sourceRoot: "/fixture/source",
      suite,
      instrumentation,
      url: "http://fixture.test/index.html",
      outputDir: join(outputDir, "parent"),
      repairWaves: 0,
      verifySuite: async ({ suite: currentSuite, traceNumbers }) => {
        const traceNumber = traceNumbers[0];
        const currentTrace = currentSuite.traces[traceNumber - 1];
        if (traceNumber === 3) {
          return verification({
            traceNumber,
            trace: currentTrace,
            probeId: "probe-c",
            status: "failed",
            passedProbeIds: ["probe-a"]
          });
        }
        if (traceNumber === 2) {
          return verification({
            traceNumber,
            trace: currentTrace,
            probeId: "probe-b",
            status: "failed",
            passedProbeIds: ["probe-a"]
          });
        }
        throw new Error(`trace ${traceNumber} should be skipped after probe-a coverage`);
      }
    });

    const parentProvider = parent.report.selected.find(
      (item) => item.originalTraceNumber === 3
    );
    assert.equal(parentProvider.ownProbePassed, false);

    const carriedImagePath = join(outputDir, "carried-current-state.png");
    await writeFile(carriedImagePath, "fixture image bytes");
    const parentReportWithCurrentState = JSON.parse(
      await readFile(parent.reportPath, "utf8")
    );
    const latestTraceTwo = [...parentReportWithCurrentState.variants]
      .reverse()
      .find((item) => item.originalTraceNumber === 2);
    latestTraceTwo.stateEvidence = {
      source: "executed_repair_round",
      roundNumber: 2,
      randomSeed: "carried-seed",
      stateSummary: "carried unresolved current state",
      imagePaths: [carriedImagePath]
    };
    await writeFile(
      parent.reportPath,
      JSON.stringify(parentReportWithCurrentState)
    );

    const legacyReportPath = join(outputDir, "legacy-selection-report.json");
    const legacyReport = structuredClone(parentReportWithCurrentState);
    delete legacyReport.configuration.deterministicRuntimeVersion;
    await writeFile(legacyReportPath, JSON.stringify(legacyReport));
    await assert.rejects(
      runWaveTraceSelection({
        profile: {},
        sourceRoot: "/fixture/source",
        suite,
        instrumentation,
        url: "http://fixture.test/index.html",
        outputDir: join(outputDir, "legacy-child"),
        retryReportPath: legacyReportPath,
        traceNumbers: [2],
        repairWaves: 0,
        verifySuite: async () => {
          throw new Error("incompatible retry must fail before replay");
        }
      }),
      /incompatible.*rerun discovery/
    );

    let childVerifications = 0;
    let sawPartialDonor = false;
    const child = await runWaveTraceSelection({
      profile: {},
      sourceRoot: "/fixture/source",
      suite,
      instrumentation,
      url: "http://fixture.test/index.html",
      outputDir: join(outputDir, "child"),
      retryReportPath: parent.reportPath,
      traceNumbers: [2],
      repairWaves: 1,
      verifySuite: async ({ suite: currentSuite, traceNumbers }) => {
        const traceNumber = traceNumbers[0];
        const currentTrace = currentSuite.traces[traceNumber - 1];
        childVerifications++;
        return verification({
          traceNumber,
          trace: currentTrace,
          probeId: "probe-b",
          status: childVerifications === 1 ? "failed" : "passed",
          passedProbeIds: childVerifications === 1 ? [] : ["probe-b"]
        });
      },
      repairTraces: async ({
        suite: currentSuite,
        traceNumbers,
        donorVariants,
        initialStateEvidence,
        outputDir: repairDir
      }) => {
        assert.equal(
          initialStateEvidence?.stateSummary,
          "carried unresolved current state"
        );
        const donor = donorVariants.find(
          (item) => item.originalTraceNumber === 3
        );
        assert.ok(donor);
        assert.equal(donor.ownProbePassed, false);
        assert.equal(donor.donorConfidence, "probe_verified_partial");
        assert.deepEqual(donor.passedProbeIds, ["probe-a"]);
        sawPartialDonor = true;
        const traceNumber = traceNumbers[0];
        const repaired = structuredClone(currentSuite);
        const currentTrace = repaired.traces[traceNumber - 1];
        return {
          traceSuite: repaired,
          reportPath: join(repairDir, "repair-report.json"),
          report: {
            results: [{
              traceNumber,
              traceName: currentTrace.name,
              status: "completed",
              resolution: "used a probe-verified prerequisite",
              reuseDecision: {
                mode: "donor_prefix",
                donorVariantId: donor.variantId,
                cutoff: { eventIndex: 0 }
              },
              donorVariantId: donor.variantId,
              rounds: [],
              trace: currentTrace
            }]
          }
        };
      }
    });

    assert.equal(sawPartialDonor, true);
    assert.equal(child.report.summary.coveredProbes, 2);
    assert.equal(
      child.report.variants.some((item) =>
        item.phase === "parent_current" && item.originalTraceNumber === 2
      ),
      true
    );
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});

test("ranks complete and probe-verified partial donors by specific prerequisite", () => {
  const targetTrace = trace("allergy-score", "target-allergy", []);
  const targetProbe = {
    originalTraceNumber: 10,
    scenario: {
      originalTarget: "With the allergies skill active, non-cat tiles award doubled scoring.",
      activation: "Choose allergies from the bonus skill choice buttons, then score tiles."
    }
  };
  const broadTrace = trace("general-gameplay", "target-general", [
    { t: 100, type: "pointer.click", x: 10, y: 10 },
    { t: 900, type: "wait" }
  ]);
  broadTrace.purpose = "Play an ordinary gameplay round and score a cat tile.";
  const skillTrace = trace("bonus-skill-choice", "target-skill", [
    { t: 100, type: "pointer.click", x: 20, y: 20 },
    { t: 900, type: "wait" }
  ]);
  skillTrace.purpose = "Reach the bonus skill choice UI and click a visible skill button.";
  const failedExactTrace = trace("failed-allergy", "target-failed", []);
  failedExactTrace.purpose = "Reach allergies skill choice and score non-cat tiles.";
  failedExactTrace.viewport = { width: 1600, height: 800, deviceScaleFactor: 1 };
  const variants = [
    donorVariant(1, broadTrace, true),
    donorVariant(2, skillTrace, true),
    donorVariant(3, failedExactTrace, false)
  ];
  const plan = {
    probeCatalog: [
      {
        probeId: "probe-1",
        originalTraceNumber: 1,
        scenario: { originalTarget: "ordinary scoring" }
      },
      {
        probeId: "probe-2",
        originalTraceNumber: 2,
        scenario: {
          originalTarget: "Choosing a bonus skill plays a confirmation sound.",
          activation: "Click a visible bonus skill choice button."
        }
      },
      {
        probeId: "probe-3",
        originalTraceNumber: 3,
        scenario: {
          originalTarget: "Allergies affects non-cat scoring.",
          activation: "Choose allergies and score non-cat tiles."
        }
      }
    ]
  };

  const ranked = rankDonorVariants({
    targetProbe,
    targetTrace,
    variants,
    plan,
    limit: 3
  });

  assert.deepEqual(ranked.map((item) => item.originalTraceNumber), [2, 3, 1]);
  assert.equal(ranked[0].donorConfidence, "complete_trace");
  assert.equal(ranked[1].donorConfidence, "probe_verified_partial");
  assert.equal(ranked[1].matchedStateNodes[0].stateNodeId, "probe:probe-3");
  assert.ok(ranked[0].candidateCutoffs.some((item) => item.eventIndex === 0));

  const nextWave = rankDonorVariants({
    targetProbe,
    targetTrace,
    variants,
    plan,
    limit: 3,
    excludedVariantIds: ["variant-3"]
  });
  assert.deepEqual(nextWave.map((item) => item.originalTraceNumber), [2, 1]);
});

test("exposes a VLM-reviewed executed state as a selectable donor node", () => {
  const targetTrace = trace("hiss-score", "target-hiss", []);
  const targetProbe = {
    originalTraceNumber: 2,
    scenario: {
      originalTarget: "Score a value-2 tile while HISS is active.",
      activation: "Choose HISS from the skill offer, then score a value-2 tile."
    }
  };
  const donorTrace = trace("hairball-attempt", "target-hairball", [
    { t: 100, type: "pointer.click", x: 10, y: 10 },
    { t: 900, type: "wait" }
  ]);
  const variant = donorVariant(1, donorTrace, false);
  variant.stateSummary =
    "The executed skill offer visibly shows SPRAYER, HISS, and LOAF; HISS is centered.";
  variant.stateEvidence = {
    source: "executed_repair_round",
    roundNumber: 1,
    randomSeed: "hiss-visible-seed",
    imagePaths: ["/tmp/hiss-visible.png"]
  };
  const plan = {
    probeCatalog: [{
      probeId: "probe-1",
      originalTraceNumber: 1,
      scenario: { originalTarget: "A generic skill offer is visible." }
    }]
  };

  const ranked = rankDonorVariants({
    targetProbe,
    targetTrace,
    variants: [variant],
    plan,
    limit: 1
  });

  assert.equal(ranked.length, 1);
  assert.equal(ranked[0].matchedStateNodes[0].stateNodeId, "executed:variant-1");
  assert.equal(ranked[0].matchedStateNodes[0].evidenceKind, "executed_visual");
  assert.equal(ranked[0].executedStateEvidence.imageCount, 1);
});

function fixture() {
  const traces = [
    trace("easy-a", "target-a", [{ t: 0, type: "pointer.click", x: 1, y: 1 }]),
    trace("medium-b", "target-b", [
      { t: 0, type: "pointer.click", x: 2, y: 2 },
      { t: 100, type: "marker", label: "middle" },
      { t: 200, type: "pointer.click", x: 3, y: 3 }
    ]),
    trace("hard-c", "target-c", [
      { t: 0, type: "pointer.move", x: 4, y: 4 },
      { t: 100, type: "pointer.click", x: 4, y: 4 },
      { t: 200, type: "marker", label: "shared prerequisite" },
      { t: 300, type: "pointer.down", x: 4, y: 4 },
      { t: 400, type: "pointer.up", x: 4, y: 4 }
    ])
  ];
  const scenarios = traces.map((item, index) => ({
    targetId: item.coverage[0],
    originalTarget: `target ${index + 1}`,
    activation: index > 0 ? "reach the shared prerequisite" : "start",
    triggerState: { description: `state ${index + 1}` },
    sourceEvidence: [{ sourceFile: "src/game.ts", symbol: `state${index + 1}` }]
  }));
  const triggerSpecs = traces.map((item, index) => ({
    traceName: item.name,
    targetId: scenarios[index].targetId,
    probeAssertion: { type: "reached", minimumCount: 1 }
  }));
  const entries = [
    entry("easy-a", "probe-a"),
    entry("medium-b", "probe-b"),
    entry("hard-c", "probe-c")
  ];
  return {
    suite: {
      version: 3,
      name: "fixture",
      scenarios,
      probePlans: traces.map((item, index) => ({
        targetId: scenarios[index].targetId,
        traceName: item.name
      })),
      traces,
      triggerSpecs
    },
    instrumentation: {
      version: 2,
      instrumentedRoot: "/fixture/instrumented",
      entries,
      summary: { total: 3, instrumented: 3, skipped: 0 }
    }
  };
}

function trace(name, targetId, events) {
  return {
    version: 1,
    name,
    purpose: `${name} purpose`,
    coverage: [targetId],
    viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
    target: { path: "/index.html", randomSeed: `${name}-seed` },
    timing: { fps: 60, maxDurationMs: 10000 },
    events
  };
}

function entry(traceName, probeId) {
  return { traceName, probeId, status: "instrumented" };
}

function donorVariant(originalTraceNumber, donorTrace, ownProbePassed) {
  return {
    variantId: `variant-${originalTraceNumber}`,
    originalTraceNumber,
    traceName: donorTrace.name,
    purpose: donorTrace.purpose,
    wave: 0,
    ownProbePassed,
    passedProbeIds: [`probe-${originalTraceNumber}`],
    stateSummary: donorTrace.purpose,
    trace: donorTrace
  };
}

function verification({ traceNumber, trace, probeId, status, passedProbeIds }) {
  return {
    version: 1,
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
      failedProbeIds: status === "passed" ? [] : [probeId],
      observedProbeIds: passedProbeIds,
      probeResults: [],
      probeRecords: {},
      runtimeErrors: []
    }]
  };
}
