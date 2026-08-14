import test from "node:test";
import assert from "node:assert/strict";
import {
  pruneTargetPlan,
  validatePruningProposal
} from "../src/target-pruner.mjs";

test("applies audited drops and exact-condition merges in raw target order", async () => {
  const rawTargetPlan = fixturePlan();
  const responses = [
    {
      version: 2,
      coreScope: fixtureCoreScope(),
      keepTargetIds: ["raw-001", "raw-002", "raw-003", "raw-005"],
      dropCandidates: [{
        targetId: "raw-004",
        reasonCode: "micro_presentation_detail",
        reason: "Exact label kerning is decorative and does not define gameplay."
      }],
      simplificationCandidates: [],
      sameTriggerMergeCandidates: [{
        targetIds: ["raw-002", "raw-003"],
        sharedCondition: "An enemy-death transition completes.",
        finalTarget: {
          condition: "An enemy-death transition completes.",
          expectedOutcome: "The enemy is removed and the score increases."
        },
        reason: "Both outcomes are guaranteed at the same transition."
      }]
    },
    {
      version: 2,
      dropDecisions: [{
        targetId: "raw-004",
        decision: "approve_drop",
        reason: "This is a nonessential typography micro-detail."
      }],
      mergeDecisions: [{
        mergeId: "merge-001",
        decision: "approve_merge",
        reason: "Both outcomes are unconditional at the same boundary."
      }],
      simplificationDecisions: [],
      atomicTargetIds: rawIds(5),
      splitDecisions: []
    }
  ];
  const requests = [];
  const output = await pruneTargetPlan({
    profile: { model: "fixture" },
    rawTargetPlan,
    formattedSource: "FILE: game.ts\nfunction destroyEnemy() { removeEnemy(); score += 10; }",
    systemPrompt: "conservative pruning system",
    createCompletion: fixtureCompletion(responses, requests)
  });

  assert.equal(output.targetPlan.version, 2);
  assert.deepEqual(output.targetPlan.targets, [
    { targetId: "target-001", ...rawTargetPlan.targets[0] },
    {
      targetId: "target-002",
      condition: "An enemy-death transition completes.",
      expectedOutcome: "The enemy is removed and the score increases."
    },
    { targetId: "target-003", ...rawTargetPlan.targets[4] }
  ]);
  assert.equal(output.targetPruning.summary.approvedDropCount, 1);
  assert.equal(output.targetPruning.summary.approvedMergeCount, 1);
  assert.equal(output.targetPruning.summary.finalTargetCount, 3);
  assert.ok(requests[0].messages.at(-1).content.includes("FULL SOURCE SNAPSHOT"));
  assert.match(
    requests[0].messages.at(-1).content,
    /Every final expectedOutcome must be directly visible in rendered gameplay video/
  );
  assert.match(
    requests[1].messages.at(-1).content,
    /expectedOutcome cannot be judged directly from rendered gameplay video/
  );
  assert.ok(requests[1].messages.some((message) => message.content.includes("destroyEnemy")));
});

test("restores proposed drops and rejects merges when the audit is not convinced", async () => {
  const rawTargetPlan = fixturePlan();
  const responses = [
    {
      version: 2,
      coreScope: fixtureCoreScope(),
      keepTargetIds: ["raw-001", "raw-002", "raw-003", "raw-004"],
      dropCandidates: [{
        targetId: "raw-005",
        reasonCode: "peripheral_noncore_system",
        reason: "The boss is late in the game."
      }],
      simplificationCandidates: [],
      sameTriggerMergeCandidates: [{
        targetIds: ["raw-002", "raw-003"],
        sharedCondition: "An enemy-death transition completes.",
        finalTarget: {
          condition: "An enemy-death transition completes.",
          expectedOutcome: "The enemy disappears and the score increases."
        },
        reason: "They appear to be related."
      }]
    },
    {
      version: 2,
      dropDecisions: [{
        targetId: "raw-005",
        decision: "restore",
        reason: "The final boss is core progression."
      }],
      mergeDecisions: [{
        mergeId: "merge-001",
        decision: "reject",
        reason: "Source evidence does not prove both outcomes are unconditional."
      }],
      simplificationDecisions: [],
      atomicTargetIds: rawIds(5),
      splitDecisions: []
    }
  ];
  const output = await pruneTargetPlan({
    profile: { model: "fixture" },
    rawTargetPlan,
    formattedSource: "fixture source",
    systemPrompt: "conservative pruning system",
    createCompletion: fixtureCompletion(responses)
  });

  assert.deepEqual(
    output.targetPlan.targets.map(({ targetId: _targetId, ...target }) => target),
    rawTargetPlan.targets
  );
  assert.equal(output.targetPruning.summary.restoredDropCount, 1);
  assert.equal(output.targetPruning.summary.rejectedMergeCount, 1);
});

