import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunk, generateTargets, generateTrace } from "../src/trace-agent.mjs";

test("splits validation targets into sequential batches of five", () => {
  const targets = Array.from({ length: 12 }, (_, index) => `target-${index + 1}`);
  assert.deepEqual(chunk(targets), [
    targets.slice(0, 5),
    targets.slice(5, 10),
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
    traceGoal: "enter fixtureHandler",
    mustNotValidateInTrace: [targetText],
    sourceEvidence: []
  };
  const trace = {
    version: 1,
    name: "fixture-trace",
    purpose: scenario.traceGoal,
    coverage: [scenario.targetId],
    events: []
  };
  const probePlan = {
    targetId: scenario.targetId,
    traceName: trace.name,
    purpose: trace.purpose,
    status: "source_grounded",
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
  const probeResponse = JSON.stringify({ version: 4, probePlans: [probePlan] });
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

test("generates traces from a supplied target plan in sequential batches of five", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "trace-agent-source-"));
  const originalFetch = globalThis.fetch;
  const targets = Array.from({ length: 12 }, (_, index) => `validate target ${index + 1}`);
  const requests = [];
  const calls = [];
  const generatedScenarioBatches = [];
  const generatedTraceBatches = [];
  let scenarioBatchIndex = 0;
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
    if (userPrompt.includes("Decompose every validation target")) {
      const targetBatches = chunk(targets);
      const batchStart = targetBatches
        .slice(0, scenarioBatchIndex)
        .reduce((sum, batch) => sum + batch.length, 0);
      const scenarios = targetBatches[scenarioBatchIndex++].map(
        (originalTarget, index) => {
          const targetId = `target-${String(batchStart + index + 1).padStart(3, "0")}`;
          return {
            targetId,
            originalTarget,
            activation: "load the fixture",
            triggerState: {
              description: `fixture state for ${targetId}`,
              whyThisIsTheTrigger: "the fixture handler can now run"
            },
            expectedOutcome: {
              description: originalTarget,
              judge: "vlm"
            },
            traceGoal: `enter fixture state for ${targetId}`,
            mustNotValidateInTrace: [originalTarget],
            sourceEvidence: []
          };
        }
      );
      generatedScenarioBatches.push(scenarios);
      content = JSON.stringify({ version: 1, scenarios });
    } else if (userPrompt.includes("generate exactly one independent replay trace")) {
      const scenarios = generatedScenarioBatches[traceBatchIndex];
      const batchNumber = traceBatchIndex + 1;
      const traces = scenarios.map((scenario, index) => ({
        version: 1,
        name: `batch-${batchNumber}-trace-${index + 1}`,
        purpose: scenario.traceGoal,
        coverage: [scenario.targetId],
        events: []
      }));
      traceBatchIndex++;
      generatedTraceBatches.push(traces);
      content = JSON.stringify({
        version: 2,
        traces
      });
    } else if (userPrompt.includes("generate one version 4 source-grounded probe plan")) {
      const scenarios = generatedScenarioBatches[probeBatchIndex];
      const traces = generatedTraceBatches[probeBatchIndex++];
      content = JSON.stringify({
        version: 4,
        probePlans: traces.map((trace, index) => ({
          targetId: scenarios[index].targetId,
          traceName: trace.name,
          purpose: trace.purpose,
          status: "source_grounded",
          probeTemplate: "function_reached",
          triggerBoundary: {
            kind: "lifecycle_entry",
            description: "fixtureHandler is called",
            whyThisProvesTrigger: "the handler enters the fixture trigger state",
            excludedOutcomes: [scenarios[index].expectedOutcome.description]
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

    assert.equal(requests.length, 9);
    assert.equal(calls.length, 9);
    assert.deepEqual(
      calls
        .filter((call) => call.stage === "scenario-batch")
        .map((call) => call.input.targets.length),
      [5, 5, 2]
    );
    assert.deepEqual(
      calls
        .filter((call) => call.stage === "trace-batch")
        .map((call) => call.input.scenarios.length),
      [5, 5, 2]
    );
    assert.deepEqual(
      calls
        .filter((call) => call.stage === "probe-plan-batch")
        .map((call) => call.input.traces.length),
      [5, 5, 2]
    );
    assert.deepEqual(
      output.traceSuite.scenarios.map((scenario) => scenario.originalTarget),
      targets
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
    assert.equal(output.traceSuite.probePlanVersion, 4);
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
    const scenarioRequests = requests.filter((request) =>
      request.messages.at(-1).content.includes("Decompose every validation target")
    );
    const traceRequests = requests.filter((request) =>
      request.messages.at(-1).content.includes("generate exactly one independent replay trace")
    );
    const probeRequests = requests.filter((request) =>
      request.messages.at(-1).content.includes("generate one version 4 source-grounded probe plan")
    );
    assert.equal(scenarioRequests.length, 3);
    assert.equal(traceRequests.length, 3);
    assert.equal(probeRequests.length, 3);
    for (const request of scenarioRequests) {
      assert.equal(request.messages.length, 2);
      assert.deepEqual(request.messages.map((message) => message.role), [
        "system",
        "user"
      ]);
      assert.match(request.messages[0].content, /expected downstream outcome/);
      assert.match(request.messages[1].content, /SOURCE FILE: index\.html/);
    }
    for (const request of traceRequests) {
      assert.equal(request.messages.length, 4);
      assert.deepEqual(request.messages.map((message) => message.role), [
        "system",
        "user",
        "assistant",
        "user"
      ]);
      assert.match(request.messages[0].content, /Trace success means/);
      assert.match(request.messages[1].content, /SOURCE FILE: index\.html/);
      assert.match(request.messages[2].content, /"scenarios"/);
      assert.match(request.messages[3].content, /Do not require, test, or encode/);
    }
    for (const request of probeRequests) {
      assert.equal(request.messages.length, 6);
      assert.deepEqual(request.messages.map((message) => message.role), [
        "system",
        "user",
        "assistant",
        "user",
        "assistant",
        "user"
      ]);
      assert.match(request.messages[0].content, /Separate Trigger From Outcome/);
      assert.match(request.messages[0].content, /Choose One Closed Template/);
      assert.match(request.messages[0].content, /probeTemplate/);
      assert.match(request.messages[1].content, /SOURCE FILE: index\.html/);
      assert.match(request.messages[2].content, /"scenarios"/);
      assert.match(request.messages[4].content, /"traces"/);
      assert.match(request.messages[5].content, /Never assert scenario\.expectedOutcome/);
      assert.match(request.messages[5].content, /Do not return anchor\.spanKind/);
    }
    for (const request of requests) {
      assert.match(request.messages[1].content, /DETERMINISTIC RUNTIME:/);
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
    if (userPrompt.includes("Decompose every validation target")) {
      content = {
        version: 1,
        scenarios: [
          {
            targetId: "target-001",
            originalTarget: "the scheduled cat hop is initiated",
            activation: "wait for the timer",
            triggerState: {
              description: "the scheduled hop call has completed",
              whyThisIsTheTrigger: "the automatic behavior was initiated"
            },
            expectedOutcome: {
              description: "the cat visibly hops",
              judge: "vlm"
            },
            traceGoal: "wait until the scheduled hop call",
            mustNotValidateInTrace: ["the cat visibly hops"],
            sourceEvidence: []
          }
        ]
      };
    } else if (userPrompt.includes("generate exactly one independent replay trace")) {
      content = {
        version: 2,
        traces: [
          {
            version: 1,
            name: "scheduled-hop",
            purpose: "wait until the scheduled hop call",
            coverage: ["target-001"],
            events: []
          }
        ]
      };
    } else if (
      userPrompt.includes("generate one version 4 source-grounded probe plan") ||
      userPrompt.includes("previous version 4 probe-plan batch was rejected")
    ) {
      probeAttempt++;
      content = {
        version: 4,
        probePlans: [
          {
            targetId: "target-001",
            traceName: "scheduled-hop",
            purpose: "wait until the scheduled hop call",
            status: "source_grounded",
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

    assert.equal(requests.length, 4);
    assert.equal(probeAttempt, 2);
    assert.equal(calls.length, 4);
    assert.deepEqual(
      calls
        .filter((call) => call.stage === "probe-plan-batch")
        .map((call) => call.attemptIndex),
      [0, 1]
    );
    assert.match(
      calls[2].validationError,
      /unsupported probeTemplate "statement_around_reached"/
    );
    assert.equal(calls[3].validationError, null);
    const repairRequest = requests[3];
    assert.deepEqual(repairRequest.messages.map((message) => message.role), [
      "system",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
      "user"
    ]);
    assert.match(
      repairRequest.messages.at(-1).content,
      /unsupported probeTemplate "statement_around_reached"/
    );
    assert.match(repairRequest.messages.at(-1).content, /complete corrected version 4/);
    assert.equal(output.traceSuite.traces.length, 1);
    assert.equal(output.traceSuite.probePlans.length, 1);
    assert.deepEqual(output.traceSuite.probePlans[0], {
      targetId: "target-001",
      traceName: "scheduled-hop",
      purpose: "wait until the scheduled hop call",
      status: "source_grounded",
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
    if (userPrompt.includes("Decompose every validation target")) {
      return modelResponse({
        version: 1,
        scenarios: [{
          targetId: "target-001",
          originalTarget: "enter fixture state",
          activation: "load",
          triggerState: {
            description: "fixtureHandler is entered",
            whyThisIsTheTrigger: "the fixture state starts at function entry"
          },
          expectedOutcome: {
            description: "the fixture is visible",
            judge: "vlm"
          },
          traceGoal: "enter fixtureHandler",
          mustNotValidateInTrace: ["the fixture is visible"],
          sourceEvidence: []
        }]
      });
    }
    if (userPrompt.includes("generate exactly one independent replay trace")) {
      return modelResponse({
        version: 2,
        traces: [{
          version: 1,
          name: "fixture-trace",
          purpose: "enter fixtureHandler",
          coverage: ["target-001"],
          events: []
        }]
      });
    }
    if (userPrompt.includes("generate one version 4 source-grounded probe plan")) {
      return modelResponse({
        version: 4,
        probePlans: [{
          targetId: "target-001",
          traceName: "fixture-trace",
          purpose: "enter fixtureHandler",
          status: "source_grounded",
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
    if (userPrompt.includes("Instrument every source-grounded logical probe request")) {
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

    assert.equal(requests.length, 4);
    assert.deepEqual(calls.map((call) => call.stage), [
      "scenario-batch",
      "trace-batch",
      "probe-plan-batch",
      "probe-instrumentation-batch"
    ]);
    assert.deepEqual(requests[3].messages.map((message) => message.role), [
      "system",
      "user",
      "assistant",
      "user",
      "assistant",
      "user",
      "assistant",
      "user"
    ]);
    assert.match(requests[3].messages[0].content, /# Probe Instrumentation/);
    assert.match(requests[3].messages[6].content, /"probePlans"/);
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

test("fails the command instead of dropping a batch after probe retries are exhausted", async () => {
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
    if (userPrompt.includes("Decompose every validation target")) {
      return modelResponse({
        version: 1,
        scenarios: [
          {
            targetId: "target-001",
            originalTarget: "enter fixture state",
            activation: "load",
            triggerState: {
              description: "fixture handler is entered",
              whyThisIsTheTrigger: "the fixture is active"
            },
            expectedOutcome: {
              description: "fixture is visible",
              judge: "vlm"
            },
            traceGoal: "enter fixture state",
            mustNotValidateInTrace: ["fixture is visible"],
            sourceEvidence: []
          }
        ]
      });
    }
    if (userPrompt.includes("generate exactly one independent replay trace")) {
      return modelResponse({
        version: 2,
        traces: [
          {
            version: 1,
            name: "fixture-trace",
            purpose: "enter fixture state",
            coverage: ["target-001"],
            events: []
          }
        ]
      });
    }
    probeAttempts++;
    return modelResponse({
      version: 4,
      probePlans: [
        {
          targetId: "target-001",
          traceName: "fixture-trace",
          purpose: "enter fixture state",
          status: "source_grounded",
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
    await assert.rejects(
      generateTrace({
        profile: traceTestProfile(),
        sourceRoot,
        targetPlan: {
          name: "probe failure fixture",
          targets: ["enter fixture state"]
        },
        establishDeterminism: fixtureDeterminism,
        scanSource: () => assert.fail("source scanner must not run for supplied targets"),
        planTargets: async () => assert.fail("target planner must not run for supplied targets")
      }),
      /Probe Plan Agent batch 1 failed after 3 attempts: probe plan 1 has unsupported probeTemplate/
    );
    assert.equal(probeAttempts, 3);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(sourceRoot, { recursive: true, force: true });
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
