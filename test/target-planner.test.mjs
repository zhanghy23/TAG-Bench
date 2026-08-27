import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { generateComprehensiveTargetPlan } from "../src/target-planner.mjs";

const CATEGORY_IDS = [
  "startup_modes",
  "player_interactions",
  "persistent_state",
  "rules_and_rejections",
  "thresholds_and_boundaries",
  "entities_and_world",
  "timers_and_automatic_behavior",
  "progression_and_terminal",
  "presentation_and_feedback"
];

test("target generation prompts require video-visible expected outcomes", async () => {
  const [planner, pruner] = await Promise.all([
    readFile(new URL("../prompts/trace-target-agent.system.md", import.meta.url), "utf8"),
    readFile(new URL("../prompts/target-pruning-agent.system.md", import.meta.url), "utf8")
  ]);
  for (const prompt of [planner, pruner]) {
    assert.match(prompt, /directly judgeable\s+from the rendered game video/);
    assert.match(prompt, /implementation-only/);
    assert.match(prompt, /audio-only/);
    assert.match(prompt, /concrete visible evidence/);
    assert.match(prompt, /baseline, observation interval, threshold, and tolerance/);
  }
});

test("uses one multi-round history and returns an uncapped structured Target Plan v2", async () => {
  const inventory = fixtureInventory();
  const finalTargets = Array.from({ length: 25 }, (_, index) => target(index + 1));
  const responses = [
    { targets: [target("start-screen")] },
    { targets: [target("start-click"), target("shared")] },
    ...Array.from({ length: 8 }, () => ({ targets: [] })),
    {
      version: 2,
      name: "fixture comprehensive suite",
      description: "A compact fixture game where the player starts play and observes visible behaviors.",
      targets: finalTargets
    },
    noOpPruningProposal(finalTargets.length),
    noOpPruningAudit(finalTargets.length)
  ];
  const requests = [];
  const calls = [];
  const output = await generateComprehensiveTargetPlan({
    profile: { model: "fixture" },
    requirements: "The game starts on a visible start screen.",
    sourceSummary: {
      rootName: "fixture",
      includedFileCount: 1,
      includedBytes: 100,
      omittedFileCount: 0
    },
    formattedSource: "FILE: game.js\nfunction startGame() {}",
    determinismSummary: { status: "passed" },
    inventory,
    systemPrompt: "planner system prompt",
    createCompletion: async (_profile, messages, label) => {
      requests.push({ label, messages: messages.map((message) => ({ ...message })) });
      const response = responses[requests.length - 1];
      return { text: JSON.stringify(response), payload: { response } };
    },
    onCall: (call) => calls.push(call)
  });

  assert.equal(calls.filter((call) => call.stage === "target-category").length, 9);
  assert.deepEqual(
    calls.filter((call) => call.stage === "target-category").map((call) => call.categoryId),
    CATEGORY_IDS
  );
  assert.deepEqual(
    calls
      .filter((call) => call.stage === "target-category")
      .flatMap((call) => call.input.candidates.map((candidate) => candidate.id)),
    ["startup_modes-1", "startup_modes-2", "startup_modes-3"]
  );
  assert.ok(requests[1].messages.some((message) => message.role === "assistant"));
  assert.ok(requests.some((request) =>
    request.messages.at(-1).content.includes(
      "Every expectedOutcome must be directly visible in rendered gameplay video"
    )
  ));
  assert.ok(requests.some((request) =>
    request.messages.at(-1).content.includes(
      "Audit every expectedOutcome for direct visibility in rendered gameplay video"
    )
  ));
  assert.ok(requests.some((request) =>
    request.messages.at(-1).content.includes(
      "never vague degree/comparison language"
    )
  ));
  assert.equal(calls.length, 13);
  assert.equal(output.report.preConsolidationTargetCount, 3);
  assert.equal(output.report.categoryCallCount, 9);
  assert.equal(output.report.emptyCategories.length, 8);
  assert.equal(output.report.finalTargetCount, 25);
  assert.equal(output.targetPlan.version, 2);
  assert.deepEqual(
    output.targetPlan.targets.map(({ targetId: _targetId, ...item }) => item),
    finalTargets
  );
  assert.deepEqual(output.rawTargetPlan.targets, finalTargets);
  assert.equal(output.targetPlan.targets[0].targetId, "target-001");
  assert.equal(output.targetPlan.targets.at(-1).targetId, "target-025");
  assert.equal(output.targetPruning.summary.splitTargetCount, 0);
});

