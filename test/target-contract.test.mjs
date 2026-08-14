import test from "node:test";
import assert from "node:assert/strict";
import {
  assignTargetIds,
  formatTargetText,
  normalizeTargetDefinitions,
  targetConditionKey,
  targetSemanticKey
} from "../src/target-contract.mjs";

test("normalizes structured targets and assigns stable ids", () => {
  const targets = assignTargetIds([
    { condition: " Player presses Left. ", expectedOutcome: " Avatar moves left. " },
    { condition: "Player presses Right.", expectedOutcome: "Avatar moves right." }
  ]);
  assert.deepEqual(targets, [
    { targetId: "target-001", condition: "Player presses Left.", expectedOutcome: "Avatar moves left." },
    { targetId: "target-002", condition: "Player presses Right.", expectedOutcome: "Avatar moves right." }
  ]);
  assert.equal(
    formatTargetText(targets[0]),
    "Condition: Player presses Left. Expected outcome: Avatar moves left."
  );
});

test("keeps legacy string targets readable while distinguishing structured semantics", () => {
  const normalized = normalizeTargetDefinitions([
    "legacy behavior",
    { condition: "A round starts.", expectedOutcome: "The board appears." }
  ], { assignIds: true });
  assert.equal(normalized[0].kind, "legacy");
  assert.equal(normalized[0].value, "legacy behavior");
  assert.equal(normalized[1].kind, "structured");
  assert.equal(normalized[1].value.targetId, "target-002");
  assert.notEqual(targetSemanticKey(normalized[0].value), targetSemanticKey(normalized[1].value));
  assert.equal(targetConditionKey(normalized[1].value), "a round starts.");
});

test("rejects incomplete structured targets", () => {
  assert.throws(
    () => normalizeTargetDefinitions([{ condition: "A round starts." }]),
    /expectedOutcome must be a non-empty string/
  );
});
