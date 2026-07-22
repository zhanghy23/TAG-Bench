import test from "node:test";
import assert from "node:assert/strict";
import {
  extractJsonObject,
  validateJudgeResult
} from "../src/contracts.mjs";

const rubric = {
  dimensions: [
    { id: "playability", min: 0, max: 10, weight: 0.75 },
    { id: "clarity", min: 0, max: 10, weight: 0.25 }
  ]
};

test("extracts a fenced JSON object", () => {
  assert.deepEqual(extractJsonObject("```json\n{\"ok\":true}\n```"), { ok: true });
});

test("accepts JSON without enforcing the trace contract", () => {
  assert.deepEqual(extractJsonObject('{"unexpected":true}'), { unexpected: true });
});

test("validates dimensions and weighted score", () => {
  const result = {
    version: 1,
    verdict: "pass",
    overallScore: 75,
    dimensions: [
      { id: "playability", score: 8, evidence: "visible", issues: [] },
      { id: "clarity", score: 6, evidence: "visible", issues: [] }
    ],
    timelineEvidence: [],
    blockingIssues: [],
    insufficientEvidence: [],
    confidence: 0.8,
    summary: "works"
  };
  assert.equal(validateJudgeResult(result, rubric), result);
});
