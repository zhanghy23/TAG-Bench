import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chunk,
  generateTargets,
  generateTrace,
  loadSavedTraceBatch,
  normalizeProbePlanBatch,
  normalizeTraceBatchDetailed,
  recoverProbePlanBatchAfterRetries,
  replanTraceProbes,
  validateProbePlanAnchors
} from "../src/trace-agent.mjs";
import { formatTargetText } from "../src/target-contract.mjs";

test("rejects legacy probe dispositions", () => {
  const scenarios = [{ targetId: "target-1" }];
  const traces = [{ name: "trace-1", purpose: "purpose-1" }];
  const output = normalizeProbePlanBatch({
    version: 6,
    probePlans: [{
      targetId: "target-1",
      traceName: "trace-1",
      purpose: "purpose-1",
      status: "skip",
      probeTemplate: null,
      triggerBoundary: null,
      anchor: null,
      assertionParameters: null,
      reason: "legacy status"
    }]
  }, scenarios, traces);

  assert.match(output.error, /status must be single_probe, requirement_missing, or composite_required/);
});

test("accepts a unique enclosing callback registration anchor when the inner callback repeats", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "probe-enclosing-anchor-"));
  await writeFile(
    join(sourceRoot, "game.ts"),
    [
      "class Game {",
      "  bind() {",
      "    this.button('play', () => this.startGame());",
      "    this.button('again', () => this.startGame());",
      "  }",
      "}"
    ].join("\n"),
    "utf8"
  );
  try {
    const plan = {
      status: "single_probe",
      anchor: {
        sourceFile: "game.ts",
        symbol: "Game.bind",
        exactSource: "this.button('play', () => this.startGame());"
      }
    };
    assert.equal(await validateProbePlanAnchors([plan], sourceRoot), null);

    const duplicateInner = structuredClone(plan);
    duplicateInner.anchor.exactSource = "() => this.startGame()";
    assert.match(
      await validateProbePlanAnchors([duplicateInner], sourceRoot),
      /smallest unique enclosing registration/
    );
  } finally {
    await rm(sourceRoot, { recursive: true, force: true });
  }
});

test("normalizes exactly the three version 6 probe dispositions", () => {
  const statuses = [
    "single_probe",
    "requirement_missing",
    "composite_required"
  ];
  const scenarios = statuses.map((status, index) => ({
    targetId: `target-v5-${index + 1}`
  }));
  const traces = statuses.map((status, index) => ({
    name: `trace-v5-${index + 1}`,
    purpose: `purpose-v5-${index + 1}`
  }));
  const aligned = (index, value) => ({
    targetId: scenarios[index].targetId,
    traceName: traces[index].name,
    purpose: traces[index].purpose,
    ...value
  });
  const output = normalizeProbePlanBatch({
    version: 6,
    probePlans: [
      aligned(0, {
        status: "single_probe",
        probeTemplate: "statement_after_reached",
        triggerBoundary: { kind: "function_call" },
        anchor: {
          sourceFile: "src/game.ts",
          symbol: "Game.step",
          exactSource: "activate();"
        },
        assertionParameters: null,
        sourceEvidence: []
      }),
      aligned(1, {
        status: "requirement_missing",
        probeTemplate: null,
        triggerBoundary: null,
        anchor: null,
        assertionParameters: null,
        sourceEvidence: [],
        implementationEvidence: [evidence("Game")],
        reason: "mechanic is omitted",
        finalDecision: { requirementSatisfied: false }
      }),
      aligned(2, {
        status: "composite_required",
        probeTemplate: null,
        triggerBoundary: null,
        anchor: null,
        assertionParameters: null,
        sourceEvidence: [],
        implementationEvidence: [evidence("Game.draw")],
        attemptedSingleProbeStrategies: [
          "the creation site cannot prove the later action",
          "the later action site lacks the required origin state"
        ],
        reason: "the complete condition requires observations from multiple source locations"
      })
    ]
  }, scenarios, traces);

  assert.equal(output.error, null);
  assert.deepEqual(output.plans.map((plan) => plan.status), statuses);
  assert.equal(output.plans[2].anchor, null);
  assert.equal(output.plans[2].assertion, null);
});

test("preserves valid dispositions and downgrades only an invalid single probe after retries", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "probe-plan-fallback-"));
  await writeFile(
    join(sourceRoot, "game.ts"),
    [
      "function validHandler() { start(); }",
      "function duplicateHandler() { activate(); activate(); }"
    ].join("\n"),
    "utf8"
  );
  const statuses = [
    "single_probe",
    "requirement_missing",
    "composite_required",
    "single_probe"
  ];
  const scenarios = statuses.map((_, index) => ({
    targetId: `target-${index + 1}`
  }));
  const traces = statuses.map((_, index) => ({
    name: `trace-${index + 1}`,
    purpose: `purpose-${index + 1}`
  }));
  const aligned = (index, value) => ({
    targetId: scenarios[index].targetId,
    traceName: traces[index].name,
    purpose: traces[index].purpose,
    ...value
  });
  const value = {
    version: 6,
    probePlans: [
      aligned(0, {
        status: "single_probe",
        probeTemplate: "function_reached",
        triggerBoundary: { kind: "function_entry" },
        anchor: {
          sourceFile: "game.ts",
          symbol: "validHandler",
          exactSource: "function validHandler() { start(); }"
        },
        assertionParameters: null,
        sourceEvidence: []
      }),
      aligned(1, {
        status: "requirement_missing",
        probeTemplate: null,
        triggerBoundary: null,
        anchor: null,
        assertionParameters: null,
        sourceEvidence: [],
        implementationEvidence: [evidence("MissingMechanic")],
        reason: "mechanic is omitted",
        finalDecision: { requirementSatisfied: false }
      }),
      aligned(2, {
        status: "composite_required",
        probeTemplate: null,
        triggerBoundary: null,
        anchor: null,
        assertionParameters: null,
        sourceEvidence: [],
        implementationEvidence: [evidence("CompositeMechanic")],
        attemptedSingleProbeStrategies: [
          "creation cannot prove later use",
          "later use cannot prove origin"
        ],
        reason: "multiple locations are required"
      }),
      aligned(3, {
        status: "single_probe",
        probeTemplate: "statement_after_reached",
        triggerBoundary: { kind: "statement" },
        anchor: {
          sourceFile: "game.ts",
          symbol: "duplicateHandler",
          exactSource: "activate();"
        },
        assertionParameters: null,
        sourceEvidence: []
      })
    ]
  };

  try {
    const output = await recoverProbePlanBatchAfterRetries({
      value,
      scenarios,
      traces,
      sourceRoot,
      attempts: 3
    });
    assert.equal(output.error, null);
    assert.deepEqual(
      output.plans.map((plan) => plan.status),
      ["single_probe", "requirement_missing", "composite_required", "composite_required"]
    );
    assert.equal(output.fallbacks.length, 1);
    assert.equal(output.fallbacks[0].targetId, "target-4");
    assert.equal(output.plans[1].finalDecision.requirementSatisfied, false);
    assert.equal(output.plans[2].reason, "multiple locations are required");
    assert.deepEqual(output.plans[3].probePlanFallback, {
      from: "single_probe",
      to: "composite_required",
      stage: "probe_plan_validation",
      attempts: 3,
      reason: output.fallbacks[0].reason
    });
    assert.equal(output.plans[3].anchor, null);
  } finally {
    await rm(sourceRoot, { recursive: true, force: true });
  }
});