test("splits a broad condition into independently replayable target conditions", async () => {
  const rawTargetPlan = {
    version: 2,
    name: "movement fixture",
    description: "A movement game.",
    targets: [{
      condition: "The player uses horizontal movement controls during active play.",
      expectedOutcome: "The avatar moves in the requested horizontal direction."
    }]
  };
  const replacements = [
    { condition: "The player presses Left during active play.", expectedOutcome: "The avatar moves left." },
    { condition: "The player presses Right during active play.", expectedOutcome: "The avatar moves right." }
  ];
  const output = await pruneTargetPlan({
    profile: { model: "fixture" },
    rawTargetPlan,
    formattedSource: "fixture source",
    systemPrompt: "conservative pruning system",
    createCompletion: fixtureCompletion([
      {
        version: 2,
        coreScope: fixtureCoreScope(),
        keepTargetIds: ["raw-001"],
        dropCandidates: [],
        simplificationCandidates: [],
        sameTriggerMergeCandidates: []
      },
      {
        version: 2,
        dropDecisions: [],
        mergeDecisions: [],
        simplificationDecisions: [],
        atomicTargetIds: [],
        splitDecisions: [{ targetId: "raw-001", reason: "Left and Right are distinct inputs.", replacements }]
      }
    ])
  });

  assert.deepEqual(output.targetPlan.targets, [
    { targetId: "target-001", ...replacements[0] },
    { targetId: "target-002", ...replacements[1] }
  ]);
  assert.equal(output.targetPruning.summary.splitTargetCount, 1);
  assert.equal(output.targetPruning.summary.splitReplacementCount, 2);
});

test("simplifies optional outcome detail without changing the retained condition", async () => {
  const condition = "The player activates the primary start control.";
  const output = await pruneTargetPlan({
    profile: { model: "fixture" },
    rawTargetPlan: {
      version: 2,
      name: "start fixture",
      description: "A small game.",
      targets: [{
        condition,
        expectedOutcome: "A click sound plays, decorative particles appear, and a new run begins."
      }]
    },
    formattedSource: "fixture source",
    systemPrompt: "scope system",
    createCompletion: fixtureCompletion([
      {
        version: 2,
        coreScope: fixtureCoreScope(),
        keepTargetIds: ["raw-001"],
        dropCandidates: [],
        simplificationCandidates: [{
          targetId: "raw-001",
          finalTarget: { condition, expectedOutcome: "A new run begins." },
          removedDetail: "click sound and decorative particles",
          reason: "The start transition is core; its decoration is optional."
        }],
        sameTriggerMergeCandidates: []
      },
      {
        version: 2,
        dropDecisions: [],
        mergeDecisions: [],
        simplificationDecisions: [{
          simplificationId: "simplify-001",
          decision: "approve_simplification",
          reason: "The core start behavior remains intact."
        }],
        atomicTargetIds: ["raw-001"],
        splitDecisions: []
      }
    ])
  });

  assert.deepEqual(output.targetPlan.targets, [{
    targetId: "target-001",
    condition,
    expectedOutcome: "A new run begins."
  }]);
  assert.equal(output.targetPruning.summary.approvedSimplificationCount, 1);
});

