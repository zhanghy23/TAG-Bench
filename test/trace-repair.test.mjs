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

test("searches deterministic seeds from a protected predecessor checkpoint", async () => {
  const root = await mkdtemp(join(tmpdir(), "trace-repair-state-fixture-"));
  try {
    const sourceRoot = join(root, "source");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "<canvas></canvas>\n");
    await writeFile(join(sourceRoot, "main.ts"), "new Game();\n");
    const originalTrace = fixtureTrace();
    const fixtureMilestones = [milestone("deep_state_visible", 500)];
    const plan = {
      ...planResponse(originalTrace.name),
      strategy: "Start one normal update before the deep target trigger",
      failureClass: "runtime_state_progress",
      stateBootstrap: {
        mode: "predecessor_checkpoint",
        reason: "natural progression is longer than the repair replay budget",
        fixtureId: "level-9-next-spawn",
        sourceFile: "main.ts",
        exactSource: "new Game();",
        constructorExpression: "new Game()",
        lifecycleMethod: "startRun",
        writes: [
          { path: "run.level", value: 9 },
          { path: "spawnTimer", value: 0 }
        ],
        checks: [
          { path: "run.level", operator: "===", value: 9 },
          { path: "spawnTimer", operator: "===", value: 0 }
        ],
        initialEvents: [
          { t: 100, type: "marker", label: "deep state execution begins" },
          { t: 1000, type: "wait" }
        ],
        seedSearch: { maxAttempts: 3 },
        forbiddenChanges: [
          "do not change the maximum level",
          "do not call the target spawn function"
        ]
      },
      executionBudget: {
        min: 1,
        recommended: 1,
        maximum: 1,
        maxPerSeed: 1
      },
      milestones: fixtureMilestones
    };
    const responses = [
      plan,
      completeResponse(originalTrace.name, fixtureMilestones)
    ];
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
      createCompletion: async () => {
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
          auditProbeId: input.stateBootstrap.auditProbeId
        };
      },
      executeRound: async (input) => {
        executedInputs.push(structuredClone(input));
        const seed = input.trace.target.randomSeed;
        return {
          imagePaths: [],
          finalProbe: seed === "fixed-seed"
            ? { status: "failed", reason: "target type was not naturally selected" }
            : { status: "passed", reason: "deep trigger passed" }
        };
      }
    });

    assert.equal(preparedInput.stateBootstrap.fixtureId, "level-9-next-spawn");
    assert.equal(executedInputs.length, 3);
    assert.equal(executedInputs[1].trace.target.randomSeed, "fixed-seed:predecessor-seed-2");
    assert.equal(executedInputs[2].runtimeRoot, join(root, "fixture-source", "dist"));
    assert.deepEqual(executedInputs[2].trace.events, plan.stateBootstrap.initialEvents);
    assert.equal(result.report.results[0].status, "completed");
    assert.equal(result.report.results[0].predecessorSeedSearch.attempts.length, 2);
    assert.equal(
      result.report.results[0].stateBootstrap.mode,
      "predecessor_checkpoint"
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects predecessor writes to target entity state", async () => {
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
        mode: "predecessor_checkpoint",
        reason: "attempt to create the target entity directly",
        fixtureId: "invalid-target-entity",
        sourceFile: "main.ts",
        exactSource: "new Game();",
        constructorExpression: "new Game()",
        lifecycleMethod: "startRun",
        writes: [{ path: "enemies", value: null }],
        checks: [{ path: "run.level", operator: "===", value: 9 }],
        initialEvents: [{ t: 1000, type: "wait" }],
        seedSearch: { maxAttempts: 1 },
        forbiddenChanges: ["do not create the target entity"]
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
      /touches protected target\/outcome state "enemies"/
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