test("does not coerce malformed non-single dispositions during compatibility fallback", async () => {
  const scenarios = [{ targetId: "target-1" }];
  const traces = [{ name: "trace-1", purpose: "purpose-1" }];
  const output = await recoverProbePlanBatchAfterRetries({
    value: {
      version: 6,
      probePlans: [{
        targetId: "target-1",
        traceName: "trace-1",
        purpose: "purpose-1",
        status: "requirement_missing",
        probeTemplate: null,
        triggerBoundary: null,
        anchor: null,
        assertionParameters: null,
        implementationEvidence: [],
        reason: "mechanic is omitted",
        finalDecision: { requirementSatisfied: false }
      }]
    },
    scenarios,
    traces,
    sourceRoot: ".",
    attempts: 3
  });

  assert.equal(output.plans, null);
  assert.deepEqual(output.fallbacks, []);
  assert.match(
    output.error,
    /requirement_missing requires non-empty implementationEvidence proving absence/
  );
});

test("rejects a normalized probe plan whose exact anchor is not verbatim source", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "probe-anchor-source-"));
  await writeFile(
    join(sourceRoot, "game.ts"),
    "function start() { hero = { maxLife: 100, cool: 0 }; }",
    "utf8"
  );
  try {
    const error = await validateProbePlanAnchors([{
      status: "single_probe",
      anchor: {
        sourceFile: "game.ts",
        symbol: "start",
        exactSource: "hero = { maxLife: 100 };"
      }
    }], sourceRoot);
    assert.match(error, /occurs 0 time\(s\)/);
  } finally {
    await rm(sourceRoot, { recursive: true, force: true });
  }
});

test("replans and instruments probes without regenerating scenarios or traces", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "probe-replan-source-"));
  const outputRoot = join(sourceRoot, "..", `probe-replan-output-${Date.now()}`);
  const scenario = {
    targetId: "target-1",
    triggerState: { description: "the start handler is accepted" },
    expectedOutcome: { description: "the game becomes visible" }
  };
  const trace = {
    name: "start-trace",
    purpose: "accept start input",
    coverage: ["target-1"],
    steps: []
  };
  const response = {
    version: 6,
    probePlans: [{
      targetId: "target-1",
      traceName: "start-trace",
      purpose: "accept start input",
      status: "single_probe",
      probeTemplate: "function_reached",
      triggerBoundary: { kind: "function_entry" },
      anchor: {
        sourceFile: "index.html",
        symbol: "startGame",
        exactSource: "function startGame() {}"
      },
      assertionParameters: null,
      sourceEvidence: []
    }]
  };
  let instrumentedPlans = null;
  await writeFile(
    join(sourceRoot, "index.html"),
    "<script>function startGame() {}</script>",
    "utf8"
  );

  try {
    const output = await replanTraceProbes({
      profile: traceTestProfile(),
      sourceRoot,
      suite: {
        version: 2,
        name: "existing suite",
        scenarios: [scenario],
        traces: [trace],
        probePlans: [{ status: "visual_fallback" }],
        triggerSpecs: []
      },
      instrumentationOutputRoot: outputRoot,
      createCompletion: async () => ({
        text: JSON.stringify(response),
        payload: { fixture: true }
      }),
      createInstrumentationSession: async () => ({
        async instrumentBatch({ plans }) {
          instrumentedPlans = plans;
        },
        report() {
          return {
            summary: { instrumented: 1 },
            instrumentedRoot: outputRoot,
            entries: [{ status: "instrumented" }]
          };
        }
      })
    });

    assert.equal(output.traceSuite.probePlanVersion, 6);
    assert.equal(output.traceSuite.probePlans[0].status, "single_probe");
    assert.deepEqual(output.traceSuite.traces[0], trace);
    assert.equal(instrumentedPlans[0].status, "single_probe");
  } finally {
    await rm(sourceRoot, { recursive: true, force: true });
    await rm(outputRoot, { recursive: true, force: true });
  }
});

