import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repairFailedTraces } from "../src/trace-repair.mjs";

test("repairs a failed trace cumulatively with self-contained review requests", async () => {
  const root = await mkdtemp(join(tmpdir(), "trace-repair-"));
  try {
    const sourceRoot = join(root, "source");
    const outputDir = join(root, "repair");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(
      join(sourceRoot, "index.html"),
      "<button id=\"target\">Try</button>\n"
    );

    const originalTrace = fixtureTrace();
    const suite = {
      version: 3,
      name: "fixture",
      determinism: {
        probeSeed: "suite-seed",
        fixedEpochMs: 1704067200000
      },
      traces: [originalTrace],
      triggerSpecs: [{
        traceName: originalTrace.name,
        probeAssertion: { type: "reached", minimumCount: 1 }
      }]
    };
    const verification = {
      results: [{
        traceName: originalTrace.name,
        status: "failed",
        reason: "probe was not reached"
      }]
    };
    const instrumentation = {
      version: 1,
      instrumentedRoot: join(root, "instrumented"),
      entries: [{
        traceName: originalTrace.name,
        status: "instrumented",
        probeId: "probe-1"
      }]
    };
    const completionInputs = [];
    const expandedMilestones = Array.from(
      { length: 9 },
      (_, index) => milestone(`expanded_${index + 1}`, 400 * (index + 1))
    );
    const responses = [
      planResponse(originalTrace.name),
      repairResponse(
        originalTrace,
        "The first repair corrects the missed target and adds the next action",
        [
          { t: 1000, type: "pointer.click", x: 50, y: 50 },
          { t: 2000, type: "pointer.click", x: 60, y: 60 }
        ]
      ),
      repairResponse(
        originalTrace,
        "The second repair preserves both working actions and adds one more",
        [
          { t: 1000, type: "pointer.click", x: 50, y: 50 },
          { t: 2000, type: "pointer.click", x: 60, y: 60 },
          { t: 3000, type: "pointer.click", x: 70, y: 70 }
        ],
        expandedMilestones
      ),
      completeResponse(originalTrace.name, expandedMilestones)
    ];
    const createCompletion = async (_profile, messages) => {
      completionInputs.push(structuredClone(messages));
      const value = responses.shift();
      return {
        text: JSON.stringify(value),
        payload: { choices: [{ message: { content: JSON.stringify(value) } }] }
      };
    };
    const executed = [];
    const executeRound = async ({ trace, roundNumber, outputDir: roundDir }) => {
      executed.push(structuredClone(trace));
      const imagePath = join(roundDir, "checkpoint.png");
      await mkdir(roundDir, { recursive: true });
      await writeFile(
        imagePath,
        Buffer.from([0x89, 0x50, 0x4e, 0x47, roundNumber])
      );
      return {
        tracePath: null,
        videoPath: join(roundDir, "audit-only.webm"),
        imagePaths: [imagePath],
        finalProbe: {
          status: roundNumber < 3 ? "failed" : "passed",
          reason: roundNumber < 3
            ? "probe was not reached"
            : "probe assertion passed",
          passedProbeIds: ["unrelated-probe-not-for-review"],
          probeResults: [{ probeId: "unrelated-probe-not-for-review" }],
          probeRecords: {
            "unrelated-probe-not-for-review": { observations: [1, 2, 3] }
          }
        }
      };
    };

    const result = await repairFailedTraces({
      profile: {},
      sourceRoot,
      suite,
      verification,
      instrumentation,
      outputDir,
      maxRounds: 30,
      createCompletion,
      executeRound
    });

    assert.deepEqual(
      completionInputs.map((messages) => messages.length),
      [2, 2, 2, 2]
    );
    assert.match(
      completionInputs[0][1].content,
      /HARD REPAIR REPLAY CEILING: 18/
    );
    assert.match(
      completionInputs[1][1].content[0].text,
      /REPAIR ROUND: 1 OF 5/
    );
    assert.match(
      completionInputs[1][1].content[0].text,
      /REPAIRED TRACE EXECUTIONS AVAILABLE AFTER THIS REVIEW: 4/
    );
    for (const messages of completionInputs.slice(1)) {
      assert.equal(messages[0].role, "system");
      assert.equal(messages[1].role, "user");
    }
    for (const messages of completionInputs) {
      const contentParts = messages.flatMap((message) =>
        Array.isArray(message.content) ? message.content : []
      );
      assert.equal(contentParts.some((part) => part.type === "video_url"), false);
    }
    const reviewImages = completionInputs.slice(1).map(
      (messages) => messages[1].content[1].image_url.url
    );
    assert.equal(new Set(reviewImages).size, 3);
    for (const imageUrl of reviewImages) {
      assert.match(imageUrl, /^data:image\/png;base64,/);
    }
    for (const messages of completionInputs.slice(1)) {
      assert.doesNotMatch(messages[1].content[0].text, /FAILED TRACE:/);
      assert.doesNotMatch(messages[1].content[0].text, /<button id=/);
      assert.doesNotMatch(
        messages[1].content[0].text,
        /unrelated-probe-not-for-review/
      );
    }
    assert.match(
      completionInputs[2][1].content[0].text,
      /The first repair corrects the missed target/
    );
    assert.match(
      completionInputs[3][1].content[0].text,
      /The second repair preserves both working actions/
    );
    assert.doesNotMatch(
      completionInputs[3][1].content[0].text,
      /The first repair corrects the missed target/
    );
    assert.equal(executed.length, 3);
    assert.equal(executed[0].events[0].x, 10);
    assert.equal(executed[1].events[0].x, 50);
    assert.equal(executed[1].events.length, 2);
    assert.equal(executed[2].events[0].x, 50);
    assert.equal(executed[2].events.length, 3);
    assert.equal(
      completionInputs[3][1].content[0].text.includes("\"expanded_9\""),
      true
    );
    assert.equal(result.report.results[0].status, "completed");
    assert.equal(result.report.maxRounds, 18);
    assert.equal(result.report.results[0].plannedMaxRounds, 5);
    assert.equal(result.traceSuite.traces[0].name, originalTrace.name);
    assert.equal(result.traceSuite.traces[0].purpose, originalTrace.purpose);
    assert.equal(result.traceSuite.traces[0].target.randomSeed, "fixed-seed");
    assert.equal(result.traceSuite.traces[0].events[0].x, 50);
    assert.equal(result.traceSuite.traces[0].events.length, 3);

    const savedConversation = JSON.parse(
      await readFile(
        join(outputDir, "01-click-target", "conversation.json"),
        "utf8"
      )
    );
    assert.equal(savedConversation.length, 9);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("retries invalid model output without replay and switches random seed deterministically", async () => {
  const root = await mkdtemp(join(tmpdir(), "trace-repair-seed-"));
  try {
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "<button>Skill</button>\n");
    const originalTrace = fixtureTrace();
    const suite = {
      version: 3,
      name: "fixture",
      traces: [originalTrace],
      triggerSpecs: [{
        traceName: originalTrace.name,
        probeAssertion: { type: "reached", minimumCount: 1 }
      }]
    };
    const verification = {
      results: [{
        traceName: originalTrace.name,
        status: "failed",
        reason: "desired random skill was not offered"
      }]
    };
    const instrumentation = {
      instrumentedRoot: join(root, "instrumented"),
      entries: [{
        traceName: originalTrace.name,
        status: "instrumented",
        probeId: "probe-1"
      }]
    };
    const randomPlan = {
      ...planResponse(originalTrace.name),
      failureClass: "random_dependency",
      executionBudget: {
        min: 2,
        recommended: 2,
        maximum: 2,
        maxPerSeed: 1
      },
      seedPolicy: {
        mode: "switch_if_exhausted",
        maxAttempts: 1,
        reason: "the required skill is a random offer"
      }
    };
    const invalidRepair = repairResponse(
      originalTrace,
      "The current deterministic offer sequence is exhausted",
      [{ t: 1200, type: "resize", width: 640, height: 480 }]
    );
    invalidRepair.seedDecision = {
      action: "switch",
      reason: "the named skill did not occur in the observed offer horizon"
    };
    const validRepair = structuredClone(invalidRepair);
    validRepair.repairedTrace.events = [
      { t: 1200, type: "pointer.click", x: 100, y: 100 }
    ];
    const invalidMilestonesRepair = structuredClone(validRepair);
    invalidMilestonesRepair.nextMilestones = [];
    const responses = [
      randomPlan,
      invalidRepair,
      invalidMilestonesRepair,
      validRepair,
      completeResponse(originalTrace.name)
    ];
    const completionLabels = [];
    const createCompletion = async (_profile, _messages, label) => {
      completionLabels.push(label);
      const value = responses.shift();
      return {
        text: JSON.stringify(value),
        payload: { choices: [{ message: { content: JSON.stringify(value) } }] }
      };
    };
    const executedSeeds = [];
    const executeRound = async ({ trace, roundNumber, outputDir }) => {
      executedSeeds.push(trace.target.randomSeed);
      await mkdir(outputDir, { recursive: true });
      const imagePath = join(outputDir, "checkpoint.png");
      await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, roundNumber]));
      return {
        imagePaths: [imagePath],
        finalProbe: roundNumber === 2
          ? { status: "passed", reason: "probe assertion passed" }
          : { status: "failed", reason: "probe was not reached" }
      };
    };

    const result = await repairFailedTraces({
      profile: {},
      sourceRoot,
      suite,
      verification,
      instrumentation,
      outputDir: join(root, "repair"),
      maxRounds: 8,
      createCompletion,
      executeRound
    });

    assert.equal(executedSeeds.length, 2);
    assert.deepEqual(executedSeeds, [
      "fixed-seed",
      "fixed-seed:repair-seed-2"
    ]);
    assert.equal(completionLabels.length, 5);
    assert.match(completionLabels[2], /format retry 2/);
    assert.match(completionLabels[3], /format retry 3/);
    assert.equal(result.report.results[0].status, "completed");
    assert.equal(result.report.results[0].seedAttemptsUsed, 2);
    assert.equal(
      result.traceSuite.traces[0].target.randomSeed,
      "fixed-seed:repair-seed-2"
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("starts repair from an explicitly selected verified donor prefix", async () => {
  const root = await mkdtemp(join(tmpdir(), "trace-repair-donor-"));
  try {
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "<button>Continue</button>\n");
    const originalTrace = fixtureTrace();
    const donorTrace = {
      ...fixtureTrace(),
      name: "verified-donor",
      purpose: "Reach a shared prerequisite",
      target: { path: "/index.html", randomSeed: "donor-seed" },
      events: [
        { t: 200, type: "pointer.click", x: 99, y: 88 },
        { t: 700, type: "pointer.click", x: 77, y: 66 }
      ]
    };
    const suite = {
      version: 3,
      name: "fixture",
      traces: [originalTrace],
      triggerSpecs: [{
        traceName: originalTrace.name,
        probeAssertion: { type: "reached", minimumCount: 1 }
      }]
    };
    const verification = {
      results: [{
        traceName: originalTrace.name,
        status: "failed",
        reason: "shared prerequisite was not reached"
      }]
    };
    const instrumentation = {
      instrumentedRoot: join(root, "instrumented"),
      entries: [{
        traceName: originalTrace.name,
        status: "instrumented",
        probeId: "probe-1"
      }]
    };
    const donorPlan = {
      ...planResponse(originalTrace.name),
      reuseDecision: {
        mode: "donor_prefix",
        donorVariantId: "variant-donor",
        stateNodeId: "probe:probe-shared",
        cutoff: { eventIndex: 0 },
        reason: "the first donor action reaches the verified shared prerequisite"
      },
      executionBudget: {
        min: 1,
        recommended: 1,
        maximum: 1,
        maxPerSeed: 1
      }
    };
    const responses = [
      donorPlan,
      completeResponse(originalTrace.name)
    ];
    let executedTrace;
    const result = await repairFailedTraces({
      profile: {},
      sourceRoot,
      suite,
      verification,
      instrumentation,
      outputDir: join(root, "repair"),
      maxRounds: 3,
      donorVariants: [{
        variantId: "variant-donor",
        originalTraceNumber: 2,
        traceName: donorTrace.name,
        passedProbeIds: ["probe-shared"],
        ownProbePassed: true,
        stateSummary: "shared prerequisite visibly reached",
        matchedStateNodes: [{
          stateNodeId: "probe:probe-shared",
          probeId: "probe-shared",
          kind: "progress_state",
          title: "shared prerequisite"
        }],
        candidateCutoffs: [{
          eventIndex: 0,
          t: 200,
          reason: "stable_gap_before_next_action"
        }],
        trace: donorTrace
      }],
      createCompletion: async () => {
        const value = responses.shift();
        return {
          text: JSON.stringify(value),
          payload: { choices: [{ message: { content: JSON.stringify(value) } }] }
        };
      },
      executeRound: async ({ trace }) => {
        executedTrace = structuredClone(trace);
        return {
          tracePath: null,
          videoPath: null,
          imagePaths: [],
          finalProbe: { status: "passed", reason: "probe assertion passed" }
        };
      }
    });

    assert.equal(executedTrace.name, originalTrace.name);
    assert.equal(executedTrace.purpose, originalTrace.purpose);
    assert.equal(executedTrace.target.randomSeed, "donor-seed");
    assert.equal(executedTrace.events.length, 1);
    assert.equal(executedTrace.events[0].x, 99);
    assert.equal(result.report.results[0].status, "completed");
    assert.equal(result.report.results[0].reuseDecision.mode, "donor_prefix");
    assert.equal(result.report.results[0].donorVariantId, "variant-donor");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("uses prior executed images to bootstrap the first repair replay", async () => {
  const root = await mkdtemp(join(tmpdir(), "trace-repair-bootstrap-"));
  try {
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "<button>Continue</button>\n");
    const evidencePath = join(root, "prior-final.png");
    await writeFile(evidencePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const originalTrace = fixtureTrace();
    const plan = {
      ...planResponse(originalTrace.name),
      bootstrap: {
        mode: "append",
        basis: "the prior final frame proves the Continue button center",
        truncateAfterEventIndex: 0,
        events: [
          { t: 1500, type: "pointer.click", button: "left", x: 90, y: 80 }
        ]
      },
      executionBudget: {
        min: 1,
        recommended: 1,
        maximum: 1,
        maxPerSeed: 1
      }
    };
    const responses = [plan, completeResponse(originalTrace.name)];
    const completionInputs = [];
    let executedTrace;
    const result = await repairFailedTraces({
      profile: {},
      sourceRoot,
      suite: {
        version: 3,
        name: "fixture",
        traces: [originalTrace],
        triggerSpecs: [{
          traceName: originalTrace.name,
          probeAssertion: { type: "reached", minimumCount: 1 }
        }]
      },
      verification: {
        results: [{
          traceName: originalTrace.name,
          status: "failed",
          reason: "probe was not reached"
        }]
      },
      instrumentation: {
        instrumentedRoot: join(root, "instrumented"),
        entries: [{
          traceName: originalTrace.name,
          status: "instrumented",
          probeId: "probe-1"
        }]
      },
      outputDir: join(root, "repair"),
      maxRounds: 3,
      initialStateEvidence: {
        source: "executed_repair_round",
        roundNumber: 3,
        stateSummary: "Continue is visible",
        imagePaths: [evidencePath]
      },
      createCompletion: async (_profile, messages) => {
        completionInputs.push(structuredClone(messages));
        const value = responses.shift();
        return {
          text: JSON.stringify(value),
          payload: { choices: [{ message: { content: JSON.stringify(value) } }] }
        };
      },
      executeRound: async ({ trace }) => {
        executedTrace = structuredClone(trace);
        return {
          imagePaths: [],
          finalProbe: { status: "passed", reason: "probe assertion passed" }
        };
      }
    });

    assert.ok(Array.isArray(completionInputs[0][1].content));
    assert.match(completionInputs[0][1].content[0].text, /PRIOR EXECUTED STATE EVIDENCE/);
    assert.equal(executedTrace.events.length, 2);
    assert.equal(executedTrace.events[1].x, 90);
    assert.equal(result.report.results[0].status, "completed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("executes a direct trigger-condition fixture once with a full observation window", async () => {
  const root = await mkdtemp(join(tmpdir(), "trace-repair-state-fixture-"));
  try {
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "<canvas></canvas>\n");
    await writeFile(join(sourceRoot, "main.ts"), "new Game();\n");
    const originalTrace = fixtureTrace();
    originalTrace.timing.postTriggerObservationMs = 6000;
    const plan = {
      ...planResponse(originalTrace.name),
      strategy: "Inject the exact deep trigger condition once",
      failureClass: "runtime_state_progress",
      stateBootstrap: {
        mode: "trigger_condition",
        reason: "natural progression is longer than the replay budget",
        fixtureId: "level-9-active",
        sourceFile: "main.ts",
        anchorMode: "wrap_expression",
        exactSource: "new Game()",
        instanceExpression: "new Game()",
        callsBefore: [{ path: "startRun", args: [] }],
        writes: [
          { path: "run.level", value: 9 }
        ],
        callsAfter: [],
        checks: [
          { path: "run.level", operator: "===", value: 9 }
        ],
        triggerDelayMs: 200,
        observationMs: 4000,
        forbiddenChanges: [
          "do not change update or rendering logic",
          "do not set the expected outcome"
        ]
      },
      executionBudget: {
        min: 1,
        recommended: 1,
        maximum: 1,
        maxPerSeed: 1
      },
      milestones: []
    };
    const responses = [plan];
    const completionInputs = [];
    let preparedInput;
    const executedInputs = [];
    const result = await repairFailedTraces({
      profile: {},
      sourceRoot,
      suite: {
        version: 3,
        name: "fixture",
        traces: [originalTrace],
        triggerSpecs: [{
          traceName: originalTrace.name,
          probeAssertion: { type: "reached", minimumCount: 1 }
        }]
      },
      verification: {
        results: [{
          traceName: originalTrace.name,
          status: "failed",
          reason: "deep level was not reached"
        }]
      },
      instrumentation: {
        instrumentedRoot: join(root, "instrumented"),
        entries: [{
          targetId: "target-083",
          traceName: originalTrace.name,
          status: "instrumented",
          probeId: "083:deep-level"
        }]
      },
      outputDir: join(root, "repair"),
      maxRounds: 3,
      createCompletion: async (_profile, messages) => {
        completionInputs.push(structuredClone(messages));
        const value = responses.shift();
        return {
          text: JSON.stringify(value),
          payload: { choices: [{ message: { content: JSON.stringify(value) } }] }
        };
      },
      prepareStateBootstrap: async (input) => {
        preparedInput = structuredClone(input);
        return {
          fixtureId: input.stateBootstrap.fixtureId,
          sourceRoot: join(root, "fixture-source"),
          runtimeRoot: join(root, "fixture-source", "dist"),
          auditProbeId: input.stateBootstrap.auditProbeId,
          healthProbeId: input.stateBootstrap.healthProbeId
        };
      },
      executeRound: async (input) => {
        executedInputs.push(structuredClone(input));
        return {
          imagePaths: [],
          finalProbe: {
            status: "passed",
            reason: "deep trigger passed",
            runtimeErrors: [],
            stateBootstrap: { status: "healthy" }
          }
        };
      }
    });

    assert.equal(preparedInput.stateBootstrap.fixtureId, "level-9-active");
    const planningContent = completionInputs[0][1].content;
    const planningPrompt = Array.isArray(planningContent)
      ? planningContent.find((item) => item.type === "text")?.text
      : planningContent;
    assert.match(planningPrompt, /Do not flip an existing false boolean to true/);
    assert.match(planningPrompt, /return stateBootstrap\.mode ineligible/);
    assert.match(planningPrompt, /fixed false flag must never be changed to true/);
    assert.match(planningPrompt, /normal frame progression/);
    assert.match(planningPrompt, /protected lifecycle\/configuration fields/);
    assert.equal(executedInputs.length, 1);
    assert.equal(executedInputs[0].runtimeRoot, join(root, "fixture-source", "dist"));
    assert.deepEqual(executedInputs[0].trace.events, [
      { t: 200, type: "marker", label: "trigger state observation window" },
      { t: 6200, type: "wait" }
    ]);
    assert.equal(result.report.results[0].status, "completed");
    assert.equal(result.report.results[0].triggerInjectionExecution.healthPassed, true);
    assert.equal(
      result.report.results[0].stateBootstrap.mode,
      "trigger_condition"
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("classifies a failed Wave 2 injection as a replay/Trace issue", async () => {
  const root = await mkdtemp(join(tmpdir(), "trace-repair-state-classification-"));
  try {
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "<canvas></canvas>\n");
    await writeFile(join(sourceRoot, "main.ts"), "new Game();\n");
    const originalTrace = fixtureTrace();
    const plan = {
      ...planResponse(originalTrace.name),
      stateBootstrap: {
        mode: "trigger_condition",
        reason: "inject the active state",
        fixtureId: "active-state",
        sourceFile: "main.ts",
        anchorMode: "wrap_expression",
        exactSource: "new Game()",
        instanceExpression: "new Game()",
        callsBefore: [],
        writes: [{ path: "active", value: true }],
        callsAfter: [],
        checks: [{ path: "active", operator: "===", value: true }],
        triggerDelayMs: 100,
        observationMs: 1500,
        forbiddenChanges: ["do not set the expected outcome"]
      },
      executionBudget: { min: 1, recommended: 1, maximum: 1, maxPerSeed: 1 },
      milestones: []
    };
    const classification = {
      version: 1,
      stage: "classify_trigger_injection_failure",
      classification: "replay_trace_issue",
      reason: "The source has an active-state transition, but the injected replay missed its probe path.",
      sourceEvidence: [{
        sourceFile: "main.ts",
        symbol: "Game.update",
        evidence: "The update path reaches the active state through normal execution."
      }]
    };
    const responses = [plan, classification];
    const result = await repairFailedTraces({
      profile: {},
      sourceRoot,
      suite: {
        version: 3,
        name: "fixture",
        traces: [originalTrace],
        triggerSpecs: [{ traceName: originalTrace.name, targetId: "target-1" }]
      },
      verification: {
        results: [{ traceName: originalTrace.name, status: "failed", reason: "probe not reached" }]
      },
      instrumentation: {
        instrumentedRoot: sourceRoot,
        entries: [{
          targetId: "target-1",
          traceName: originalTrace.name,
          status: "instrumented",
          probeId: "probe-1"
        }]
      },
      outputDir: join(root, "repair"),
      maxRounds: 1,
      stateBootstrapPolicy: "require",
      createCompletion: async () => {
        const value = responses.shift();
        return { text: JSON.stringify(value), payload: {} };
      },
      prepareStateBootstrap: async () => ({
        fixtureId: "active-state",
        sourceRoot,
        runtimeRoot: sourceRoot,
        auditProbeId: "audit",
        healthProbeId: "health"
      }),
      executeRound: async () => ({
        imagePaths: [],
        finalProbe: {
          status: "failed",
          reason: "target probe was not reached",
          runtimeErrors: [],
          stateBootstrap: { status: "healthy" }
        }
      })
    });

    assert.equal(result.report.results[0].status, "exhausted");
    assert.equal(
      result.report.results[0].failureClassification.classification,
      "replay_trace_issue"
    );
    assert.equal(responses.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("wraps a source-grounded factory expression without changing its statement context", async () => {
  const root = await mkdtemp(join(tmpdir(), "trace-repair-constructor-wrapper-"));
  try {
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "<canvas></canvas>\n");
    await writeFile(
      join(sourceRoot, "main.ts"),
      "const app = document.getElementById('app');\nif (app) createGame(app);\n"
    );
    const originalTrace = fixtureTrace();
    const plan = {
      ...planResponse(originalTrace.name),
      strategy: "Install the exact active-level trigger condition",
      failureClass: "runtime_state_progress",
      stateBootstrap: {
        mode: "trigger_condition",
        reason: "normal level progression exceeds the replay budget",
        fixtureId: "level-6-active",
        sourceFile: "main.ts",
        anchorMode: "wrap_expression",
        exactSource: "createGame(app)",
        instanceExpression: "createGame(app)",
        callsBefore: [{ path: "startRun", args: [] }],
        writes: [{ path: "run.level", value: 6 }],
        callsAfter: [],
        checks: [{ path: "run.level", operator: "===", value: 6 }],
        triggerDelayMs: 100,
        observationMs: 2000,
        forbiddenChanges: ["do not set the expected outcome"]
      },
      executionBudget: {
        min: 1,
        recommended: 1,
        maximum: 1,
        maxPerSeed: 1
      },
      milestones: [milestone("natural_spawn", 500)]
    };
    const responses = [plan];
    const result = await repairFailedTraces({
      profile: {},
      sourceRoot,
      suite: {
        version: 3,
        name: "fixture",
        traces: [originalTrace],
        triggerSpecs: [{
          traceName: originalTrace.name,
          probeAssertion: { type: "reached", minimumCount: 1 }
        }]
      },
      verification: {
        results: [{
          traceName: originalTrace.name,
          status: "failed",
          reason: "deep target was not reached"
        }]
      },
      instrumentation: {
        instrumentedRoot: sourceRoot,
        entries: [{
          targetId: "target-001",
          traceName: originalTrace.name,
          status: "instrumented",
          probeId: "001:deep-target"
        }]
      },
      outputDir: join(root, "repair"),
      maxRounds: 1,
      stateBootstrapPolicy: "require",
      createCompletion: async () => {
        const value = responses.shift();
        return {
          text: JSON.stringify(value),
          payload: { choices: [{ message: { content: JSON.stringify(value) } }] }
        };
      },
      executeRound: async () => ({
        imagePaths: [],
        finalProbe: {
          status: "passed",
          reason: "target condition passed",
          runtimeErrors: [],
          stateBootstrap: { status: "healthy" }
        }
      })
    });

    const generated = await readFile(
      join(result.report.results[0].stateBootstrapRuntime.sourceRoot, "main.ts"),
      "utf8"
    );
    assert.match(generated, /if \(app\) \(\(__benchmarkGame\) => \{/);
    assert.match(generated, /\}\)\(createGame\(app\)\)/);
    assert.match(generated, /__benchmarkProbeRuntime\?\.reset\?\.\(\)/);
    assert.match(generated, /__benchmarkGameFrameRequests \+= 1/);
    assert.match(generated, /globalThis\.requestAnimationFrame = __benchmarkOriginalRaf/);
    assert.match(generated, /return __benchmarkGame;/);
    assert.equal(result.report.results[0].status, "completed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("injects after an initialization statement using an in-scope game reference", async () => {
  const root = await mkdtemp(join(tmpdir(), "trace-repair-after-statement-"));
  try {
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "<canvas></canvas>\n");
    await writeFile(join(sourceRoot, "main.ts"), "const game = createGame(canvas);\ngame.start();\n");
    const originalTrace = fixtureTrace();
    const plan = {
      ...planResponse(originalTrace.name),
      failureClass: "runtime_state_progress",
      stateBootstrap: {
        mode: "trigger_condition",
        reason: "inject the active wave condition after initialization",
        fixtureId: "active-wave",
        sourceFile: "main.ts",
        anchorMode: "after_statement",
        exactSource: "const game = createGame(canvas);",
        instanceExpression: "game",
        callsBefore: [],
        writes: [{ path: "wave", value: 8 }],
        callsAfter: [],
        checks: [{ path: "wave", operator: "===", value: 8 }],
        triggerDelayMs: 100,
        observationMs: 1800,
        forbiddenChanges: ["do not alter result logic"]
      },
      executionBudget: { min: 1, recommended: 1, maximum: 1, maxPerSeed: 1 },
      milestones: []
    };
    const result = await repairFailedTraces({
      profile: {}, sourceRoot,
      suite: {
        version: 3,
        name: "fixture",
        traces: [originalTrace],
        triggerSpecs: [{ traceName: originalTrace.name }]
      },
      verification: { results: [{ traceName: originalTrace.name, status: "failed" }] },
      instrumentation: {
        instrumentedRoot: sourceRoot,
        entries: [{ targetId: "target-1", traceName: originalTrace.name, status: "instrumented", probeId: "probe-1" }]
      },
      outputDir: join(root, "repair"), maxRounds: 1, stateBootstrapPolicy: "require",
      createCompletion: async () => ({ text: JSON.stringify(plan), payload: {} }),
      executeRound: async () => ({
        imagePaths: [],
        finalProbe: { status: "passed", runtimeErrors: [], stateBootstrap: { status: "healthy" } }
      })
    });
    const generated = await readFile(
      join(result.report.results[0].stateBootstrapRuntime.sourceRoot, "main.ts"), "utf8"
    );
    assert.match(generated, /const game = createGame\(canvas\);\n\(\(__benchmarkGame\) => \{/);
    assert.match(generated, /\}\)\(game\);/);
    assert.match(generated, /game\.start\(\);/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects direct invocation of the target probe anchor method", async () => {
  const root = await mkdtemp(join(tmpdir(), "trace-repair-protected-state-"));
  try {
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "<canvas></canvas>\n");
    await writeFile(join(sourceRoot, "main.ts"), "new Game();\n");
    const originalTrace = fixtureTrace();
    const invalidPlan = {
      ...planResponse(originalTrace.name),
      failureClass: "runtime_state_progress",
      stateBootstrap: {
        mode: "trigger_condition",
        reason: "attempt to invoke the target method directly",
        fixtureId: "invalid-target-call",
        sourceFile: "main.ts",
        anchorMode: "wrap_expression",
        exactSource: "new Game()",
        instanceExpression: "new Game()",
        callsBefore: [{ path: "activateTarget", args: [] }],
        writes: [],
        callsAfter: [],
        checks: [{ path: "active", operator: "===", value: true }],
        triggerDelayMs: 100,
        observationMs: 1800,
        forbiddenChanges: ["do not set the expected outcome"]
      }
    };
    const result = await repairFailedTraces({
        profile: {},
        sourceRoot,
        suite: {
          version: 3,
          name: "fixture",
          traces: [originalTrace],
          triggerSpecs: [{
            traceName: originalTrace.name,
            anchor: { symbol: "Game.activateTarget" },
            probeAssertion: { type: "reached", minimumCount: 1 }
          }]
        },
        verification: {
          results: [{
            traceName: originalTrace.name,
            status: "failed",
            reason: "target entity was not reached"
          }]
        },
        instrumentation: {
          instrumentedRoot: join(root, "instrumented"),
          entries: [{
            traceName: originalTrace.name,
            status: "instrumented",
            probeId: "probe-1"
          }]
        },
        outputDir: join(root, "repair"),
        createCompletion: async () => ({
          text: JSON.stringify(invalidPlan),
          payload: { choices: [{ message: { content: JSON.stringify(invalidPlan) } }] }
        }),
        executeRound: async () => {
          throw new Error("invalid predecessor state must not be replayed");
        }
      });
    assert.equal(result.report.results[0].status, "error");
    assert.match(
      result.report.results[0].error,
      /directly invokes the target probe anchor/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function fixtureTrace() {
  return {
    version: 1,
    name: "click-target",
    purpose: "Reach the target",
    coverage: ["target"],
    viewport: { width: 800, height: 600, deviceScaleFactor: 1 },
    target: {
      path: "/index.html",
      randomSeed: "fixed-seed"
    },
    timing: { fps: 60, maxDurationMs: 5000 },
    events: [{ t: 1000, type: "pointer.click", x: 10, y: 10 }]
  };
}

function planResponse(traceName) {
  return {
    version: 1,
    stage: "plan",
    traceName,
    strategy: "Click the visible target",
    reuseDecision: {
      mode: "current",
      donorVariantId: null,
      cutoff: null,
      reason: "the current Trace is the shortest compatible starting point"
    },
    failureClass: "coordinate_or_timing",
    executionBudget: {
      min: 2,
      recommended: 3,
      maximum: 5,
      maxPerSeed: 5
    },
    seedPolicy: {
      mode: "keep",
      maxAttempts: 1,
      reason: "the target interaction is deterministic"
    },
    milestones: [
      milestone("ready", 500),
      milestone("clicked", 1500)
    ]
  };
}

function repairResponse(originalTrace, diagnosis, events, nextMilestones = null) {
  return {
    version: 1,
    stage: "review_and_repair",
    traceName: originalTrace.name,
    milestoneResults: [
      { id: "ready", status: "pass", evidence: "Target is visible" },
      { id: "clicked", status: "fail", evidence: "Pointer missed the target" }
    ],
    firstFailedMilestoneId: "clicked",
    diagnosis,
    progress: {
      completedMilestoneIds: ["ready"],
      completedGameRounds: null,
      stateSummary: diagnosis,
      advancedSincePrevious: true
    },
    seedDecision: {
      action: "keep",
      reason: "the deterministic interaction can continue on this seed"
    },
    outcome: "repair",
    repairedTrace: {
      ...originalTrace,
      name: "must-not-change",
      purpose: "must not change",
      target: { ...originalTrace.target, randomSeed: "must-not-change" },
      events
    },
    nextMilestones
  };
}

function completeResponse(
  traceName,
  milestones = [milestone("ready", 500), milestone("clicked", 1500)]
) {
  return {
    version: 1,
    stage: "review_and_repair",
    traceName,
    milestoneResults: milestones.map(({ id }) => ({
      id,
      status: "pass",
      evidence: `${id} is visibly complete`
    })),
    firstFailedMilestoneId: null,
    diagnosis: "The corrected click reaches the target",
    progress: {
      completedMilestoneIds: milestones.map(({ id }) => id),
      completedGameRounds: null,
      stateSummary: "all planned visible states are complete",
      advancedSincePrevious: true
    },
    seedDecision: {
      action: "keep",
      reason: "the trigger is complete"
    },
    outcome: "complete",
    repairedTrace: null,
    nextMilestones: null
  };
}

function milestone(id, t) {
  return {
    id,
    description: `${id} state`,
    sourceBasis: `${id} source condition`,
    actionGoal: `${id} action`,
    checkpoint: { t },
    visiblePassCriteria: [`${id} is visible`],
    visibleFailCriteria: [`${id} is absent`]
  };
}
