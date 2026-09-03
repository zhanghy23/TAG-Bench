import { access, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { readJson, writeJson } from "./files.mjs";
import { prepareGameRoot } from "./game-preparer.mjs";
import { rankTraceSuite } from "./trace-ranking.mjs";
import { repairFailedTraces } from "./trace-repair.mjs";
import { closeStaticServer, startStaticServer } from "./static-server.mjs";
import { verifyTriggerSuite } from "./trigger-verifier.mjs";

const STRATEGY = "difficulty-first-adaptive-probe-coverage";

export function createAdaptiveSelectionPlan(suite, instrumentation, {
  includeVisualFallback = false
} = {}) {
  validateAlignedInputs(suite, instrumentation);
  const ranking = rankTraceSuite(suite);
  const probeCatalog = [];
  const excluded = [];
  const probeIds = new Set();

  for (const [index, trace] of suite.traces.entries()) {
    const traceNumber = index + 1;
    const scenario = suite.scenarios?.[index] || null;
    const triggerSpec = suite.triggerSpecs[index];
    const probePlan = suite.probePlans?.[index] || null;
    const entry = instrumentation.entries[index];
    const targetId =
      scenario?.targetId ||
      triggerSpec?.targetId ||
      trace.coverage?.[0] ||
      null;
    const common = {
      originalIndex: index,
      originalTraceNumber: traceNumber,
      traceName: trace.name,
      probeId: entry?.probeId || null,
      targetId,
      scenario,
      verificationMode: probeDisposition(probePlan, entry)
    };

    const verificationMode = probeDisposition(probePlan, entry);
    const isVisualFallback = verificationMode === "visual_fallback";
    if (entry.status !== "instrumented" &&
        !(includeVisualFallback && isVisualFallback)) {
      excluded.push({
        ...common,
        status: probeDisposition(probePlan, entry),
        reason: entry.reason || probePlan?.reason || "probe was not instrumented",
        requirementSatisfied:
          ["skip", "requirement_missing"].includes(probePlan?.status) ? false : null,
        visualProbe: probePlan?.status === "visual_fallback"
          ? structuredClone(probePlan.visualProbe)
          : null,
        implementationEvidence: Array.isArray(probePlan?.implementationEvidence)
          ? structuredClone(probePlan.implementationEvidence)
          : []
      });
      continue;
    }
    const probeId = isVisualFallback
      ? visualProbeIdFor(targetId)
      : entry.probeId;
    if (!probeId) {
      throw new Error(`instrumentation entry ${traceNumber} is missing probeId`);
    }
    if (probeIds.has(probeId)) {
      throw new Error(`duplicate evaluation id ${JSON.stringify(probeId)}`);
    }
    if (!isVisualFallback && !triggerSpec?.probeAssertion) {
      throw new Error(`trace ${traceNumber} does not have a probe assertion`);
    }
    if (isVisualFallback && !probePlan?.visualProbe?.triggerQuestion) {
      throw new Error(`trace ${traceNumber} visual fallback is missing triggerQuestion`);
    }
    probeIds.add(probeId);
    probeCatalog.push({
      ...common,
      probeId,
      verificationMode,
      assertion: isVisualFallback ? null : triggerSpec.probeAssertion,
      visualProbe: isVisualFallback
        ? structuredClone(probePlan.visualProbe)
        : null
    });
  }

  const probeByTraceNumber = new Map(
    probeCatalog.map((item) => [item.originalTraceNumber, item])
  );
  const eligibleRanking = ranking.ranking
    .filter((item) => probeByTraceNumber.has(item.originalTraceNumber))
    .map((item, index) => ({
      eligibleRank: index + 1,
      ...item,
      probeId: probeByTraceNumber.get(item.originalTraceNumber).probeId,
      targetId: probeByTraceNumber.get(item.originalTraceNumber).targetId
    }));

  return {
    version: 1,
    strategy: STRATEGY,
    ranking,
    summary: {
      sourceTraces: suite.traces.length,
      instrumentedProbes: probeCatalog.length,
      excludedTraces: excluded.length,
      visualFallbackTraces:
        probeCatalog.filter(
          (item) => item.verificationMode === "visual_fallback"
        ).length +
        excluded.filter((item) => item.status === "visual_fallback").length,
      unmetRequirementTraces: excluded.filter(
        (item) => ["skip", "requirement_missing"].includes(item.status)
      ).length
    },
    eligibleRanking,
    probeCatalog,
    excluded
  };
}

function visualProbeIdFor(targetId) {
  if (typeof targetId !== "string" || !targetId) {
    throw new Error("visual fallback requires a targetId");
  }
  return `visual:${targetId}`;
}

export async function runAdaptiveTraceSelection({
  profile,
  sourceRoot,
  suite,
  instrumentation,
  runtimeRoot,
  url,
  path = "/index.html",
  port = 0,
  autoBuild = true,
  headed = false,
  outputDir,
  maxRounds,
  resume = false,
  verifySuite = verifyTriggerSuite,
  repairTraces = repairFailedTraces
}) {
  const root = resolve(outputDir);
  const paths = {
    ranking: join(root, "trace-ranking.json"),
    report: join(root, "selection-report.json"),
    workingSuite: join(root, "working-trace-suite.json"),
    selectedSuite: join(root, "selected-trace-suite.json"),
    selectedInstrumentation: join(root, "selected-instrumentation.json")
  };
  await mkdir(root, { recursive: true });

  const plan = createAdaptiveSelectionPlan(suite, instrumentation);
  const probeById = new Map(plan.probeCatalog.map((item) => [item.probeId, item]));
  let workingSuite;
  let coveredProbeIds;
  let coverageOwner;
  let selected;
  let report;

  if (resume) {
    if (!(await exists(paths.report)) || !(await exists(paths.workingSuite))) {
      throw new Error(
        `cannot resume selection without ${paths.report} and ${paths.workingSuite}`
      );
    }
    report = await readJson(paths.report);
    workingSuite = await readJson(paths.workingSuite);
    validateResumeState({ report, workingSuite, plan, suite });
    const retryableIterations = report.iterations.filter(
      isRetryableErrorIteration
    );
    if (retryableIterations.length > 0) {
      const retryScheduledAt = new Date().toISOString();
      report.retryHistory = [
        ...(report.retryHistory || []),
        ...retryableIterations.map((item) => ({
          ...item,
          retryScheduledAt
        }))
      ];
      report.iterations = report.iterations.filter(
        (item) => !isRetryableErrorIteration(item)
      );
      console.log(
        `[select-traces] retrying ${retryableIterations.length} trace(s) ` +
        "whose repair ended with an execution error"
      );
    }
    selected = report.selected.map((item) => ({ ...item }));
    coveredProbeIds = new Set(
      report.coverage
        .filter((item) => item.status === "covered")
        .map((item) => item.probeId)
    );
    coverageOwner = new Map(
      report.coverage
        .filter((item) => item.status === "covered")
        .map((item) => [item.probeId, item.selectedByOriginalTraceNumber])
    );
    report.status = "running";
    report.resumedAt = new Date().toISOString();
    report.artifacts = paths;
    delete report.completedAt;
    delete report.failedAt;
    delete report.error;
    updateReportViews({
      report,
      plan,
      selected,
      coveredProbeIds,
      coverageOwner
    });
    await Promise.all([
      writeJson(paths.ranking, plan),
      writeJson(paths.report, report)
    ]);
  } else {
    if (await exists(paths.report)) {
      throw new Error(
        `selection report already exists at ${paths.report}; use --resume or a new --run-dir`
      );
    }
    workingSuite = structuredClone(suite);
    coveredProbeIds = new Set();
    coverageOwner = new Map();
    selected = [];
    report = {
      version: 1,
      strategy: STRATEGY,
      status: "running",
      startedAt: new Date().toISOString(),
      sourceSuiteName: suite.name || null,
      sourceTraceCount: suite.traces.length,
      instrumentedProbeCount: plan.probeCatalog.length,
      excluded: plan.excluded,
      iterations: [],
      selected: [],
      coverage: [],
      summary: progressSummary({
        plan,
        reportIterations: [],
        selected: [],
        coveredProbeIds
      }),
      artifacts: paths
    };
    await Promise.all([
      writeJson(paths.ranking, plan),
      writeJson(paths.workingSuite, workingSuite),
      writeJson(paths.report, report)
    ]);
  }

  const processedTraceNumbers = new Set(
    report.iterations.map((item) => item.originalTraceNumber)
  );
  let preparedRuntimeRoot =
    runtimeRoot ||
    (resume ? report.runtimeRoot : null) ||
    instrumentation.instrumentedRoot ||
    null;
  let targetUrl = url || null;
  let server;

  try {
    if (!targetUrl) {
      if (!preparedRuntimeRoot) {
        throw new Error("instrumented runtime root is required");
      }
      const prepared = await prepareGameRoot({
        root: preparedRuntimeRoot,
        path,
        autoBuild
      });
      preparedRuntimeRoot = prepared.runtimeRoot;
      server = await startStaticServer(preparedRuntimeRoot, Number(port || 0));
      const urlPath = path.startsWith("/") ? path : `/${path}`;
      targetUrl = `${server.origin}${urlPath}`;
    }
    report.runtimeRoot = preparedRuntimeRoot ? resolve(preparedRuntimeRoot) : null;
    report.url = targetUrl;
    await writeJson(paths.report, report);

    for (const ranked of plan.eligibleRanking) {
      if (processedTraceNumbers.has(ranked.originalTraceNumber)) continue;
      const probe = probeById.get(ranked.probeId);
      const traceNumber = ranked.originalTraceNumber;
      const trace = workingSuite.traces[probe.originalIndex];
      const iterationNumber = report.iterations.length + 1;

      if (coveredProbeIds.has(probe.probeId)) {
        const ownerTraceNumber = coverageOwner.get(probe.probeId);
        const owner = selected.find(
          (item) => item.originalTraceNumber === ownerTraceNumber
        );
        report.iterations.push({
          iteration: iterationNumber,
          eligibleRank: ranked.eligibleRank,
          originalRank: ranked.rank,
          originalTraceNumber: traceNumber,
          traceName: trace.name,
          probeId: probe.probeId,
          targetId: probe.targetId,
          difficultyScore: ranked.difficultyScore,
          status: "covered_without_replay",
          replayed: false,
          coveredByOriginalTraceNumber: ownerTraceNumber,
          coveredByTraceName: owner?.traceName || null
        });
        console.log(
          `[select-traces] skip rank ${ranked.eligibleRank}/${plan.eligibleRanking.length} ` +
          `trace ${traceNumber} ${trace.name}: probe already covered by trace ${ownerTraceNumber}`
        );
        await checkpoint({
          report,
          paths,
          workingSuite,
          plan,
          selected,
          coveredProbeIds,
          coverageOwner
        });
        continue;
      }

      const stem =
        `rank-${pad(ranked.eligibleRank, plan.eligibleRanking.length)}-` +
        `trace-${pad(traceNumber, suite.traces.length)}-${safeName(trace.name)}`;
      const iterationDir = join(root, "iterations", stem);
      const replayArtifactsDir = join(iterationDir, "replay-artifacts");
      await mkdir(replayArtifactsDir, { recursive: true });
      console.log(
        `[select-traces] replay rank ${ranked.eligibleRank}/${plan.eligibleRanking.length} ` +
        `trace ${traceNumber} ${trace.name}`
      );
      const initialVerification = await verifySuite({
        suite: workingSuite,
        instrumentation,
        url: targetUrl,
        path,
        port: 0,
        autoBuild: false,
        headed,
        outputDir: replayArtifactsDir,
        traceNumbers: [traceNumber]
      });
      const initialVerificationPath = join(iterationDir, "verification.json");
      await writeJson(initialVerificationPath, initialVerification);
      const initialResult = selectedVerificationResult(
        initialVerification,
        probe,
        trace
      );
      let finalResult = initialResult;
      let finalVerificationPath = initialVerificationPath;
      let repaired = false;
      let repair = null;

      if (!ownProbePassed(initialResult, probe.probeId)) {
        console.log(
          `[select-traces] repair trace ${traceNumber} ${trace.name}: ${initialResult.reason}`
        );
        const repairDir = join(iterationDir, "repair");
        const repairOutput = await repairTraces({
          profile,
          sourceRoot,
          suite: workingSuite,
          verification: compactRepairVerification(
            initialVerification,
            initialResult
          ),
          instrumentation,
          runtimeRoot: preparedRuntimeRoot,
          path,
          port: 0,
          autoBuild: false,
          outputDir: repairDir,
          maxRounds,
          traceNumbers: [traceNumber]
        });
        const repairResult = repairOutput.report.results.find(
          (item) =>
            item.traceNumber === traceNumber ||
            item.traceName === trace.name
        ) || null;
        repair = {
          status: repairResult?.status || "missing_result",
          resolution: repairResult?.resolution || repairResult?.error || null,
          reportPath: repairOutput.reportPath || join(repairDir, "repair-report.json"),
          rounds: repairResult?.rounds?.length || 0
        };

        if (repairResult?.status === "completed") {
          assertRepairedSuite(repairOutput.traceSuite, workingSuite, traceNumber);
          workingSuite.traces[probe.originalIndex] = structuredClone(
            repairOutput.traceSuite.traces[probe.originalIndex]
          );
          repaired = true;
          await writeJson(paths.workingSuite, workingSuite);

          const postRepairArtifactsDir = join(
            iterationDir,
            "post-repair-replay-artifacts"
          );
          await mkdir(postRepairArtifactsDir, { recursive: true });
          const postRepairVerification = await verifySuite({
            suite: workingSuite,
            instrumentation,
            url: targetUrl,
            path,
            port: 0,
            autoBuild: false,
            headed,
            outputDir: postRepairArtifactsDir,
            traceNumbers: [traceNumber]
          });
          finalVerificationPath = join(
            iterationDir,
            "post-repair-verification.json"
          );
          await writeJson(finalVerificationPath, postRepairVerification);
          finalResult = selectedVerificationResult(
            postRepairVerification,
            probe,
            workingSuite.traces[probe.originalIndex]
          );
        }
      }

      const passed = ownProbePassed(finalResult, probe.probeId);
      const passedProbeIds = passed
        ? normalizePassedProbeIds(finalResult.passedProbeIds, probeById)
        : [];
      const newlyCoveredProbeIds = [];
      if (passed) {
        for (const probeId of passedProbeIds) {
          if (coveredProbeIds.has(probeId)) continue;
          coveredProbeIds.add(probeId);
          coverageOwner.set(probeId, traceNumber);
          newlyCoveredProbeIds.push(probeId);
        }
        if (!coveredProbeIds.has(probe.probeId)) {
          throw new Error(
            `trace ${traceNumber} passed but did not cover its own probe ${probe.probeId}`
          );
        }
        selected.push({
          selectionIndex: selected.length,
          originalTraceNumber: traceNumber,
          traceName: trace.name,
          probeId: probe.probeId,
          targetId: probe.targetId,
          eligibleRank: ranked.eligibleRank,
          originalRank: ranked.rank,
          difficultyScore: ranked.difficultyScore,
          replayDurationMs: ranked.replayDurationMs,
          repaired,
          verificationPath: finalVerificationPath
        });
      }

      report.iterations.push({
        iteration: iterationNumber,
        eligibleRank: ranked.eligibleRank,
        originalRank: ranked.rank,
        originalTraceNumber: traceNumber,
        traceName: trace.name,
        probeId: probe.probeId,
        targetId: probe.targetId,
        difficultyScore: ranked.difficultyScore,
        replayDurationMs: ranked.replayDurationMs,
        status: passed ? "selected" : "unresolved",
        replayed: true,
        repaired,
        initialVerificationPath,
        finalVerificationPath,
        repair,
        ownProbe: {
          status: finalResult.status,
          reason: finalResult.reason,
          passed
        },
        observedProbeIds: finalResult.observedProbeIds || [],
        passedProbeIds,
        newlyCoveredProbeIds,
        newlyCoveredTraceNumbers: newlyCoveredProbeIds.map(
          (probeId) => probeById.get(probeId).originalTraceNumber
        )
      });
      console.log(
        passed
          ? `[select-traces] selected trace ${traceNumber}; newly covered ` +
            `${newlyCoveredProbeIds.length}, total ${coveredProbeIds.size}/${plan.probeCatalog.length}`
          : `[select-traces] unresolved trace ${traceNumber}: ${finalResult.reason}`
      );
      await checkpoint({
        report,
        paths,
        workingSuite,
        plan,
        selected,
        coveredProbeIds,
        coverageOwner
      });
    }

    report.status =
      coveredProbeIds.size === plan.probeCatalog.length
        ? "completed"
        : "completed_with_uncovered";
    report.completedAt = new Date().toISOString();
    updateReportViews({
      report,
      plan,
      selected,
      coveredProbeIds,
      coverageOwner
    });
    const selectedSuite = buildSelectedTraceSuite({
      suite: workingSuite,
      selected: report.selected,
      coverage: report.coverage
    });
    const selectedInstrumentation = buildSelectedInstrumentation({
      instrumentation,
      selected: report.selected
    });
    await Promise.all([
      writeJson(paths.report, report),
      writeJson(paths.workingSuite, workingSuite),
      writeJson(paths.selectedSuite, selectedSuite),
      writeJson(paths.selectedInstrumentation, selectedInstrumentation)
    ]);
    return {
      plan,
      report,
      reportPath: paths.report,
      traceSuite: selectedSuite,
      traceSuitePath: paths.selectedSuite,
      instrumentation: selectedInstrumentation,
      instrumentationPath: paths.selectedInstrumentation,
      workingSuite,
      workingSuitePath: paths.workingSuite
    };
  } catch (error) {
    report.status = "failed";
    report.failedAt = new Date().toISOString();
    report.error = error.message;
    updateReportViews({
      report,
      plan,
      selected,
      coveredProbeIds,
      coverageOwner
    });
    await Promise.all([
      writeJson(paths.report, report),
      writeJson(paths.workingSuite, workingSuite)
    ]);
    throw error;
  } finally {
    await closeStaticServer(server?.server);
  }
}

export function buildSelectedTraceSuite({ suite, selected, coverage }) {
  const selectedIndexes = selected.map((item) => item.originalTraceNumber - 1);
  const targetIdsByOwner = new Map(
    selected.map((item) => [item.originalTraceNumber, []])
  );
  for (const item of coverage) {
    if (item.status !== "covered") continue;
    const targets = targetIdsByOwner.get(item.selectedByOriginalTraceNumber);
    if (targets && item.targetId) targets.push(item.targetId);
  }
  const output = {
    ...suite,
    name: `${suite.name || "trace-suite"}-selected`,
    traces: selectedIndexes.map((index, selectedIndex) => {
      const trace = structuredClone(suite.traces[index]);
      const ownerTraceNumber = selected[selectedIndex].originalTraceNumber;
      trace.coverage = unique([
        ...(trace.coverage || []),
        ...(targetIdsByOwner.get(ownerTraceNumber) || [])
      ]);
      return trace;
    })
  };
  for (const key of ["scenarios", "probePlans", "triggerSpecs"]) {
    if (Array.isArray(suite[key])) {
      output[key] = selectedIndexes.map((index) => structuredClone(suite[key][index]));
    }
  }
  output.selectionVersion = 1;
  output.selection = {
    strategy: STRATEGY,
    sourceTraceCount: suite.traces.length,
    selectedTraceCount: selected.length,
    selectedOriginalTraceNumbers: selected.map(
      (item) => item.originalTraceNumber
    ),
    coverageAssignments: coverage
  };
  return output;
}

export function buildSelectedInstrumentation({ instrumentation, selected }) {
  const entries = selected.map((item) =>
    structuredClone(instrumentation.entries[item.originalTraceNumber - 1])
  );
  return {
    ...instrumentation,
    entries,
    summary: {
      total: entries.length,
      instrumented: entries.filter((entry) => entry.status === "instrumented").length,
      skipped: entries.filter((entry) => entry.status !== "instrumented").length
    },
    selection: {
      strategy: STRATEGY,
      selectedOriginalTraceNumbers: selected.map(
        (item) => item.originalTraceNumber
      )
    }
  };
}

async function checkpoint({
  report,
  paths,
  workingSuite,
  plan,
  selected,
  coveredProbeIds,
  coverageOwner
}) {
  updateReportViews({
    report,
    plan,
    selected,
    coveredProbeIds,
    coverageOwner
  });
  await Promise.all([
    writeJson(paths.report, report),
    writeJson(paths.workingSuite, workingSuite)
  ]);
}

function updateReportViews({
  report,
  plan,
  selected,
  coveredProbeIds,
  coverageOwner
}) {
  const selectedByTraceNumber = new Map(
    selected.map((item) => [item.originalTraceNumber, item])
  );
  const probeByTraceNumber = new Map(
    plan.probeCatalog.map((item) => [item.originalTraceNumber, item])
  );
  report.selected = selected.map((item, index) => {
    const covered = plan.probeCatalog.filter(
      (probe) => coverageOwner.get(probe.probeId) === item.originalTraceNumber
    );
    return {
      ...item,
      selectionIndex: index,
      selectedTraceNumber: index + 1,
      coveredProbeIds: covered.map((probe) => probe.probeId),
      coveredOriginalTraceNumbers: covered.map(
        (probe) => probe.originalTraceNumber
      ),
      coveredTargetIds: unique(
        covered.map((probe) => probe.targetId).filter(Boolean)
      )
    };
  });
  report.coverage = [
    ...plan.probeCatalog.map((probe) => {
      const ownerTraceNumber = coverageOwner.get(probe.probeId) || null;
      const owner = selectedByTraceNumber.get(ownerTraceNumber);
      return {
        probeId: probe.probeId,
        targetId: probe.targetId,
        originalTraceNumber: probe.originalTraceNumber,
        originalTraceName: probe.traceName,
        status: coveredProbeIds.has(probe.probeId) ? "covered" : "uncovered",
        selectedByOriginalTraceNumber: ownerTraceNumber,
        selectedByTraceName: owner?.traceName || null,
        scenario: probe.scenario
      };
    }),
    ...plan.excluded.map((item) => ({
      probeId: item.probeId,
      targetId: item.targetId,
      originalTraceNumber: item.originalTraceNumber,
      originalTraceName: item.traceName,
      status: item.status,
      reason: item.reason,
      verificationMode: item.verificationMode,
      requirementSatisfied: item.requirementSatisfied,
      visualProbe: item.visualProbe,
      implementationEvidence: item.implementationEvidence,
      selectedByOriginalTraceNumber: null,
      selectedByTraceName: null,
      scenario: item.scenario
    }))
  ];
  report.summary = progressSummary({
    plan,
    reportIterations: report.iterations,
    selected: report.selected,
    coveredProbeIds
  });

  for (const iteration of report.iterations) {
    if (iteration.status !== "covered_without_replay") continue;
    const probe = probeByTraceNumber.get(iteration.originalTraceNumber);
    const ownerTraceNumber = probe ? coverageOwner.get(probe.probeId) : null;
    const owner = selectedByTraceNumber.get(ownerTraceNumber);
    iteration.coveredByOriginalTraceNumber = ownerTraceNumber || null;
    iteration.coveredByTraceName = owner?.traceName || null;
  }
}

function progressSummary({
  plan,
  reportIterations,
  selected,
  coveredProbeIds
}) {
  return {
    sourceTraces: plan.summary.sourceTraces,
    eligibleTraces: plan.probeCatalog.length,
    excludedTraces: plan.excluded.length,
    visualFallbackTraces: plan.excluded.filter(
      (item) => item.status === "visual_fallback"
    ).length,
    unmetRequirementTraces: plan.excluded.filter(
      (item) => item.status === "skip"
    ).length,
    processedCandidates: reportIterations.length,
    replayedCandidates: reportIterations.filter((item) => item.replayed).length,
    replayExecutions: reportIterations.reduce(
      (count, item) =>
        count +
        (item.initialVerificationPath ? 1 : 0) +
        (
          item.finalVerificationPath &&
          item.finalVerificationPath !== item.initialVerificationPath
            ? 1
            : 0
        ),
      0
    ),
    repairInvocations: reportIterations.filter((item) => item.repair).length,
    repairedSelectedTraces: selected.filter((item) => item.repaired).length,
    selectedTraces: selected.length,
    redundantTraces: reportIterations.filter(
      (item) => item.status === "covered_without_replay"
    ).length,
    unresolvedCandidates: reportIterations.filter(
      (item) => item.status === "unresolved"
    ).length,
    coveredProbes: coveredProbeIds.size,
    uncoveredProbes: plan.probeCatalog.length - coveredProbeIds.size
  };
}

function selectedVerificationResult(verification, probe, trace) {
  if (!Array.isArray(verification?.results)) {
    throw new Error(`verification for trace ${probe.originalTraceNumber} has no results`);
  }
  const result =
    verification.results.find(
      (item) =>
        item.index === probe.originalIndex &&
        item.traceName === trace.name
    ) ||
    verification.results.find((item) => item.traceName === trace.name);
  if (!result) {
    throw new Error(
      `verification did not return trace ${probe.originalTraceNumber} ${trace.name}`
    );
  }
  if (result.probeId && result.probeId !== probe.probeId) {
    throw new Error(
      `verification probe ${result.probeId} does not match ${probe.probeId}`
    );
  }
  return result;
}

function ownProbePassed(result, probeId) {
  return (
    result?.status === "passed" &&
    Array.isArray(result.passedProbeIds) &&
    result.passedProbeIds.includes(probeId)
  );
}

function normalizePassedProbeIds(values, probeById) {
  const ids = unique(Array.isArray(values) ? values : []);
  for (const probeId of ids) {
    if (!probeById.has(probeId)) {
      throw new Error(`verification returned unknown passed probe ${JSON.stringify(probeId)}`);
    }
  }
  return ids;
}

function compactRepairVerification(verification, result) {
  return {
    version: verification.version || 1,
    suiteName: verification.suiteName || null,
    selectedTraceNumbers: verification.selectedTraceNumbers || [result.index + 1],
    runtimeRoot: verification.runtimeRoot || null,
    url: verification.url || null,
    summary: {
      total: 1,
      passed: result.status === "passed" ? 1 : 0,
      failed: result.status === "failed" ? 1 : 0
    },
    results: [{
      index: result.index,
      traceName: result.traceName,
      purpose: result.purpose,
      probeId: result.probeId,
      assertion: result.assertion,
      status: result.status,
      reason: result.reason,
      evaluation: result.evaluation || null,
      record: result.record || null,
      runtimeErrors: result.runtimeErrors || []
    }]
  };
}

function assertRepairedSuite(repaired, previous, traceNumber) {
  if (!Array.isArray(repaired?.traces) || repaired.traces.length !== previous.traces.length) {
    throw new Error("trace repair returned a misaligned suite");
  }
  const index = traceNumber - 1;
  if (repaired.traces[index]?.name !== previous.traces[index]?.name) {
    throw new Error(`trace repair changed the name of trace ${traceNumber}`);
  }
}

function validateAlignedInputs(suite, instrumentation) {
  if (!Array.isArray(suite?.traces) || suite.traces.length === 0) {
    throw new Error("adaptive selection requires a non-empty trace suite");
  }
  if (!Array.isArray(suite.triggerSpecs)) {
    throw new Error("adaptive selection requires triggerSpecs");
  }
  if (!Array.isArray(instrumentation?.entries)) {
    throw new Error("adaptive selection requires instrumentation entries");
  }
  const count = suite.traces.length;
  for (const [name, values] of [
    ["triggerSpecs", suite.triggerSpecs],
    ["instrumentation entries", instrumentation.entries],
    ["scenarios", suite.scenarios],
    ["probePlans", suite.probePlans]
  ]) {
    if (Array.isArray(values) && values.length !== count) {
      throw new Error(
        `adaptive selection alignment failed: traces=${count}, ${name}=${values.length}`
      );
    }
  }
  for (const [index, trace] of suite.traces.entries()) {
    if (suite.triggerSpecs[index]?.traceName !== trace.name) {
      throw new Error(`trigger spec ${index + 1} does not match trace ${trace.name}`);
    }
    if (instrumentation.entries[index]?.traceName !== trace.name) {
      throw new Error(
        `instrumentation entry ${index + 1} does not match trace ${trace.name}`
      );
    }
  }
}

function validateResumeState({ report, workingSuite, plan, suite }) {
  if (report?.version !== 1 || report.strategy !== STRATEGY) {
    throw new Error("selection report is not a compatible adaptive-selection checkpoint");
  }
  const hasRetryableError = Array.isArray(report.iterations) &&
    report.iterations.some(isRetryableErrorIteration);
  if (
    !["running", "failed"].includes(report.status) &&
    !(report.status === "completed_with_uncovered" && hasRetryableError)
  ) {
    throw new Error(`selection checkpoint is already ${report.status}`);
  }
  if (
    report.sourceSuiteName !== (suite.name || null) ||
    report.sourceTraceCount !== suite.traces.length ||
    report.instrumentedProbeCount !== plan.probeCatalog.length
  ) {
    throw new Error("selection checkpoint does not match the supplied suite");
  }
  if (
    !Array.isArray(workingSuite?.traces) ||
    workingSuite.traces.length !== suite.traces.length
  ) {
    throw new Error("working Trace Suite checkpoint is misaligned");
  }
  for (const [index, trace] of suite.traces.entries()) {
    if (workingSuite.traces[index]?.name !== trace.name) {
      throw new Error(
        `working Trace Suite checkpoint does not match trace ${index + 1}`
      );
    }
  }
  for (const key of ["iterations", "selected", "coverage"]) {
    if (!Array.isArray(report[key])) {
      throw new Error(`selection checkpoint is missing ${key}`);
    }
  }
  const probeIds = new Set(plan.probeCatalog.map((item) => item.probeId));
  const selectedNumbers = new Set(
    report.selected.map((item) => item.originalTraceNumber)
  );
  for (const item of report.coverage.filter((value) => value.status === "covered")) {
    if (
      !probeIds.has(item.probeId) ||
      !selectedNumbers.has(item.selectedByOriginalTraceNumber)
    ) {
      throw new Error(
        `selection checkpoint has an invalid owner for probe ${JSON.stringify(item.probeId)}`
      );
    }
  }
}

function isRetryableErrorIteration(item) {
  return item?.status === "unresolved" && item.repair?.status === "error";
}

function exists(path) {
  return access(path).then(() => true, () => false);
}

function unique(values) {
  return [...new Set(values)];
}

function probeDisposition(plan, entry) {
  if (entry?.status === "composite_required") return "composite_required";
  if (plan?.status === "visual_fallback") return "visual_fallback";
  if (plan?.status === "skip") return "skip";
  if (["single_probe", "source_probe", "source_grounded"]
    .includes(plan?.status)) {
    return entry?.status === "instrumented"
      ? entry?.verificationMode ||
        (["source_probe", "source_grounded"].includes(plan.status)
          ? "single_probe"
          : plan.status)
      : "not_instrumented";
  }
  if (plan?.status === "requirement_missing") return "requirement_missing";
  if (plan?.status === "composite_required") return "composite_required";
  return entry?.status || plan?.status || "not_instrumented";
}

function safeName(value) {
  return String(value || "trace")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "trace";
}

function pad(value, maximum) {
  return String(value).padStart(String(Math.max(1, maximum)).length, "0");
}