test("records exhausted instrumentation as composite_required in the trace suite", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "probe-instrumentation-fallback-"));
  const outputRoot = join(sourceRoot, "instrumented");
  const scenario = {
    targetId: "target-1",
    triggerState: { description: "the start handler is accepted" },
    expectedOutcome: { description: "the game becomes visible" }
  };
  const trace = {
    name: "start-trace",
    purpose: "accept start input",
    coverage: ["target-1"],
    steps: []
  };
  const response = {
    version: 6,
    probePlans: [{
      targetId: "target-1",
      traceName: "start-trace",
      purpose: "accept start input",
      status: "single_probe",
      probeTemplate: "function_reached",
      triggerBoundary: { kind: "function_entry" },
      anchor: {
        sourceFile: "index.html",
        symbol: "startGame",
        exactSource: "function startGame() {}"
      },
      assertionParameters: null,
      sourceEvidence: []
    }]
  };
  await writeFile(
    join(sourceRoot, "index.html"),
    "<script>function startGame() {}</script>",
    "utf8"
  );

  try {
    const output = await replanTraceProbes({
      profile: traceTestProfile(),
      sourceRoot,
      suite: {
        version: 2,
        name: "existing suite",
        scenarios: [scenario],
        traces: [trace],
        probePlans: [{ status: "single_probe" }],
        triggerSpecs: []
      },
      instrumentationOutputRoot: outputRoot,
      createCompletion: async () => ({
        text: JSON.stringify(response),
        payload: { fixture: true }
      }),
      createInstrumentationSession: async () => ({
        async instrumentBatch() {},
        report() {
          return {
            summary: { total: 1, instrumented: 0, composite_required: 1 },
            instrumentedRoot: outputRoot,
            entries: [{
              targetId: "target-1",
              traceName: "start-trace",
              status: "composite_required",
              verificationMode: "composite_required",
              reason: "single-probe edit remained invalid",
              instrumentationFallback: {
                from: "single_probe",
                attempts: 3,
                reason: "replacement did not match the source"
              }
            }]
          };
        }
      })
    });

    assert.equal(output.traceSuite.probePlans[0].status, "composite_required");
    assert.equal(
      output.traceSuite.probePlans[0].probePlanFallback.stage,
      "probe_instrumentation"
    );
    assert.equal(output.traceSuite.triggerSpecs[0].status, "composite_required");
  } finally {
    await rm(sourceRoot, { recursive: true, force: true });
  }
});

function evidence(symbol) {
  return {
    sourceFile: "src/game.ts",
    symbol,
    evidence: "inspected implementation evidence"
  };
}

test("splits validation targets into sequential batches of ten", () => {
  const targets = Array.from({ length: 12 }, (_, index) => `target-${index + 1}`);
  assert.deepEqual(chunk(targets), [
    targets.slice(0, 10),
    targets.slice(10, 12)
  ]);
});

test("generates targets without entering trace or trigger generation", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "target-agent-source-"));
  const targetPlan = {
    name: "target-only fixture",
    description: "A fixture game where the player completes one round.",
    targets: ["start the game", "complete one round"]
  };
  const inventory = {
    scannerRole: "fixture",
    categories: [],
    summary: {
      candidateCount: 2,
      categoryCounts: {}
    }
  };
  const plannerCall = {
    stage: "target-consolidation",
    input: {},
    output: targetPlan,
    parseError: null,
    rawText: JSON.stringify(targetPlan),
    rawResponse: { fixture: true }
  };
  await writeFile(
    join(sourceRoot, "index.html"),
    "<script>function startGame() {}</script><canvas></canvas>",
    "utf8"
  );

  try {
    const output = await generateTargets({
      profile: {
        maxSourceBytes: 10000,
        maxSourceFileBytes: 10000
      },
      sourceRoot,
      establishDeterminism: async () => {
        throw new Error("source-only target generation must not probe the runtime");
      },
      scanSource: () => inventory,
      planTargets: async ({ determinismSummary, inventory: suppliedInventory }) => {
        assert.equal(determinismSummary, null);
        assert.equal(suppliedInventory, inventory);
        return {
          targetPlan,
          targets: targetPlan.targets,
          calls: [plannerCall],
          warnings: [],
          report: {
            version: 1,
            categoryCallCount: 9,
            finalTargetCount: targetPlan.targets.length
          }
        };
      }
    });

    assert.deepEqual(output.targetPlan, targetPlan);
    assert.deepEqual(output.targets, targetPlan.targets);
    assert.equal(output.calls.length, 1);
    assert.equal(output.rawText, JSON.stringify(targetPlan));
    assert.equal(output.determinism, null);
    assert.equal("traceSuite" in output, false);
  } finally {
    await rm(sourceRoot, { recursive: true, force: true });
  }
});