test("retries invalid proposal and incomplete atomicity audit", async () => {
  const responses = [
    { version: 2, coreScope: fixtureCoreScope(), keepTargetIds: rawIds(5), dropCandidates: [{ targetId: "raw-999", reasonCode: "source_scanner_noise", reason: "Unknown." }], simplificationCandidates: [], sameTriggerMergeCandidates: [] },
    { version: 2, coreScope: fixtureCoreScope(), keepTargetIds: rawIds(5), dropCandidates: [], simplificationCandidates: [], sameTriggerMergeCandidates: [] },
    { version: 2, dropDecisions: [], mergeDecisions: [], simplificationDecisions: [], atomicTargetIds: [], splitDecisions: [] },
    { version: 2, dropDecisions: [], mergeDecisions: [], simplificationDecisions: [], atomicTargetIds: rawIds(5), splitDecisions: [] }
  ];
  const calls = [];
  const output = await pruneTargetPlan({
    profile: { model: "fixture" },
    rawTargetPlan: fixturePlan(),
    formattedSource: "fixture source",
    systemPrompt: "conservative pruning system",
    createCompletion: fixtureCompletion(responses),
    onCall: (call) => calls.push(call)
  });

  assert.equal(output.targetPlan.targets.length, 5);
  assert.deepEqual(calls.map((call) => [call.stage, call.attemptIndex, Boolean(call.parseError)]), [
    ["target-pruning", 0, true],
    ["target-pruning", 1, false],
    ["target-pruning-audit", 0, true],
    ["target-pruning-audit", 1, false]
  ]);
});

test("rejects proposal overlap between deletion and merge membership", () => {
  const condition = "The same event occurs.";
  const rawTargets = [
    { targetId: "raw-001", target: { condition, expectedOutcome: "First effect." } },
    { targetId: "raw-002", target: { condition, expectedOutcome: "Second effect." } }
  ];
  assert.throws(
    () => validatePruningProposal({
      version: 2,
      coreScope: fixtureCoreScope(),
      keepTargetIds: ["raw-002"],
      dropCandidates: [{ targetId: "raw-001", reasonCode: "source_scanner_noise", reason: "noise" }],
      simplificationCandidates: [],
      sameTriggerMergeCandidates: [{
        targetIds: ["raw-001", "raw-002"],
        sharedCondition: condition,
        finalTarget: { condition, expectedOutcome: "Both effects." },
        reason: "same event"
      }]
    }, rawTargets),
    /cannot be both a drop candidate and a merge member/
  );
});

test("requires an explicit keep-or-drop scope decision for every raw target", () => {
  const rawTargets = [{
    targetId: "raw-001",
    target: { condition: "A round starts.", expectedOutcome: "The board appears." }
  }];
  assert.throws(
    () => validatePruningProposal({
      version: 2,
      coreScope: fixtureCoreScope(),
      keepTargetIds: [],
      dropCandidates: [],
      simplificationCandidates: [],
      sameTriggerMergeCandidates: []
    }, rawTargets),
    /explicitly retain or propose deletion for every raw target/
  );
});

function fixturePlan() {
  return {
    version: 2,
    name: "fixture game",
    description: "A small action game.",
    targets: [
      { condition: "The player presses Left during active play.", expectedOutcome: "The player moves left." },
      { condition: "An enemy-death transition completes.", expectedOutcome: "The enemy is removed." },
      { condition: "An enemy-death transition completes.", expectedOutcome: "The score increases." },
      { condition: "The score label is rendered.", expectedOutcome: "It uses exact decorative kerning." },
      { condition: "The final boss is defeated.", expectedOutcome: "The run ends." }
    ]
  };
}

function fixtureCoreScope() {
  return {
    coreLoop: ["move and defeat enemies"],
    coreContent: ["enemies and the final boss"],
    majorStates: ["active run and terminal victory"]
  };
}

function rawIds(count) {
  return Array.from({ length: count }, (_, index) => `raw-${String(index + 1).padStart(3, "0")}`);
}

function fixtureCompletion(responses, requests = []) {
  let index = 0;
  return async (_profile, messages, label) => {
    requests.push({ label, messages: messages.map((message) => ({ ...message })) });
    const response = responses[index++];
    assert.ok(response, `missing fixture response for ${label}`);
    return { text: JSON.stringify(response), payload: { response } };
  };
}
