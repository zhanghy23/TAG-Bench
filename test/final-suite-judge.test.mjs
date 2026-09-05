import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  aggregateFinalSuiteJudgments,
  aggregateVideoVisualQuality,
  buildSubmissionTranscodeArgs,
  collectImageReviewTargets,
  enrichTargetsWithTriggerTimings,
  getSubmissionTranscodeProfiles,
  judgeFinalTraceSuite,
  mergeVideoAndImageReviewResults,
  splitIntoBatches,
  validateFinalSuiteJudgeResult,
  validateVideoVisualQuality
} from "../src/final-suite-judge.mjs";
import { validateImageReviewModel } from "../src/image-final-suite-judge.mjs";

test("image review accepts any explicitly configured model", () => {
  assert.equal(validateImageReviewModel("gpt-5.6-sol"), "gpt-5.6-sol");
  assert.equal(validateImageReviewModel("seed-2.0-pro"), "seed-2.0-pro");
  assert.equal(
    validateImageReviewModel("router/custom-vision-model"),
    "router/custom-vision-model"
  );
  assert.throws(
    () => validateImageReviewModel("  "),
    /requires a configured model/
  );
});

test("hybrid prompts use full video first and exact-PTS images only for review", async () => {
  const [videoPrompt, imagePrompt, visualQualityRubric] = await Promise.all([
    readFile(new URL("../prompts/final-suite-judge.system.md", import.meta.url), "utf8"),
    readFile(new URL("../prompts/final-suite-image-review.system.md", import.meta.url), "utf8"),
    readFile(new URL("../rubrics/final-video-visual-quality.md", import.meta.url), "utf8")
  ]);
  assert.match(videoPrompt, /one MP4 gameplay replay/);
  assert.match(videoPrompt, /approximateVideoTimeSeconds/);
  assert.match(imagePrompt, /primary full-video judge did not find sufficient evidence/);
  assert.match(imagePrompt, /actual decoded video presentation timestamp/);
  assert.match(imagePrompt, /Never infer time from image index/);
  assert.match(imagePrompt, /extracted after replay completed/);
  assert.match(imagePrompt, /evidenceFrameIndices/);
  assert.match(videoPrompt, /visualQualityAssessment\.required/);
  assert.match(videoPrompt, /technicalPresentation/);
  assert.match(videoPrompt, /renderingStyle/);
  assert.match(visualQualityRubric, /Technical presentation and visual integrity/);
  assert.match(visualQualityRubric, /Rendering style and aesthetic execution/);
  assert.match(visualQualityRubric, /any integer from `0` to\s*`50`/);
  assert.match(visualQualityRubric, /Do not quantize scores to\s*multiples of 10/);
  assert.doesNotMatch(visualQualityRubric, /exactly one of/);
});

test("reviews only targets that failed across all primary-video judgments", () => {
  const targetIdsByTrace = collectImageReviewTargets({
    targets: { failedTargetIds: ["target-001"] }
  }, [{
    traceName: "trace-a",
    targetResults: [
      { targetId: "target-001", status: "fail" },
      { targetId: "target-002", status: "fail" }
    ]
  }, {
    traceName: "trace-b",
    targetResults: [
      { targetId: "target-001", status: "fail" },
      { targetId: "target-002", status: "pass" }
    ]
  }]);

  assert.deepEqual(targetIdsByTrace, {
    "trace-a": ["target-001"],
    "trace-b": ["target-001"]
  });
});

test("hybrid verdict passes when either video or failed-target image review passes", () => {
  const merged = mergeVideoAndImageReviewResults([{
    traceIndex: 1,
    traceName: "trace-a",
    videoPath: "/tmp/a.mp4",
    summary: "video summary",
    targetResults: [
      {
        targetId: "target-001", status: "fail", startMs: 100, endMs: 300,
        evidence: "video missed it", confidence: 0.7
      },
      {
        targetId: "target-002", status: "pass", startMs: 0, endMs: 100,
        evidence: "video shows it", confidence: 0.9
      }
    ]
  }], [{
    traceName: "trace-a",
    targetResults: [{
      targetId: "target-001", status: "pass", startMs: 180, endMs: 220,
      evidenceFrameIndices: [4], evidenceFrameTimesMs: [200],
      evidence: "dense image shows it", confidence: 0.95
    }]
  }], { requestedTargetIds: new Set(["target-001"]) });

  assert.equal(merged[0].targetResults[0].status, "pass");
  assert.equal(merged[0].targetResults[0].decisionSource, "image_review");
  assert.equal(merged[0].targetResults[0].primaryVideoJudgment.status, "fail");
  assert.equal(merged[0].targetResults[0].imageReviewJudgment.status, "pass");
  assert.equal(merged[0].targetResults[1].status, "pass");
  assert.equal(merged[0].targetResults[1].decisionSource, "primary_video");
});