test("trace resume reuses a completed saved batch without model calls", async () => {
  const temp = await mkdtemp(join(tmpdir(), "trace-agent-resume-"));
  const sourceRoot = join(temp, "source");
  const outputRoot = join(temp, "instrumented");
  const prefix = join(temp, "trace-suite.json");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  await writeFile(
    join(sourceRoot, "index.html"),
    "<script>function fixtureHandler() {}</script><canvas></canvas>",
    "utf8"
  );
  const targetText = "start the fixture";
  const scenario = {
    targetId: "target-001",
    originalTarget: targetText,
    activation: "load the fixture",
    triggerState: {
      description: "fixtureHandler is entered",
      whyThisIsTheTrigger: "the handler is the activation boundary"
    },
    expectedOutcome: { description: targetText, judge: "vlm" },
    observationPlan: {
      recommendedDurationMs: 1200,
      basis: "fixture outcome settles within 1200ms"
    },
    traceGoal: "enter fixtureHandler",
    mustNotValidateInTrace: [targetText],
    sourceEvidence: []
  };
  const trace = {
    version: 1,
    name: "fixture-trace",
    purpose: scenario.traceGoal,
    coverage: [scenario.targetId],
    timing: { fps: 60, maxDurationMs: 2000, postTriggerObservationMs: 1200 },
    events: [
      { t: 0, type: "marker", label: "trigger state observation window" }
    ]
  };
  const probePlan = {
    targetId: scenario.targetId,
    traceName: trace.name,
    purpose: trace.purpose,
    status: "single_probe",
    probeTemplate: "function_reached",
    triggerBoundary: {
      kind: "lifecycle_entry",
      description: "fixtureHandler is called",
      whyThisProvesTrigger: "the function entry is the trigger state",
      excludedOutcomes: [targetText]
    },
    anchor: {
      sourceFile: "index.html",
      symbol: "fixtureHandler",
      exactSource: "function fixtureHandler() {}"
    },
    assertionParameters: null,
    sourceEvidence: []
  };
  const probeResponse = JSON.stringify({ version: 6, probePlans: [probePlan] });
  await Promise.all([
    writeFile(
      `${prefix}.scenario-batch-01.output.json`,
      JSON.stringify({ version: 1, scenarios: [scenario] }),
      "utf8"
    ),
    writeFile(
      `${prefix}.trace-batch-01.output.json`,
      JSON.stringify({ version: 2, traces: [trace] }),
      "utf8"
    ),
    writeFile(
      `${prefix}.probe-plan-batch-01.output.json`,
      probeResponse,
      "utf8"
    ),
    writeFile(
      `${prefix}.probe-plan-batch-01.input.json`,
      JSON.stringify({ messages: [{ role: "system", content: "probe" }] }),
      "utf8"
    ),
    writeFile(`${prefix}.probe-plan-batch-01.raw.txt`, probeResponse, "utf8")
  ]);

  const originalFetch = globalThis.fetch;
  let restoreCalls = 0;
  globalThis.fetch = async () => {
    throw new Error("a completed resumed batch must not call the model");
  };
  try {
    const output = await generateTrace({
      profile: {
        maxSourceBytes: 10000,
        maxSourceFileBytes: 10000
      },
      sourceRoot,
      targetPlan: { name: "resume fixture", targets: [targetText] },
      resume: true,
      resumePrefix: prefix,
      instrumentationOutputRoot: outputRoot,
      createInstrumentationSession: async ({ resume }) => {
        assert.equal(resume, true);
        let entries = [];
        return {
          async restoreBatch({ plans, traces }) {
            restoreCalls++;
            entries = plans.map((plan, index) => ({
              targetId: plan.targetId,
              traceName: traces[index].name,
              status: "instrumented"
            }));
            return { restored: true, entries };
          },
          async instrumentBatch() {
            assert.fail("completed instrumentation must not be generated again");
          },
          report() {
            return {
              summary: { total: entries.length, instrumented: entries.length },
              entries,
              sites: [],
              batches: []
            };
          }
        };
      },
      establishDeterminism: fixtureDeterminism,
      scanSource: () => assert.fail("source scanner must not run for supplied targets"),
      planTargets: async () => assert.fail("target planner must not run for supplied targets")
    });
    assert.equal(restoreCalls, 1);
    assert.equal(output.traceSuite.traces.length, 1);
    assert.equal(output.traceSuite.probePlans.length, 1);
    assert.equal(output.calls.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(temp, { recursive: true, force: true });
  }
});

test("generates all traces before probe planning in sequential batches of ten", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "trace-agent-source-"));
  const originalFetch = globalThis.fetch;
  const targets = Array.from({ length: 12 }, (_, index) => ({
    targetId: `target-${String(index + 1).padStart(3, "0")}`,
    condition: `fixture condition ${index + 1}`,
    expectedOutcome: `validate target ${index + 1}`
  }));
  const targetTexts = targets.map(formatTargetText);
  const requests = [];
  const calls = [];
  const generatedTraceBatches = [];
  let traceBatchIndex = 0;
  let probeBatchIndex = 0;
  await writeFile(
    join(sourceRoot, "index.html"),
    "<script>function fixtureHandler() {}</script><canvas></canvas>",
    "utf8"
  );
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    requests.push(request);
    const userPrompt = request.messages.at(-1).content;
    let content;
    if (userPrompt.includes("Generate exactly one independent replay trace")) {
      const targetBatches = chunk(targets);
      const batchStart = targetBatches
        .slice(0, traceBatchIndex)
        .reduce((sum, batch) => sum + batch.length, 0);
      const targetBatch = targetBatches[traceBatchIndex];
      const batchNumber = traceBatchIndex + 1;
      const traces = targetBatch.map((target, index) => ({
        version: 1,
        name: `batch-${batchNumber}-trace-${index + 1}`,
        purpose: target.condition,
        coverage: [`target-${String(batchStart + index + 1).padStart(3, "0")}`],
        timing: { fps: 60, maxDurationMs: 2000, postTriggerObservationMs: 1200 },
        events: [
          { t: 0, type: "marker", label: "trigger state observation window" }
        ]
      }));
      traceBatchIndex++;
      generatedTraceBatches.push(traces);
      content = JSON.stringify({
        version: 2,
        traces
      });
    } else if (userPrompt.includes("classify every trace with exactly one version 6 probe disposition")) {
      const targetBatch = chunk(targets)[probeBatchIndex];
      const traces = generatedTraceBatches[probeBatchIndex++];
      content = JSON.stringify({
        version: 6,
        probePlans: traces.map((trace, index) => ({
          targetId: targetBatch[index].targetId,
          traceName: trace.name,
          purpose: trace.purpose,
          status: "single_probe",
          probeTemplate: "function_reached",
          triggerBoundary: {
            kind: "lifecycle_entry",
            description: "fixtureHandler is called",
            whyThisProvesTrigger: "the handler enters the fixture trigger state",
            excludedOutcomes: [targetBatch[index].expectedOutcome]
          },
          anchor: {
            sourceFile: "index.html",
            symbol: "fixtureHandler",
            exactSource: "function fixtureHandler() {}"
          },
          assertionParameters: null,
          sourceEvidence: []
        }))
      });
    } else {
      assert.fail(`unexpected model prompt: ${userPrompt.slice(0, 120)}`);
    }
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };

  try {
    const output = await generateTrace({
      profile: {
        baseUrl: "http://api.example.test/v1",
        apiKey: "test-key",
        model: "test-model",
        stream: false,
        jsonMode: true,
        maxSourceBytes: 10000,
        maxSourceFileBytes: 10000
      },
      sourceRoot,
      targetPlan: { name: "fixture suite", targets },
      establishDeterminism: async () => ({
        report: {
          status: "passed",
          runtime: {
            fixedEpochMs: Date.UTC(2024, 0, 1),
            injectedApis: ["Math.random"]
          },
          initialProbe: { deterministic: true }
        },
        runtime: {
          version: 1,
          strategy: "seeded-browser-runtime",
          probeSeed: "test-seed",
          fixedEpochMs: Date.UTC(2024, 0, 1),
          adapterInitScript: null
        }
      }),
      scanSource: () => assert.fail("source scanner must not run for supplied targets"),
      planTargets: async () => assert.fail("target planner must not run for supplied targets"),
      onCall: (call) => calls.push(call)
    });

    assert.equal(requests.length, 4);
    assert.equal(calls.length, 4);
    assert.deepEqual(
      calls
        .filter((call) => call.stage === "trace-batch")
        .map((call) => call.input.targets.length),
      [10, 2]
    );
    assert.deepEqual(
      calls
        .filter((call) => call.stage === "probe-plan-batch")
        .map((call) => call.input.traces.length),
      [10, 2]
    );
    assert.deepEqual(
      output.traceSuite.scenarios.map((scenario) => scenario.originalTarget),
      targetTexts
    );
    assert.deepEqual(
      output.traceSuite.traces.map((trace) => trace.coverage[0]),
      output.traceSuite.scenarios.map((scenario) => scenario.targetId)
    );
    assert.deepEqual(
      output.traceSuite.probePlans.map((plan) => plan.targetId),
      output.traceSuite.scenarios.map((scenario) => scenario.targetId)
    );
    assert.deepEqual(
      output.traceSuite.triggerSpecs.map((spec) => spec.purpose),
      output.traceSuite.traces.map((trace) => trace.purpose)
    );
    assert.equal(output.traceSuite.scenarioVersion, 1);
    assert.equal(output.traceSuite.probePlanVersion, 6);
    assert.equal(output.traceSuite.triggerSpecVersion, 2);
    assert.equal(output.targetPlanning.mode, "provided-target-plan");
    assert.equal(output.targetPlanning.finalTargetCount, targets.length);
    assert.equal(output.sourceBehaviorInventory, null);
    assert.ok(
      output.traceSuite.triggerSpecs.every(
        (spec) =>
          spec.anchor.exactSource === "function fixtureHandler() {}" &&
          spec.anchor.nodeType === "function" &&
          spec.anchor.observationPoint === "entry" &&
          spec.probeAssertion.type === "reached" &&
          spec.capture.mode === "function_entry"
      )
    );
    const traceRequests = requests.filter((request) =>
      request.messages.at(-1).content.includes("Generate exactly one independent replay trace")
    );
    const probeRequests = requests.filter((request) =>
      request.messages.at(-1).content.includes("classify every trace with exactly one version 6 probe disposition")
    );
    assert.equal(traceRequests.length, 2);
    assert.equal(probeRequests.length, 2);
    assert.deepEqual(
      calls.map((call) => call.stage),
      ["trace-batch", "trace-batch", "probe-plan-batch", "probe-plan-batch"]
    );
    for (const request of traceRequests) {
      assert.equal(request.messages.length, 2);
      assert.deepEqual(request.messages.map((message) => message.role), [
        "system",
        "user"
      ]);
      assert.match(request.messages[0].content, /Trace success means/);
      assert.match(request.messages[1].content, /SOURCE FILE: index\.html/);
      assert.match(request.messages[1].content, /STRUCTURED VALIDATION REQUIREMENTS:/);
      assert.match(request.messages[1].content, /DETERMINISTIC RUNTIME:/);
    }
    for (const request of probeRequests) {
      assert.equal(request.messages.length, 2);
      assert.deepEqual(request.messages.map((message) => message.role), [
        "system",
        "user"
      ]);
      assert.match(request.messages[0].content, /Trigger, Not Outcome/);
      assert.match(request.messages[0].content, /Seven Closed Single-Probe Templates/);
      assert.match(request.messages[0].content, /probeTemplate/);
      assert.match(request.messages[1].content, /STRUCTURED TRIGGER CONDITIONS:/);
      assert.match(request.messages[1].content, /GENERATED TRACE BATCH:/);
      assert.match(request.messages[1].content, /SOURCE FILE: index\.html/);
      assert.match(request.messages[1].content, /Never assert requirement\.expectedOutcome/);
      assert.match(request.messages[1].content, /anchor\.spanKind/);
    }
  } finally {
    globalThis.fetch = originalFetch;
    await rm(sourceRoot, { recursive: true, force: true });
  }
});

