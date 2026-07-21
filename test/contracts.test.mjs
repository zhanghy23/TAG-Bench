import test from "node:test";
import assert from "node:assert/strict";
import {
  extractJsonObject,
  validateTrace,
  validateTraceSuite,
  validateJudgeResult
} from "../src/contracts.mjs";

const trace = {
  version: 1,
  name: "fixture",
  viewport: { width: 640, height: 360, deviceScaleFactor: 1 },
  target: { readySelector: "canvas" },
  coordinates: { space: "element", selector: "canvas", width: 640, height: 360 },
  timing: { unit: "ms", fps: 60, maxDurationMs: 2000 },
  events: [
    { t: 100, type: "pointer.click", x: 320, y: 180, button: "left" },
    { t: 300, type: "key.down", key: "ArrowRight" },
    { t: 900, type: "key.up", key: "ArrowRight" }
  ]
};

const rubric = {
  dimensions: [
    { id: "playability", min: 0, max: 10, weight: 0.75 },
    { id: "clarity", min: 0, max: 10, weight: 0.25 }
  ]
};

test("extracts a fenced JSON object", () => {
  assert.deepEqual(extractJsonObject("```json\n{\"ok\":true}\n```"), { ok: true });
});

test("accepts a balanced replay trace", () => {
  const copy = structuredClone(trace);
  assert.equal(validateTrace(copy), copy);
});

test("rejects a trace with a held key", () => {
  const broken = structuredClone(trace);
  broken.events.pop();
  assert.throws(() => validateTrace(broken), /held keys/);
});

test("accepts a complementary v2 trace suite", () => {
  const first = { ...structuredClone(trace), purpose: "movement", coverage: ["controls"] };
  const second = {
    ...structuredClone(trace),
    name: "fixture-restart",
    purpose: "restart flow",
    coverage: ["failure", "restart"]
  };
  const suite = { version: 2, name: "fixture suite", traces: [first, second] };
  assert.equal(validateTraceSuite(suite), suite);
});

test("rejects duplicate trace names in a suite", () => {
  const first = { ...structuredClone(trace), purpose: "movement", coverage: ["controls"] };
  const second = { ...structuredClone(trace), purpose: "restart", coverage: ["restart"] };
  assert.throws(
    () => validateTraceSuite({ version: 2, name: "fixture suite", traces: [first, second] }),
    /duplicate trace name/
  );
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
