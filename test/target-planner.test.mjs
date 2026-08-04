import test from "node:test";
import assert from "node:assert/strict";
import { generateComprehensiveTargetPlan } from "../src/target-planner.mjs";

test("uses one multi-round history and returns an uncapped v4-compatible target plan", async () => {
  const categoryIds = [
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
  const inventory = {
    scannerRole: "Candidates are evidence, not validation targets or trigger anchors.",
    summary: {
      candidateCount: 3,
      categoryCounts: Object.fromEntries(
        categoryIds.map((categoryId) => [categoryId, categoryId === "startup_modes" ? 3 : 0])
      )
    },
    categories: categoryIds.map((categoryId) => ({
      id: categoryId,
      title: categoryId,
      objective: `Find ${categoryId} behavior.`,
      candidates: categoryId === "startup_modes"
        ? Array.from({ length: 3 }, (_, index) => ({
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
  const finalTargets = Array.from({ length: 25 }, (_, index) => `final behavior ${index + 1}`);
  const responses = [
    { targets: ["show the start screen"] },
    { targets: ["start play on click", "shared target"] },
    ...Array.from({ length: 8 }, () => ({ targets: [] })),
    {
      name: "fixture comprehensive suite",
      description: "A compact fixture game where the player starts play and observes visible behaviors.",
      targets: finalTargets
    }
  ];
  const requests = [];
  const calls = [];
  const output = await generateComprehensiveTargetPlan({
    profile: {
      model: "fixture"
    },
    requirements: "The game starts on a visible start screen.",
    sourceSummary: {
      rootName: "fixture",
      includedFileCount: 1,
      includedBytes: 100,
      omittedFileCount: 0
    },
    determinismSummary: { status: "passed" },
    inventory,
    systemPrompt: "planner system prompt",
    createCompletion: async (_profile, messages, label) => {
      requests.push({
        label,
        messages: messages.map((message) => ({ ...message }))
      });
      const response = responses[requests.length - 1];
      return {
        text: JSON.stringify(response),
        payload: { response }
      };
    },
    onCall: (call) => calls.push(call)
  });

  assert.equal(calls.filter((call) => call.stage === "target-category").length, 9);
  assert.deepEqual(
    calls
      .filter((call) => call.stage === "target-category")
      .map((call) => call.categoryId),
    categoryIds
  );
  assert.deepEqual(
    calls
      .filter((call) => call.stage === "target-category")
      .flatMap((call) => call.input.candidates.map((candidate) => candidate.id)),
    ["startup_modes-1", "startup_modes-2", "startup_modes-3"]
  );
  assert.ok(requests[1].messages.some((message) => message.role === "assistant"));
  assert.ok(
    requests.every(
      (request, index) => index === 0 || request.messages.length > requests[index - 1].messages.length
    )
  );
  assert.equal(calls.length, 11);
  assert.equal(output.report.preConsolidationTargetCount, 3);
  assert.equal(output.report.categoryCallCount, 9);
  assert.equal(output.report.emptyCategories.length, 8);
  assert.equal(output.report.finalTargetCount, 25);
  assert.equal(output.report.descriptionGenerated, true);
  assert.equal(output.targetPlan.name, "fixture comprehensive suite");
  assert.equal(
    output.targetPlan.description,
    "A compact fixture game where the player starts play and observes visible behaviors."
  );
  assert.deepEqual(output.targetPlan.targets, finalTargets);
  assert.deepEqual(output.targetPlan, {
    name: "fixture comprehensive suite",
    description: "A compact fixture game where the player starts play and observes visible behaviors.",
    targets: finalTargets
  });
});

test("skips requirement extraction and returns description plus all source-derived targets", async () => {
  const categoryIds = [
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
  const inventory = {
    scannerRole: "Source-only evidence inventory.",
    summary: { candidateCount: 1 },
    categories: categoryIds.map((id) => ({
      id,
      title: id,
      objective: `Find ${id} behavior.`,
      candidates: id === "startup_modes" ? [{ id: "startup-1" }] : []
    }))
  };
  const responses = [
    { targets: ["show a title screen"] },
    ...Array.from({ length: 8 }, () => ({ targets: [] })),
    {
      name: "source only game",
      description: "A source-derived puzzle game where the player completes the main interaction loop.",
      targets: ["show a title screen"]
    }
  ];
  const labels = [];
  const output = await generateComprehensiveTargetPlan({
    profile: { model: "fixture" },
    sourceSummary: { rootName: "fixture" },
    determinismSummary: { status: "passed" },
    inventory,
    systemPrompt: "planner system prompt",
    createCompletion: async (_profile, _messages, label) => {
      labels.push(label);
      const response = responses[labels.length - 1];
      return { text: JSON.stringify(response), payload: { response } };
    }
  });

  assert.equal(labels.length, 10);
  assert.equal(labels.includes("Requirement Target Extraction"), false);
  assert.equal(output.report.requirementRoundRun, false);
  assert.equal(output.report.categoryCallCount, 9);
  assert.equal(output.report.descriptionGenerated, true);
  assert.equal(output.targetPlan.description, responses.at(-1).description);
  assert.deepEqual(output.targetPlan.targets, ["show a title screen"]);
});