test("repairs an invalid probe template in the same batch conversation", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "trace-agent-probe-repair-"));
  const originalFetch = globalThis.fetch;
  const requests = [];
  const calls = [];
  let probeAttempt = 0;
  await writeFile(
    join(sourceRoot, "index.html"),
    "<script>function hop() {} function changeTile() { hop(); }</script><canvas></canvas>",
    "utf8"
  );

  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    requests.push(request);
    const userPrompt = request.messages.at(-1).content;
    let content;
    if (userPrompt.includes("Generate exactly one independent replay trace")) {
      content = {
        version: 2,
        traces: [
          {
            version: 1,
            name: "scheduled-hop",
            purpose: "wait until the scheduled hop call",
            coverage: ["target-001"],
            timing: { fps: 60, maxDurationMs: 2000, postTriggerObservationMs: 1200 },
            events: [
              { t: 0, type: "marker", label: "trigger state observation window" }
            ]
          }
        ]
      };
    } else if (
      userPrompt.includes("classify every trace with exactly one version 6 probe disposition") ||
      userPrompt.includes("previous version 6 probe-plan batch was rejected")
    ) {
      probeAttempt++;
      content = {
        version: 6,
        probePlans: [
          {
            targetId: "target-001",
            traceName: "scheduled-hop",
            purpose: "wait until the scheduled hop call",
            status: "single_probe",
            probeTemplate: probeAttempt === 1
              ? "statement_around_reached"
              : "statement_after_reached",
            triggerBoundary: {
              kind: "function_call",
              description: "the scheduled hop call completes",
              whyThisProvesTrigger: "the automatic behavior was initiated",
              excludedOutcomes: ["the cat visibly hops"]
            },
            anchor: {
              sourceFile: "index.html",
              symbol: "changeTile",
              exactSource: "hop();"
            },
            assertionParameters: null,
            sourceEvidence: []
          }
        ]
      };
    } else {
      assert.fail(`unexpected model prompt: ${userPrompt.slice(0, 120)}`);
    }
    return modelResponse(content);
  };

  try {
    const output = await generateTrace({
      profile: traceTestProfile(),
      sourceRoot,
      targetPlan: {
        name: "probe repair fixture",
        targets: ["the scheduled cat hop is initiated"]
      },
      establishDeterminism: fixtureDeterminism,
      scanSource: () => assert.fail("source scanner must not run for supplied targets"),
      planTargets: async () => assert.fail("target planner must not run for supplied targets"),
      onCall: (call) => calls.push(call)
    });

    assert.equal(requests.length, 3);
    assert.equal(probeAttempt, 2);
    assert.equal(calls.length, 3);
    assert.deepEqual(
      calls
        .filter((call) => call.stage === "probe-plan-batch")
        .map((call) => call.attemptIndex),
      [0, 1]
    );
    assert.match(
      calls[1].validationError,
      /unsupported probeTemplate "statement_around_reached"/
    );
    assert.equal(calls[2].validationError, null);
    const repairRequest = requests[2];
    assert.deepEqual(repairRequest.messages.map((message) => message.role), [
      "system",
      "user",
      "assistant",
      "user"
    ]);
    assert.match(
      repairRequest.messages.at(-1).content,
      /unsupported probeTemplate "statement_around_reached"/
    );
    assert.match(repairRequest.messages.at(-1).content, /complete corrected version 6/);
    assert.equal(output.traceSuite.traces.length, 1);
    assert.equal(output.traceSuite.probePlans.length, 1);
    assert.deepEqual(output.traceSuite.probePlans[0], {
      targetId: "target-001",
      traceName: "scheduled-hop",
      purpose: "wait until the scheduled hop call",
      status: "single_probe",
      probeTemplate: "statement_after_reached",
      triggerBoundary: {
        kind: "function_call",
        description: "the scheduled hop call completes",
        whyThisProvesTrigger: "the automatic behavior was initiated",
        excludedOutcomes: ["the cat visibly hops"]
      },
      anchor: {
        sourceFile: "index.html",
        symbol: "changeTile",
        exactSource: "hop();",
        spanKind: "statement"
      },
      sourceEvidence: [],
      capture: {
        mode: "after_statement"
      },
      assertion: {
        type: "reached",
        minimumCount: 1
      }
    });
    assert.match(output.warnings[0], /accepted after 2 attempts/);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(sourceRoot, { recursive: true, force: true });
  }
});

