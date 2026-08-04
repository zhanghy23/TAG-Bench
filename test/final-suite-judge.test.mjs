import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregateFinalSuiteJudgments,
  buildSubmissionTranscodeArgs,
  calculateVisualScore,
  splitIntoBatches,
  validateFinalSuiteJudgeResult,
  VISUAL_QUALITY_RUBRIC
} from "../src/final-suite-judge.mjs";

test("submission transcode preserves an optional audio stream", () => {
  const args = buildSubmissionTranscodeArgs("input.webm", "output.mp4");
  const optionalAudioMap = args.indexOf("0:a?");

  assert.notEqual(optionalAudioMap, -1);
  assert.equal(args.includes("-an"), false);
  assert.equal(args.includes("aac"), true);
});

function dimensions(score) {
  return VISUAL_QUALITY_RUBRIC.map((rule) => ({
    id: rule.id,
    score,
    evidence: "visible evidence",
    issues: []
  }));
}

test("validates complete binary target decisions", () => {
  const result = {
    version: 1,
    targetResults: [
      { targetId: "target-001", status: "pass", startMs: 0, endMs: 1000, evidence: "shown", confidence: 0.9 },
      { targetId: "target-002", status: "fail", startMs: 0, endMs: 1000, evidence: "not shown", confidence: 0.7 }
    ],
    visualQuality: { dimensions: dimensions(8), overallScore: 8 },
    summary: "one pass and one fail"
  };
  assert.equal(validateFinalSuiteJudgeResult(result, ["target-001", "target-002"]), result);
  assert.throws(
    () => validateFinalSuiteJudgeResult({ ...result, targetResults: result.targetResults.slice(0, 1) }, ["target-001", "target-002"]),
    /omitted target-002/
  );
});

test("computes the configured visual weighted score", () => {
  const scored = dimensions(0).map((item, index) => ({ ...item, score: index + 5 }));
  assert.equal(calculateVisualScore(scored), 7.05);
});

test("splits one video's targets into bounded sequential API calls", () => {
  const batches = splitIntoBatches(Array.from({ length: 44 }, (_, index) => index), 12);
  assert.deepEqual(batches.map((batch) => batch.length), [12, 12, 12, 8]);
  assert.deepEqual(batches.flat(), Array.from({ length: 44 }, (_, index) => index));
});

test("aggregates target coverage and weights visual scores by actual video duration", () => {
  const suite = {
    evaluationCatalog: [{ targetId: "target-001" }, { targetId: "target-002" }]
  };
  const selectionReport = {
    summary: { sourceTraces: 4 },
    coverage: [
      { targetId: "target-001", status: "covered" },
      { targetId: "target-002", status: "covered" },
      { targetId: "target-003", status: "ignored_uncovered" },
      { targetId: "target-004", status: "excluded", reason: "unsupported" }
    ]
  };
  const results = [
    {
      traceIndex: 1,
      traceName: "short",
      videoPath: "/tmp/short.mp4",
      videoDurationMs: 1000,
      targetResults: [{ targetId: "target-001", status: "pass", evidence: "shown" }],
      visualQuality: { dimensions: dimensions(10), overallScore: 10 },
      summary: "short"
    },
    {
      traceIndex: 2,
      traceName: "long",
      videoPath: "/tmp/long.mp4",
      videoDurationMs: 3000,
      targetResults: [{ targetId: "target-002", status: "fail", evidence: "missing" }],
      visualQuality: { dimensions: dimensions(6), overallScore: 6 },
      summary: "long"
    }
  ];
  const report = aggregateFinalSuiteJudgments({ suite, selectionReport, results });
  assert.equal(report.summary.vlmPassedTargets, 1);
  assert.equal(report.summary.vlmFailedTargets, 1);
  assert.equal(report.summary.ignoredUncoveredTargets, 1);
  assert.equal(report.summary.excludedTargets, 1);
  assert.equal(report.summary.durationWeightedVisualScore, 7);
  assert.equal(report.summary.achievedOfAllSourceTargets, 0.25);
});