test("skips requirement extraction and returns source-derived structured targets", async () => {
  const inventory = fixtureInventory({ candidateCount: 1 });
  const titleTarget = target("title-screen");
  const responses = [
    { targets: [titleTarget] },
    ...Array.from({ length: 8 }, () => ({ targets: [] })),
    {
      version: 2,
      name: "source only game",
      description: "A source-derived puzzle game where the player completes the main interaction loop.",
      targets: [titleTarget]
    },
    noOpPruningProposal(1),
    noOpPruningAudit(1)
  ];
  const labels = [];
  const output = await generateComprehensiveTargetPlan({
    profile: { model: "fixture" },
    sourceSummary: { rootName: "fixture" },
    formattedSource: "FILE: game.js\nshowTitleScreen();",
    determinismSummary: { status: "passed" },
    inventory,
    systemPrompt: "planner system prompt",
    createCompletion: async (_profile, _messages, label) => {
      labels.push(label);
      const response = responses[labels.length - 1];
      return { text: JSON.stringify(response), payload: { response } };
    }
  });

  assert.equal(labels.length, 12);
  assert.equal(labels.includes("Requirement Target Extraction"), false);
  assert.equal(output.report.requirementRoundRun, false);
  assert.equal(output.targetPlan.description, responses[9].description);
  assert.deepEqual(output.targetPlan.targets, [
    { targetId: "target-001", ...titleTarget }
  ]);
});

test("rejects legacy string output from the new target planner contract", async () => {
  const inventory = fixtureInventory({ candidateCount: 1 });
  await assert.rejects(
    generateComprehensiveTargetPlan({
      profile: { model: "fixture" },
      sourceSummary: { rootName: "fixture" },
      formattedSource: "fixture source",
      inventory,
      systemPrompt: "planner system prompt",
      createCompletion: async () => ({
        text: JSON.stringify({ targets: ["legacy sentence"] }),
        payload: {}
      })
    }),
    /must use the structured target contract/
  );
});

function target(id) {
  return {
    condition: `condition ${id}`,
    expectedOutcome: `outcome ${id}`
  };
}

function fixtureInventory({ candidateCount = 3 } = {}) {
  return {
    scannerRole: "Candidates are evidence, not targets.",
    summary: { candidateCount },
    categories: CATEGORY_IDS.map((categoryId) => ({
      id: categoryId,
      title: categoryId,
      objective: `Find ${categoryId} behavior.`,
      candidates: categoryId === "startup_modes"
        ? Array.from({ length: candidateCount }, (_, index) => ({
            id: `startup_modes-${index + 1}`,
            sourceFile: "game.js",
            line: index + 1,
            symbol: "startGame",
            exactSource: `statement${index + 1}();`,
            context: `${index + 1}: statement${index + 1}();`
          }))
        : []
    }))
  };
}

function noOpPruningProposal(count) {
  return {
    version: 2,
    coreScope: {
      coreLoop: ["start and play the game"],
      coreContent: ["the visible game board"],
      majorStates: ["title and gameplay"]
    },
    keepTargetIds: Array.from(
      { length: count },
      (_, index) => `raw-${String(index + 1).padStart(3, "0")}`
    ),
    dropCandidates: [],
    simplificationCandidates: [],
    sameTriggerMergeCandidates: []
  };
}

function noOpPruningAudit(count) {
  return {
    version: 2,
    dropDecisions: [],
    mergeDecisions: [],
    simplificationDecisions: [],
    atomicTargetIds: Array.from(
      { length: count },
      (_, index) => `raw-${String(index + 1).padStart(3, "0")}`
    ),
    splitDecisions: []
  };
}