test("optionally continues the batch conversation with LLM source instrumentation", async () => {
  const temp = await mkdtemp(join(tmpdir(), "trace-agent-llm-instrument-"));
  const sourceRoot = join(temp, "source");
  const outputRoot = join(temp, "instrumented");
  const originalFetch = globalThis.fetch;
  const requests = [];
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  await writeFile(
    join(sourceRoot, "index.html"),
    "<script>function fixtureHandler() {}</script><canvas></canvas>",
    "utf8"
  );

  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    requests.push(request);
    const userPrompt = request.messages.at(-1).content;
    if (userPrompt.includes("Generate exactly one independent replay trace")) {
      return modelResponse({
        version: 2,
        traces: [{
          version: 1,
          name: "fixture-trace",
          purpose: "enter fixtureHandler",
          coverage: ["target-001"],
          timing: { fps: 60, maxDurationMs: 2000, postTriggerObservationMs: 1200 },
          events: [
            { t: 0, type: "marker", label: "trigger state observation window" }
          ]
        }]
      });
    }
    if (userPrompt.includes("classify every trace with exactly one version 6 probe disposition")) {
      return modelResponse({
        version: 6,
        probePlans: [{
          targetId: "target-001",
          traceName: "fixture-trace",
          purpose: "enter fixtureHandler",
          status: "single_probe",
          probeTemplate: "function_reached",
          triggerBoundary: {
            kind: "lifecycle_entry",
            description: "fixtureHandler is entered",
            whyThisProvesTrigger: "function entry is the trigger state",
            excludedOutcomes: ["the fixture is visible"]
          },
          anchor: {
            sourceFile: "index.html",
            symbol: "fixtureHandler",
            exactSource: "function fixtureHandler() {}"
          },
          assertionParameters: null,
          sourceEvidence: []
        }]
      });
    }
    if (userPrompt.includes("Instrument every supplied single-probe request")) {
      const instrumentationRequests = parseInstrumentationRequests(userPrompt);
      const probe = instrumentationRequests[0];
      return modelResponse({
        version: 1,
        edits: [{
          sourceFile: "index.html",
          siteKeys: [probe.siteKey],
          probeIds: [probe.probeId],
          currentExactSource: "function fixtureHandler() {}",
          replacement: [
            "function fixtureHandler() {",
            `  /* TRACE_PROBE_BEGIN ${probe.probeId} */`,
            `  Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("reached", ${JSON.stringify(probe.probeId)});`,
            `  /* TRACE_PROBE_END ${probe.probeId} */`,
            "}"
          ].join("\n"),
          reason: "function_reached"
        }]
      });
    }
    assert.fail(`unexpected model prompt: ${userPrompt.slice(0, 120)}`);
  };

  try {
    const calls = [];
    const output = await generateTrace({
      profile: traceTestProfile(),
      sourceRoot,
      targetPlan: {
        name: "LLM instrumentation fixture",
        targets: ["enter fixture state"]
      },
      instrumentationOutputRoot: outputRoot,
      instrumentationValidateBuild: async () => {},
      establishDeterminism: fixtureDeterminism,
      scanSource: () => assert.fail("source scanner must not run for supplied targets"),
      planTargets: async () => assert.fail("target planner must not run for supplied targets"),
      onCall: (call) => calls.push(call)
    });

    assert.equal(requests.length, 3);
    assert.deepEqual(calls.map((call) => call.stage), [
      "trace-batch",
      "probe-plan-batch",
      "probe-instrumentation-batch"
    ]);
    assert.deepEqual(requests[2].messages.map((message) => message.role), [
      "system",
      "user",
      "assistant",
      "user"
    ]);
    assert.match(requests[2].messages[0].content, /# Probe Instrumentation/);
    assert.match(requests[2].messages[2].content, /"probePlans"/);
    assert.deepEqual(output.instrumentation.summary, {
      total: 1,
      instrumented: 1
    });
    assert.equal(output.instrumentation.entries[0].traceName, "fixture-trace");
    assert.equal(output.instrumentation.entries[0].probeId, "001:fixture-trace");
    assert.match(
      await readFile(join(outputRoot, "index.html"), "utf8"),
      /TRACE_PROBE_BEGIN 001:fixture-trace/
    );
  } finally {
    globalThis.fetch = originalFetch;
    await rm(temp, { recursive: true, force: true });
  }
});

