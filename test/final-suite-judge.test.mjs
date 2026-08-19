import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  aggregateFinalSuiteJudgments,
  buildSubmissionTranscodeArgs,
  splitIntoBatches,
  validateFinalSuiteJudgeResult
} from "../src/final-suite-judge.mjs";

test("final judge prompt treats every trigger condition as already reached", async () => {
  const prompt = await readFile(
    new URL("../prompts/final-suite-judge.system.md", import.meta.url),
    "utf8"
  );
  assert.match(prompt, /Treat trigger-condition entry as authoritative and satisfied by default/);
  assert.match(prompt, /Never re-evaluate the condition from the video/);
  assert.match(prompt, /judge only the listed expected visual effect/i);
});

test("submission transcode preserves an optional audio stream", () => {
  const args = buildSubmissionTranscodeArgs("input.webm", "output.mp4");
  const optionalAudioMap = args.indexOf("0:a?");

  assert.notEqual(optionalAudioMap, -1);
  assert.equal(args.includes("-an"), false);
  assert.equal(args.includes("aac"), true);
});

test("submission transcode pads scaled video to even dimensions", () => {
  const args = buildSubmissionTranscodeArgs("input.webm", "output.mp4");
  const videoFilter = args[args.indexOf("-vf") + 1];

  assert.equal(
    videoFilter,
    "scale=640:-2:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2,fps=12"
  );
});

test("validates complete binary target decisions", () => {
  const result = {
    version: 1,
    targetResults: [
      { targetId: "target-001", status: "pass", startMs: 0, endMs: 1000, evidence: "shown", confidence: 0.9 },
      { targetId: "target-002", status: "fail", startMs: 0, endMs: 1000, evidence: "not shown", confidence: 0.7 }
    ],
    summary: "one pass and one fail"
  };
  assert.equal(validateFinalSuiteJudgeResult(result, ["target-001", "target-002"]), result);
  assert.throws(
    () => validateFinalSuiteJudgeResult({ ...result, targetResults: result.targetResults.slice(0, 1) }, ["target-001", "target-002"]),
    /omitted target-002/
  );
});

test("splits one video's targets into bounded sequential API calls", () => {
  const batches = splitIntoBatches(Array.from({ length: 44 }, (_, index) => index), 12);
  assert.deepEqual(batches.map((batch) => batch.length), [12, 12, 12, 8]);
  assert.deepEqual(batches.flat(), Array.from({ length: 44 }, (_, index) => index));
});

test("aggregates repeated target judgments with cross-video OR", () => {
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
      targetResults: [
        { targetId: "target-001", status: "fail", evidence: "not yet shown" },
        { targetId: "target-002", status: "fail", evidence: "missing" }
      ],
      summary: "short"
    },
    {
      traceIndex: 2,
      traceName: "long",
      videoPath: "/tmp/long.mp4",
      videoDurationMs: 3000,
      targetResults: [{ targetId: "target-001", status: "pass", evidence: "shown later" }],
      summary: "long"
    }
  ];
  const report = aggregateFinalSuiteJudgments({ suite, selectionReport, results });
  assert.equal(report.summary.vlmPassedTargets, 1);
  assert.equal(report.summary.vlmFailedTargets, 1);
  assert.equal(report.summary.ignoredUncoveredTargets, 1);
  assert.equal(report.summary.excludedTargets, 1);
  assert.equal(report.summary.passRateScore, 25);
  assert.equal(report.summary.displayScore, "25.00 (+0.00)");
  assert.equal(report.summary.achievedOfAllSourceTargets, 0.25);
  assert.equal(
    report.targets.results.find((item) => item.targetId === "target-001").judgmentCount,
    2
  );
  assert.equal("visualQuality" in report, false);
});

test("records skipped requirements as failures without a VLM call", () => {
  const report = aggregateFinalSuiteJudgments({
    suite: { evaluationCatalog: [] },
    selectionReport: {
      summary: { sourceTraces: 1 },
      coverage: [{
        targetId: "target-001",
        status: "skip_unmet",
        reason: "candidate source omits the mechanic"
      }]
    },
    results: []
  });

  assert.equal(report.summary.vlmEvaluatedTargets, 0);
  assert.equal(report.summary.directlyUnmetTargets, 1);
  assert.equal(report.summary.failedTargets, 1);
  assert.deepEqual(report.targets.failedTargetIds, ["target-001"]);
  assert.equal(report.targets.results[0].verificationMode, "skip");
  assert.equal(report.videos.length, 0);
});

test("reports composite and replay/trace issues as a deduplicated dynamic score", () => {
  const report = aggregateFinalSuiteJudgments({
    suite: { evaluationCatalog: [{ targetId: "target-001" }, { targetId: "target-005" }] },
    selectionReport: {
      coverage: [
        { targetId: "target-001", status: "covered" },
        { targetId: "target-002", status: "excluded", verificationMode: "composite_required" },
        {
          targetId: "target-003",
          status: "replay_trace_issue",
          failureClassification: { classification: "replay_trace_issue", reason: "timing failed" }
        },
        {
          targetId: "target-004",
          status: "code_issue",
          failureClassification: { classification: "code_issue", reason: "source omits state" }
        },
        { targetId: "target-005", status: "covered" }
      ]
    },
    results: [{
      traceIndex: 1,
      traceName: "video",
      videoPath: "/tmp/video.mp4",
      videoDurationMs: 1000,
      targetResults: [
        { targetId: "target-001", status: "pass", evidence: "shown" },
        { targetId: "target-005", status: "fail", evidence: "missing" }
      ],
      summary: "one effect shown"
    }]
  });

  assert.deepEqual(report.targets.passedTargetIds, ["target-001"]);
  assert.deepEqual(report.targets.dynamicTargetIds, ["target-002", "target-003"]);
  assert.deepEqual(report.targets.failedTargetIds, ["target-004", "target-005"]);
  assert.equal(report.summary.passRateScore, 20);
  assert.equal(report.summary.dynamicScore, 40);
  assert.equal(report.summary.potentialScore, 60);
  assert.equal(report.summary.displayScore, "20.00 (+40.00)");
});

test("keeps the 91-target base and dynamic scores to two decimals", () => {
  const ids = Array.from(
    { length: 91 },
    (_, index) => `target-${String(index + 1).padStart(3, "0")}`
  );
  const evaluated = ids.slice(0, 60);
  const coverage = ids.map((targetId) => ({ targetId, status: "ignored_uncovered" }));
  coverage[60] = {
    targetId: ids[60],
    status: "excluded",
    verificationMode: "composite_required"
  };
  coverage[61] = {
    targetId: ids[61],
    status: "replay_trace_issue",
    failureClassification: { classification: "replay_trace_issue" }
  };
  for (let index = 0; index < evaluated.length; index++) {
    coverage[index].status = "covered";
  }
  const report = aggregateFinalSuiteJudgments({
    suite: { evaluationCatalog: evaluated.map((targetId) => ({ targetId })) },
    selectionReport: { coverage },
    results: [{
      traceIndex: 1,
      traceName: "coverage-video",
      videoPath: "/tmp/coverage.mp4",
      videoDurationMs: 1000,
      targetResults: evaluated.map((targetId) => ({
        targetId,
        status: "pass",
        evidence: "shown"
      })),
      summary: "all assigned effects shown"
    }]
  });

  assert.equal(report.summary.passRateScore, 65.93);
  assert.equal(report.summary.dynamicScore, 2.2);
  assert.equal(report.summary.potentialScore, 68.13);
  assert.equal(report.summary.displayScore, "65.93 (+2.20)");
});