test("maps a passed probe timestamp through the exact replay timing sidecar", () => {
  const [target] = enrichTargetsWithTriggerTimings(
    [{
      targetId: "target-031",
      probeId: "031:triple-shot-fire",
      verificationMode: "source_probe",
      recommendedObservationMs: 1500
    }],
    {
      trace: { target: { startDelayMs: 500 }, timing: { postTriggerObservationMs: 3000 } },
      durationMs: 6120,
      replayTiming: {
        version: 1,
        complete: true,
        clock: "browser_virtual_to_recording_wall",
        video: { durationMs: 6120, frameDurationMs: 16.667 },
        samples: [
          { pageVirtualMs: 0, videoWallMs: 1000, reason: "replay_ready" },
          { pageVirtualMs: 208, videoWallMs: 3200, reason: "probe_frame" },
          { pageVirtualMs: 2208, videoWallMs: 6000, reason: "observation_end" }
        ]
      },
      verification: {
        passedProbeIds: ["031:triple-shot-fire"],
        results: [{
          probeResults: [{
            probeId: "031:triple-shot-fire",
            status: "passed",
            evaluation: { matchedObservation: { sequence: 326, atMs: 208, value: true } }
          }]
        }]
      }
    }
  );

  assert.deepEqual(target.triggerTiming, {
    status: "confirmed",
    probeId: "031:triple-shot-fire",
    recordedProbeTimeMs: 208,
    approximateVideoTimeMs: 3200,
    approximateVideoTimeSeconds: 3.2,
    attentionWindowMs: [1000, 5300],
    attentionWindowSeconds: [1, 5.3],
    toleranceMs: 80,
    basis: "matched_observation",
    mapping: "recorded_piecewise",
    mappingVersion: 1
  });
});

test("does not invent a timing hint for a legacy replay without a sidecar", () => {
  const [target] = enrichTargetsWithTriggerTimings(
    [{ targetId: "target-031", probeId: "031:triple-shot-fire" }],
    {
      trace: { target: { startDelayMs: 500 } },
      durationMs: 6120,
      verification: {
        passedProbeIds: ["031:triple-shot-fire"],
        results: [{
          probeResults: [{
            probeId: "031:triple-shot-fire",
            status: "passed",
            evaluation: { matchedObservation: { atMs: 208 } }
          }]
        }]
      }
    }
  );

  assert.equal("triggerTiming" in target, false);
});

test("omits timing hints for failed probes and visual fallback targets", () => {
  const targets = enrichTargetsWithTriggerTimings(
    [
      { targetId: "target-001", probeId: "001:failed", verificationMode: "source_probe" },
      { targetId: "target-002", probeId: "002:visual", verificationMode: "visual_fallback" }
    ],
    {
      trace: { target: { startDelayMs: 250 } },
      durationMs: 2000,
      verification: {
        passedProbeIds: [],
        results: [{
          probeResults: [{
            probeId: "001:failed",
            status: "failed",
            evaluation: { matchedObservation: null }
          }, {
            probeId: "002:visual",
            status: "passed",
            evaluation: { matchedObservation: { atMs: 100 } }
          }]
        }]
      }
    }
  );

  assert.equal("triggerTiming" in targets[0], false);
  assert.equal("triggerTiming" in targets[1], false);
});

test("submission transcode preserves an optional audio stream", () => {
  const args = buildSubmissionTranscodeArgs("input.webm", "output.mp4");
  const optionalAudioMap = args.indexOf("0:a?");

  assert.notEqual(optionalAudioMap, -1);
  assert.equal(args.includes("-an"), false);
  assert.equal(args.includes("aac"), true);
});