test("continues with composite verification after invalid single-probe retries are exhausted", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "trace-agent-probe-failure-"));
  const originalFetch = globalThis.fetch;
  let probeAttempts = 0;
  await writeFile(
    join(sourceRoot, "index.html"),
    "<script>function fixtureHandler() {}</script><canvas></canvas>",
    "utf8"
  );

  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    const userPrompt = request.messages.at(-1).content;
    if (userPrompt.includes("Generate exactly one independent replay trace")) {
      return modelResponse({
        version: 2,
        traces: [
          {
            version: 1,
            name: "fixture-trace",
            purpose: "enter fixture state",
            coverage: ["target-001"],
            timing: { fps: 60, maxDurationMs: 2000, postTriggerObservationMs: 1200 },
            events: [
              { t: 0, type: "marker", label: "trigger state observation window" }
            ]
          }
        ]
      });
    }
    probeAttempts++;
    return modelResponse({
      version: 6,
      probePlans: [
        {
          targetId: "target-001",
          traceName: "fixture-trace",
          purpose: "enter fixture state",
          status: "single_probe",
          probeTemplate: "statement_around_reached",
          triggerBoundary: {
            kind: "function_call",
            description: "fixture handler is entered",
            whyThisProvesTrigger: "the fixture is active",
            excludedOutcomes: ["fixture is visible"]
          },
          anchor: {
            sourceFile: "index.html",
            symbol: "fixtureHandler",
            exactSource: "function fixtureHandler() {}"
          },
          assertionParameters: null,
          sourceEvidence: []
        }
      ]
    });
  };

  try {
    const output = await generateTrace({
      profile: traceTestProfile(),
      sourceRoot,
      targetPlan: {
        name: "probe failure fixture",
        targets: ["enter fixture state"]
      },
      establishDeterminism: fixtureDeterminism,
      scanSource: () => assert.fail("source scanner must not run for supplied targets"),
      planTargets: async () => assert.fail("target planner must not run for supplied targets")
    });
    assert.equal(probeAttempts, 3);
    assert.equal(output.probePlans[0].status, "composite_required");
    assert.equal(output.probePlans[0].probePlanFallback.from, "single_probe");
    assert.match(output.warnings[0], /downgraded invalid single_probe/);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(sourceRoot, { recursive: true, force: true });
  }
});

test("regenerates a trace batch once when the first timeline exceeds sixty seconds", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "trace-agent-overflow-repair-"));
  const originalFetch = globalThis.fetch;
  const traceAttempts = [];
  await writeFile(
    join(sourceRoot, "index.html"),
    "<script>function fixtureHandler() {}</script><canvas></canvas>",
    "utf8"
  );
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    const userPrompt = request.messages.at(-1).content;
    if (userPrompt.includes("Generate exactly one independent replay trace") ||
        userPrompt.includes("previous Trace batch was rejected")) {
      traceAttempts.push(userPrompt);
      const repaired = traceAttempts.length === 2;
      return modelResponse({
        version: 2,
        traces: [fixtureTrace({
          markerTimeMs: repaired ? 1000 : 60900,
          observationMs: repaired ? 1200 : 1500
        })]
      });
    }
    if (userPrompt.includes("classify every trace with exactly one version 6 probe disposition")) {
      return modelResponse({ version: 6, probePlans: [fixtureProbePlan()] });
    }
    assert.fail(`unexpected model prompt: ${userPrompt.slice(0, 120)}`);
  };
  try {
    const calls = [];
    const output = await generateTrace({
      profile: traceTestProfile(),
      sourceRoot,
      targetPlan: { name: "overflow repair", targets: [fixtureTarget()] },
      establishDeterminism: fixtureDeterminism,
      scanSource: () => assert.fail("source scanner must not run for supplied targets"),
      planTargets: async () => assert.fail("target planner must not run for supplied targets"),
      onCall: (call) => calls.push(call)
    });
    assert.equal(traceAttempts.length, 2);
    assert.deepEqual(
      calls.filter((call) => call.stage === "trace-batch").map((call) => call.attemptIndex),
      [0, 1]
    );
    assert.equal(output.traceSuite.traces.length, 1);
    assert.equal(output.traceSuite.traces[0].traceGeneration, undefined);
    assert.equal(output.traceSuite.probePlans[0].status, "single_probe");
  } finally {
    globalThis.fetch = originalFetch;
    await rm(sourceRoot, { recursive: true, force: true });
  }
});

test("keeps valid traces and identifies only overflowing items in a mixed batch", () => {
  const targets = [fixtureTarget("target-001"), fixtureTarget("target-002")];
  const result = normalizeTraceBatchDetailed([
    fixtureTrace({ targetId: "target-001", markerTimeMs: 1000, observationMs: 1200 }),
    fixtureTrace({ targetId: "target-002", markerTimeMs: 59900, observationMs: 1500 })
  ], targets);
  assert.ok(result.traces[0]);
  assert.equal(result.traces[1], null);
  assert.deepEqual(result.failures.map((failure) => failure.targetId), ["target-002"]);
  assert.match(result.error, /target-002: trigger observation ends at 61400ms/);
});

test("turns a second overflowing response into aligned replay-trace unmet entries", async () => {
  const temp = await mkdtemp(join(tmpdir(), "trace-agent-overflow-skip-"));
  const sourceRoot = join(temp, "source");
  const outputRoot = join(temp, "instrumented");
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  let recordedPlans = null;
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  await writeFile(
    join(sourceRoot, "index.html"),
    "<script>function fixtureHandler() {}</script><canvas></canvas>",
    "utf8"
  );
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    const userPrompt = request.messages.at(-1).content;
    if (userPrompt.includes("Generate exactly one independent replay trace") ||
        userPrompt.includes("previous Trace batch was rejected")) {
      attempts++;
      return modelResponse({
        version: 2,
        traces: [fixtureTrace({ markerTimeMs: 60900, observationMs: 1500 })]
      });
    }
    assert.fail("an all-skipped batch must not request probe planning");
  };
  try {
    const output = await generateTrace({
      profile: traceTestProfile(),
      sourceRoot,
      targetPlan: { name: "overflow skip", targets: [fixtureTarget()] },
      instrumentationOutputRoot: outputRoot,
      createInstrumentationSession: async () => ({
        async restoreBatch() {
          assert.fail("non-resume run must not restore instrumentation");
        },
        async instrumentBatch({ plans }) {
          recordedPlans = plans;
        },
        report() {
          return {
            summary: { total: 1, instrumented: 0, skipped: 1 },
            entries: [{
              targetId: "target-001",
              traceName: "trace-generation-skipped-target-001",
              probeId: null,
              status: "skip",
              verificationMode: "skip",
              requirementSatisfied: false,
              reason: recordedPlans[0].reason
            }],
            sites: [],
            batches: []
          };
        }
      }),
      establishDeterminism: fixtureDeterminism,
      scanSource: () => assert.fail("source scanner must not run for supplied targets"),
      planTargets: async () => assert.fail("target planner must not run for supplied targets")
    });
    assert.equal(attempts, 2);
    assert.equal(output.traceSuite.traces.length, 1);
    assert.equal(output.traceSuite.scenarios.length, 1);
    assert.equal(output.traceSuite.probePlans.length, 1);
    assert.equal(output.traceSuite.triggerSpecs.length, 1);
    assert.equal(output.instrumentation.entries.length, 1);
    assert.equal(output.traceSuite.traces[0].traceGeneration.classification, "replay_trace_issue");
    assert.equal(output.traceSuite.probePlans[0].status, "skip");
    assert.equal(output.instrumentation.entries[0].status, "skip");
    assert.match(output.traceSuite.probePlans[0].reason, /remained invalid after 2 attempts/);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(temp, { recursive: true, force: true });
  }
});

test("treats an invalid resumed trace batch as a cache miss", async () => {
  const temp = await mkdtemp(join(tmpdir(), "trace-agent-invalid-resume-"));
  const prefix = join(temp, "trace-suite.json");
  const target = fixtureTarget();
  await writeFile(
    `${prefix}.trace-batch-01.output.json`,
    JSON.stringify({
      version: 2,
      traces: [fixtureTrace({ markerTimeMs: 60900, observationMs: 1500 })]
    }),
    "utf8"
  );
  try {
    assert.equal(await loadSavedTraceBatch({
      prefix,
      batchIndex: 0,
      targetBatch: [target]
    }), null);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

function traceTestProfile() {
  return {
    baseUrl: "http://api.example.test/v1",
    apiKey: "test-key",
    model: "test-model",
    stream: false,
    jsonMode: true,
    maxSourceBytes: 10000,
    maxSourceFileBytes: 10000
  };
}

function fixtureTarget(targetId = "target-001") {
  return {
    targetId,
    condition: "fixtureHandler is entered",
    expectedOutcome: "the fixture is visible"
  };
}

function fixtureTrace({
  targetId = "target-001",
  markerTimeMs = 1000,
  observationMs = 1200
} = {}) {
  return {
    version: 1,
    name: "fixture-trace",
    purpose: "fixtureHandler is entered",
    coverage: [targetId],
    timing: {
      fps: 60,
      maxDurationMs: markerTimeMs + observationMs,
      postTriggerObservationMs: observationMs
    },
    events: [
      {
        t: markerTimeMs,
        type: "marker",
        label: "trigger state observation window"
      }
    ]
  };
}

function fixtureProbePlan() {
  return {
    targetId: "target-001",
    traceName: "fixture-trace",
    purpose: "fixtureHandler is entered",
    status: "single_probe",
    probeTemplate: "function_reached",
    triggerBoundary: {
      kind: "lifecycle_entry",
      description: "fixtureHandler is entered",
      whyThisProvesTrigger: "function entry proves the trigger state",
      excludedOutcomes: ["the fixture is visible"]
    },
    anchor: {
      sourceFile: "index.html",
      symbol: "fixtureHandler",
      exactSource: "function fixtureHandler() {}"
    },
    assertionParameters: null,
    sourceEvidence: []
  };
}

async function fixtureDeterminism() {
  return {
    report: {
      status: "passed",
      runtime: {
        fixedEpochMs: Date.UTC(2024, 0, 1),
        injectedApis: ["Math.random"]
      },
      initialProbe: { deterministic: true }
    },
    runtime: {
      version: 1,
      strategy: "seeded-browser-runtime",
      probeSeed: "test-seed",
      fixedEpochMs: Date.UTC(2024, 0, 1),
      adapterInitScript: null
    }
  };
}

function modelResponse(content) {
  return new Response(
    JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify(content)
          }
        }
      ]
    }),
    {
      status: 200,
      headers: { "content-type": "application/json" }
    }
  );
}

function parseInstrumentationRequests(prompt) {
  const header = "INSTRUMENTATION REQUESTS:\n";
  const start = prompt.indexOf(header) + header.length;
  const end = prompt.indexOf("\n\nEXISTING SITES:", start);
  return JSON.parse(prompt.slice(start, end)).requests;
}