test("submission transcode preserves native resolution and frame rate first", () => {
  const args = buildSubmissionTranscodeArgs("input.webm", "output.mp4");
  const videoFilter = args[args.indexOf("-vf") + 1];

  assert.equal(videoFilter, "pad=ceil(iw/2)*2:ceil(ih/2)*2");
  assert.equal(videoFilter.includes("scale="), false);
  assert.equal(videoFilter.includes("fps="), false);
  assert.equal(args[args.indexOf("-crf") + 1], "23");
});

test("submission transcode applies explicit fallback limits", () => {
  const args = buildSubmissionTranscodeArgs(
    "input.webm",
    "output.mp4",
    { name: "fallback", crf: 30, maxWidth: 960, maxFps: 18 }
  );
  const videoFilter = args[args.indexOf("-vf") + 1];

  assert.equal(
    videoFilter,
    "scale='trunc(min(iw\\,960)/2)*2':-2,pad=ceil(iw/2)*2:ceil(ih/2)*2,fps=18"
  );
  assert.equal(args[args.indexOf("-crf") + 1], "30");
});

test("submission transcode fallback ladder lowers parameters gradually", () => {
  assert.deepEqual(getSubmissionTranscodeProfiles(), [
    { name: "native-quality", crf: 23, maxWidth: null, maxFps: null },
    { name: "native-compact", crf: 30, maxWidth: null, maxFps: null },
    { name: "width-960", crf: 30, maxWidth: 960, maxFps: null },
    { name: "width-960-fps-18", crf: 30, maxWidth: 960, maxFps: 18 },
    { name: "width-640-fps-12", crf: 30, maxWidth: 640, maxFps: 12 }
  ]);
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

test("requires and validates one fine-grained visual-quality rating when requested", () => {
  const result = {
    version: 1,
    targetResults: [],
    visualQuality: {
      rubricVersion: 2,
      technicalPresentation: { score: 47, evidence: "clean and fluid" },
      renderingStyle: { score: 36, evidence: "coherent with minor generic areas" },
      totalScore: 83
    },
    summary: "visual-only replay assessment"
  };
  assert.equal(
    validateFinalSuiteJudgeResult(result, [], { requireVisualQuality: true }),
    result
  );
  assert.equal(validateVideoVisualQuality(result.visualQuality), result.visualQuality);
  assert.throws(
    () => validateFinalSuiteJudgeResult(
      { version: 1, targetResults: [], summary: "missing visual score" },
      [],
      { requireVisualQuality: true }
    ),
    /visualQuality is required/
  );
  assert.equal(validateVideoVisualQuality({
    ...result.visualQuality,
    technicalPresentation: { score: 35, evidence: "valid intermediate score" },
    totalScore: 71
  }).technicalPresentation.score, 35);
  for (const score of [-1, 35.5, 51]) {
    assert.throws(
      () => validateVideoVisualQuality({
        ...result.visualQuality,
        technicalPresentation: { score, evidence: "invalid score" },
        totalScore: score + 36
      }),
      /must be an integer in 0\.\.50/
    );
  }
  assert.throws(
    () => validateVideoVisualQuality({ ...result.visualQuality, totalScore: 80 }),
    /must equal the two dimension scores/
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

test("averages one visual-quality rating per replay without weighting by targets", () => {
  const visualA = {
    rubricVersion: 2,
    technicalPresentation: { score: 47, evidence: "clean" },
    renderingStyle: { score: 36, evidence: "coherent" },
    totalScore: 83
  };
  const visualB = {
    rubricVersion: 2,
    technicalPresentation: { score: 22, evidence: "frequent clipping" },
    renderingStyle: { score: 31, evidence: "serviceable" },
    totalScore: 53
  };
  const results = [{
    traceIndex: 1,
    traceName: "many-targets",
    videoPath: "/tmp/a.mp4",
    videoDurationMs: 1000,
    targetResults: [{ targetId: "target-001", status: "pass", evidence: "shown" }],
    visualQuality: visualA,
    summary: "first"
  }, {
    traceIndex: 2,
    traceName: "no-targets",
    videoPath: "/tmp/b.mp4",
    videoDurationMs: 1000,
    targetResults: [],
    visualQuality: visualB,
    summary: "second"
  }];
  assert.deepEqual(aggregateVideoVisualQuality(results), {
    version: 1,
    rubricVersion: 2,
    aggregation: "unweighted_mean_across_judged_replay_videos",
    videosScored: 2,
    maximumScore: 100,
    technicalPresentationAverage: 34.5,
    renderingStyleAverage: 33.5,
    score: 68
  });

  const report = aggregateFinalSuiteJudgments({
    suite: { evaluationCatalog: [{ targetId: "target-001" }] },
    selectionReport: { coverage: [{ targetId: "target-001", status: "covered" }] },
    results
  });
  assert.equal(report.summary.visualQualityScore, 68);
  assert.equal(report.score.visualQuality, 68);
  assert.equal(report.visualQuality.score, 68);
  assert.deepEqual(report.videos.map((video) => video.visualQualityScore), [83, 53]);
});

test("rejects partial visual-quality coverage across replay videos", () => {
  assert.throws(
    () => aggregateVideoVisualQuality([{
      visualQuality: {
        rubricVersion: 2,
        technicalPresentation: { score: 50, evidence: "clean" },
        renderingStyle: { score: 50, evidence: "polished" },
        totalScore: 100
      }
    }, {}]),
    /must be present for every judged replay video/
  );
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

test("finishes a zero-video suite at base score zero while preserving dynamic targets", async () => {
  const runDir = await mkdtemp(join(tmpdir(), "final-suite-zero-coverage-"));
  try {
    const report = await judgeFinalTraceSuite({
      profile: { model: "unused-zero-coverage-judge" },
      suite: {
        version: 2,
        name: "zero-coverage-final-suite",
        traces: [],
        evaluationCatalog: []
      },
      selectionReport: {
        status: "completed",
        selected: [],
        coverage: [
          { targetId: "target-001", status: "ignored_uncovered" },
          {
            targetId: "target-002",
            status: "excluded",
            verificationMode: "composite_required"
          },
          {
            targetId: "target-003",
            status: "replay_trace_issue",
            failureClassification: {
              classification: "replay_trace_issue",
              reason: "the trigger could not be replayed reliably"
            }
          },
          {
            targetId: "target-004",
            status: "code_issue",
            failureClassification: {
              classification: "code_issue",
              reason: "the behavior is absent from the candidate"
            }
          }
        ]
      },
      videoDir: join(runDir, "videos"),
      runDir
    });

    assert.equal(report.status, "completed");
    assert.equal(report.score.display, "0.00 (+50.00)");
    assert.equal(report.score.passed, 0);
    assert.equal(report.score.dynamic, 2);
    assert.equal(report.score.denominator, 4);
    assert.deepEqual(report.targets.dynamicTargetIds, ["target-002", "target-003"]);
    assert.deepEqual(report.targets.failedTargetIds, ["target-001", "target-004"]);
    assert.deepEqual(report.videos, []);
    assert.equal("visualQuality" in report, false);
  } finally {
    await rm(runDir, { recursive: true, force: true });
  }
});

test("scores visuals independently while zero probe coverage keeps the functional base at zero", () => {
  const report = aggregateFinalSuiteJudgments({
    suite: { evaluationCatalog: [] },
    selectionReport: {
      selected: [{
        outputTraceName: "visual-only",
        verificationMode: "visual_only"
      }],
      coverage: [
        { targetId: "target-001", status: "ignored_uncovered" },
        {
          targetId: "target-002",
          status: "excluded",
          verificationMode: "composite_required"
        }
      ]
    },
    results: [{
      traceIndex: 1,
      traceName: "visual-only",
      videoPath: "/tmp/visual-only.mp4",
      videoDurationMs: 2000,
      targetResults: [],
      visualQuality: {
        rubricVersion: 2,
        technicalPresentation: { score: 44, evidence: "stable presentation" },
        renderingStyle: { score: 40, evidence: "coherent rendering" },
        totalScore: 84
      },
      summary: "visual-only replay"
    }]
  });

  assert.equal(report.score.display, "0.00 (+50.00)");
  assert.equal(report.score.visualQuality, 84);
  assert.equal(report.visualQuality.videosScored, 1);
  assert.deepEqual(report.targets.failedTargetIds, ["target-001"]);
  assert.deepEqual(report.targets.dynamicTargetIds, ["target-002"]);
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
