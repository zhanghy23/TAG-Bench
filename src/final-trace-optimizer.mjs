import { dirname, isAbsolute, resolve } from "node:path";
import { readJson } from "./files.mjs";
import { analyzeTraceDifficulty } from "./trace-ranking.mjs";

const STRATEGY = "exact-minimum-total-replay-duration-set-cover";

export async function optimizeFinalTraceSelection({
  suite,
  workingSuite,
  instrumentation,
  selectionReport,
  selectionReportPath
}) {
  validateInputs({ suite, workingSuite, instrumentation, selectionReport });
  const catalog = buildTargetCatalog({
    suite,
    instrumentation,
    selectionReport
  });
  const tracksVerifiedVisualTargets = selectionReport.coverage.some(
    (item) =>
      item.verificationMode === "visual_fallback" &&
      typeof item.probeId === "string" &&
      item.probeId.startsWith("visual:")
  );
  const visualFallbackCandidates = tracksVerifiedVisualTargets
    ? []
    : buildVisualFallbackCandidates({
        suite,
        workingSuite,
        catalog
      });
  const collected = await collectVerifiedTraceCandidates({
    suite,
    workingSuite,
    selectionReport,
    selectionReportPath,
    knownProbeIds: new Set(catalog.map((item) => item.probeId))
  });
  collected.candidates.push(...visualFallbackCandidates);
  const coverableProbeIds = unique(
    collected.candidates.flatMap((candidate) => candidate.passedProbeIds)
  );

  const solution = solveMinimumDurationCover(
    collected.candidates,
    coverableProbeIds
  );
  const functionalSelectedCandidates = solution.selectedCandidates;
  const visualOnlyCandidate = functionalSelectedCandidates.length === 0 &&
      suite.traces.length > 0
    ? chooseVisualOnlyCandidate({
        zeroCoverageCandidates: collected.zeroCoverageCandidates,
        suite,
        workingSuite
      })
    : null;
  const selectedCandidates = visualOnlyCandidate
    ? [visualOnlyCandidate]
    : functionalSelectedCandidates;
  const catalogByProbeId = new Map(
    catalog.map((item) => [item.probeId, item])
  );
  const assignments = assignCoverage({
    probeIds: coverableProbeIds,
    selectedCandidates: functionalSelectedCandidates,
    catalogByProbeId
  });
  const built = buildFinalArtifacts({
    suite,
    instrumentation,
    selectedCandidates,
    assignments,
    catalogByProbeId,
    solution
  });
  const coverableSet = new Set(coverableProbeIds);
  const reportCoverage = selectionReport.coverage.map((item) => {
    const plan = suite.probePlans?.[Number(item.originalTraceNumber) - 1];
    if (["skip", "requirement_missing"].includes(plan?.status) ||
        ["skip", "requirement_missing"].includes(item.status)) {
      return {
        ...structuredClone(item),
        status: "skip_unmet",
        requirementSatisfied: false,
        selectedByCandidateId: null,
        selectedByTraceName: null
      };
    }
    if (plan?.status === "visual_fallback" ||
        item.verificationMode === "visual_fallback" ||
        item.status === "visual_fallback") {
      const visualProbeId = visualProbeIdFor(item.targetId || plan?.targetId);
      const assignment = assignments.byProbeId.get(visualProbeId);
      const verifiedVisual = tracksVerifiedVisualTargets;
      return {
        ...structuredClone(item),
        probeId: visualProbeId,
        status: verifiedVisual
          ? assignment ? "covered" : "ignored_uncovered"
          : "visual_fallback",
        selectedByCandidateId: assignment?.candidateId || null,
        selectedByOriginalTraceNumber: assignment?.originalTraceNumber || null,
        selectedByTraceName: assignment?.outputTraceName || null
      };
    }
    if (item.status === "excluded" || !item.probeId) {
      return {
        ...structuredClone(item),
        status: "excluded",
        selectedByCandidateId: null,
        selectedByTraceName: null
      };
    }
    if (!coverableSet.has(item.probeId)) {
      const failureClassification = item.failureClassification?.classification ||
        (["code_issue", "replay_trace_issue"].includes(item.status)
          ? item.status
          : null);
      return {
        ...structuredClone(item),
        status: failureClassification || "ignored_uncovered",
        selectedByCandidateId: null,
        selectedByTraceName: null
      };
    }
    const assignment = assignments.byProbeId.get(item.probeId);
    return {
      ...structuredClone(item),
      status: "covered",
      selectedByCandidateId: assignment.candidateId,
      selectedByOriginalTraceNumber: assignment.originalTraceNumber,
      selectedByTraceName: assignment.outputTraceName
    };
  });
  const ignoredUncovered = reportCoverage.filter(
    (item) => item.status === "ignored_uncovered"
  );
  const excluded = reportCoverage.filter(
    (item) => item.status === "excluded"
  );
  const visualFallback = reportCoverage.filter(
    (item) => item.status === "visual_fallback"
  );
  const skippedUnmet = reportCoverage.filter(
    (item) => item.status === "skip_unmet"
  );
  const codeIssues = reportCoverage.filter(
    (item) => item.status === "code_issue"
  );
  const replayTraceIssues = reportCoverage.filter(
    (item) => item.status === "replay_trace_issue"
  );
  const selected = built.selected.map((item) => ({
    ...item,
    assignedProbeIds: assignments.byCandidateId.get(item.candidateId) || [],
    assignedTargetIds: (assignments.byCandidateId
      .get(item.candidateId) || [])
      .map((probeId) => catalogByProbeId.get(probeId)?.targetId)
      .filter(Boolean),
    observedProbeIds: item.observedProbeIds,
    observedTargetIds: item.observedTargetIds
  }));

  return {
    traceSuite: built.traceSuite,
    instrumentation: built.instrumentation,
    report: {
      version: 1,
      strategy: STRATEGY,
      status: "completed",
      generatedAt: new Date().toISOString(),
      sourceSelectionStatus: selectionReport.status,
      sourceSelectionReport: selectionReportPath
        ? resolve(selectionReportPath)
        : null,
      summary: {
        sourceTraces: suite.traces.length,
        eligibleTargets: catalog.length,
        excludedTargets: excluded.length,
        candidateExecutions: collected.totalExecutions,
        candidateExecutionsWithCoverage: collected.candidates.length,
        coverableTargets: coverableProbeIds.length,
        ignoredUncoveredTargets: ignoredUncovered.length,
        visualFallbackTargets: visualFallback.length,
        directlyUnmetTargets: skippedUnmet.length,
        codeIssueTargets: codeIssues.length,
        replayTraceIssueTargets: replayTraceIssues.length,
        selectedTraces: selected.length,
        totalReplayDurationMs:
          solution.totalReplayDurationMs +
          Number(visualOnlyCandidate?.replayDurationMs || 0)
      },
      objective: {
        primary: "minimum total replay duration in milliseconds",
        secondary: "minimum selected trace count",
        tertiary: "candidate id lexical order",
        optimal: true,
        totalReplayDurationMs:
          solution.totalReplayDurationMs +
          Number(visualOnlyCandidate?.replayDurationMs || 0),
        selectedTraceCount: selected.length
      },
      solver: {
        algorithm: "exact branch-and-bound weighted set cover",
        exploredNodes: solution.stats.exploredNodes,
        prunedByBound: solution.stats.prunedByBound,
        prunedByMemo: solution.stats.prunedByMemo,
        inputCandidates: solution.stats.inputCandidates,
        candidatesAfterDominance: solution.stats.candidatesAfterDominance,
        dominatedCandidates: solution.stats.dominatedCandidates,
        greedyUpperBoundMs: solution.stats.greedyUpperBoundMs
      },
      discardedExecutions: collected.discarded,
      candidates: collected.candidates.map(candidateReportView),
      visualOnlyFallback: visualOnlyCandidate
        ? candidateReportView(visualOnlyCandidate)
        : null,
      selected,
      coverage: reportCoverage,
      artifacts: {}
    }
  };
}

export async function collectVerifiedTraceCandidates({
  suite,
  workingSuite,
  selectionReport,
  selectionReportPath,
  knownProbeIds
}) {
  if (Array.isArray(selectionReport.variants)) {
    return collectWaveVerifiedTraceCandidates({
      selectionReport,
      selectionReportPath,
      knownProbeIds
    });
  }
  const candidates = [];
  const zeroCoverageCandidates = [];
  const discarded = [];
  let totalExecutions = 0;
  for (const iteration of selectionReport.iterations.filter(
    (item) => item.replayed
  )) {
    const executions = [{
      variant: "initial",
      path: iteration.initialVerificationPath,
      trace: suite.traces[iteration.originalTraceNumber - 1]
    }];
    if (
      iteration.finalVerificationPath &&
      iteration.finalVerificationPath !== iteration.initialVerificationPath
    ) {
      executions.push({
        variant: "post-repair",
        path: iteration.finalVerificationPath,
        trace: workingSuite.traces[iteration.originalTraceNumber - 1]
      });
    }
    for (const execution of executions) {
      if (!execution.path || !execution.trace) continue;
      totalExecutions++;
      const verificationPath = resolveReportArtifact(
        execution.path,
        selectionReportPath
      );
      const verification = await readJson(verificationPath);
      const result = verification.results?.find(
        (item) =>
          item.traceName === iteration.traceName ||
          item.index === iteration.originalTraceNumber - 1
      );
      if (!result) {
        throw new Error(
          "verification result missing for trace " +
          iteration.originalTraceNumber +
          " at " +
          verificationPath
        );
      }
      const passedProbeIds = unique(result.passedProbeIds || [])
        .filter((probeId) => knownProbeIds.has(probeId));
      const candidateId =
        "trace-" +
        String(iteration.originalTraceNumber).padStart(3, "0") +
        "-" +
        execution.variant;
      const trace = structuredClone(execution.trace);
      const replayDurationMs = analyzeTraceDifficulty(
        trace,
        iteration.originalTraceNumber - 1
      ).replayDurationMs;
      const candidate = {
        candidateId,
        originalTraceNumber: iteration.originalTraceNumber,
        traceName: iteration.traceName,
        variant: execution.variant,
        repaired: execution.variant === "post-repair",
        verificationPath,
        replayDurationMs,
        passedProbeIds,
        trace
      };
      if (passedProbeIds.length === 0) {
        zeroCoverageCandidates.push(candidate);
        discarded.push({
          candidateId,
          originalTraceNumber: iteration.originalTraceNumber,
          traceName: iteration.traceName,
          variant: execution.variant,
          verificationPath,
          reason: "execution passed no eligible probe"
        });
        continue;
      }
      candidates.push(candidate);
    }
  }
  return { candidates, zeroCoverageCandidates, discarded, totalExecutions };
}

async function collectWaveVerifiedTraceCandidates({
  selectionReport,
  selectionReportPath,
  knownProbeIds
}) {
  const candidates = [];
  const zeroCoverageCandidates = [];
  const discarded = [];
  let totalExecutions = 0;
  for (const variant of selectionReport.variants) {
    if (!variant?.tracePath || !variant?.verificationPath) continue;
    totalExecutions++;
    const tracePath = resolveReportArtifact(
      variant.tracePath,
      selectionReportPath
    );
    const verificationPath = resolveReportArtifact(
      variant.verificationPath,
      selectionReportPath
    );
    const [trace, verification] = await Promise.all([
      readJson(tracePath),
      readJson(verificationPath)
    ]);
    const result = verification.results?.find(
      (item) =>
        item.traceName === variant.traceName ||
        item.index === Number(variant.originalTraceNumber) - 1
    );
    if (!result) {
      throw new Error(
        "verification result missing for wave variant " +
        JSON.stringify(variant.variantId) +
        " at " +
        verificationPath
      );
    }
    const passedProbeIds = unique(result.passedProbeIds || [])
      .filter((probeId) => knownProbeIds.has(probeId));
    const candidateId = "variant-" + variant.variantId;
    const replayDurationMs = Number.isFinite(Number(variant.replayDurationMs))
      ? Number(variant.replayDurationMs)
      : analyzeTraceDifficulty(
          trace,
          Number(variant.originalTraceNumber) - 1
        ).replayDurationMs;
    const candidate = {
      candidateId,
      originalTraceNumber: Number(variant.originalTraceNumber),
      traceName: trace.name,
      variant: variant.phase || "wave",
      repaired:
        String(variant.phase || "").startsWith("repair") ||
        variant.phase === "checkpoint",
      verificationPath,
      replayDurationMs,
      passedProbeIds,
      trace: structuredClone(trace)
    };
    if (passedProbeIds.length === 0) {
      zeroCoverageCandidates.push(candidate);
      discarded.push({
        candidateId,
        originalTraceNumber: variant.originalTraceNumber,
        traceName: variant.traceName,
        variant: variant.phase || "wave",
        verificationPath,
        reason: "execution passed no eligible probe"
      });
      continue;
    }
    candidates.push(candidate);
  }
  return { candidates, zeroCoverageCandidates, discarded, totalExecutions };
}

function chooseVisualOnlyCandidate({
  zeroCoverageCandidates,
  suite,
  workingSuite
}) {
  const executed = [...(zeroCoverageCandidates || [])]
    .sort(compareReplayCandidate)[0];
  if (executed) {
    return {
      ...structuredClone(executed),
      candidateId: `visual-only-${executed.candidateId}`,
      sourceCandidateId: executed.candidateId,
      variant: "visual-only",
      verificationMode: "visual_only",
      passedProbeIds: []
    };
  }

  const source = (workingSuite?.traces || suite.traces)
    .map((trace, index) => ({
      candidateId: `visual-only-source-${String(index + 1).padStart(3, "0")}`,
      sourceCandidateId: null,
      originalTraceNumber: index + 1,
      traceName: trace.name,
      variant: "visual-only",
      repaired: false,
      verificationPath: null,
      verificationMode: "visual_only",
      replayDurationMs: analyzeTraceDifficulty(trace, index).replayDurationMs,
      passedProbeIds: [],
      trace: structuredClone(trace)
    }))
    .sort(compareReplayCandidate)[0];
  if (!source) {
    throw new Error("zero-coverage visual fallback requires a source Trace");
  }
  return source;
}

function compareReplayCandidate(left, right) {
  return (
    left.replayDurationMs - right.replayDurationMs ||
    left.candidateId.localeCompare(right.candidateId)
  );
}

export function solveMinimumDurationCover(candidates, targetIds) {
  const universe = unique(targetIds);
  if (universe.length === 0) {
    return {
      selectedCandidates: [],
      totalReplayDurationMs: 0,
      stats: emptySolverStats(candidates.length)
    };
  }
  const targetIndex = new Map(
    universe.map((targetId, index) => [targetId, index])
  );
  const allMask = (1n << BigInt(universe.length)) - 1n;
  const normalized = candidates
    .map((candidate) => ({
      ...candidate,
      replayDurationMs: nonNegativeInteger(
        candidate.replayDurationMs,
        "candidate replayDurationMs"
      ),
      mask: maskFor(candidate.passedProbeIds, targetIndex)
    }))
    .filter((candidate) => candidate.mask !== 0n);
  const reduced = removeDominatedCandidates(normalized);
  const active = reduced.candidates;
  const coverers = universe.map((_, target) =>
    active.filter(
      (candidate) =>
        (candidate.mask & (1n << BigInt(target))) !== 0n
    )
  );
  const missing = coverers.findIndex((items) => items.length === 0);
  if (missing >= 0) {
    throw new Error(
      "target " + JSON.stringify(universe[missing]) + " has no candidate trace"
    );
  }
  let best = normalizeSolution(greedyCover(active, allMask));
  const initialUpperBoundMs = best.cost;
  const memo = new Map();
  const stats = {
    exploredNodes: 0,
    prunedByBound: 0,
    prunedByMemo: 0
  };

  search(0n, [], 0);

  return {
    selectedCandidates: best.candidates
      .map((candidate) => {
        const { mask, ...output } = candidate;
        return output;
      })
      .sort((left, right) =>
        left.candidateId.localeCompare(right.candidateId)
      ),
    totalReplayDurationMs: best.cost,
    stats: {
      ...stats,
      inputCandidates: normalized.length,
      candidatesAfterDominance: active.length,
      dominatedCandidates: reduced.dominated.length,
      greedyUpperBoundMs: initialUpperBoundMs
    }
  };

  function search(coveredMask, chosen, cost) {
    stats.exploredNodes++;
    if (coveredMask === allMask) {
      const candidate = normalizeSolution({ candidates: chosen, cost });
      if (compareSolutions(candidate, best) < 0) best = candidate;
      return;
    }
    if (cost > best.cost) {
      stats.prunedByBound++;
      return;
    }
    const memoKey = coveredMask.toString(16);
    const seen = memo.get(memoKey);
    if (
      seen &&
      (seen.cost < cost ||
        (seen.cost === cost && seen.count < chosen.length))
    ) {
      stats.prunedByMemo++;
      return;
    }
    if (
      !seen ||
      cost < seen.cost ||
      (cost === seen.cost && chosen.length < seen.count)
    ) {
      memo.set(memoKey, { cost, count: chosen.length });
    }

    const lowerBound = remainingCostLowerBound(
      active,
      universe.length,
      coveredMask,
      allMask
    );
    if (
      cost + lowerBound > best.cost ||
      (
        cost + lowerBound === best.cost &&
        chosen.length + 1 > best.candidates.length
      )
    ) {
      stats.prunedByBound++;
      return;
    }

    const target = chooseBranchTarget(
      universe.length,
      coveredMask,
      coverers
    );
    const options = coverers[target]
      .filter((candidate) => (candidate.mask & ~coveredMask) !== 0n)
      .sort((left, right) =>
        compareCandidateGain(left, right, coveredMask)
      );
    for (const candidate of options) {
      search(
        coveredMask | candidate.mask,
        [...chosen, candidate],
        cost + candidate.replayDurationMs
      );
    }
  }
}

function buildTargetCatalog({ suite, instrumentation, selectionReport }) {
  const catalog = [];
  const probeIds = new Set();
  for (const item of selectionReport.coverage) {
    if (item.status === "excluded" || !item.probeId) continue;
    const index = item.originalTraceNumber - 1;
    if (suite.probePlans?.[index]?.status === "visual_fallback" ||
        item.verificationMode === "visual_fallback") {
      continue;
    }
    if (probeIds.has(item.probeId)) {
      throw new Error("duplicate probe id " + JSON.stringify(item.probeId));
    }
    const trace = suite.traces[index];
    const triggerSpec = suite.triggerSpecs?.[index];
    const entry = instrumentation.entries[index];
    if (!trace || !triggerSpec?.probeAssertion || !entry?.probeId) {
      throw new Error(
        "target catalog is incomplete for trace " + item.originalTraceNumber
      );
    }
    if (entry.probeId !== item.probeId) {
      throw new Error(
        "selection probe " + item.probeId + " does not match instrumentation"
      );
    }
    probeIds.add(item.probeId);
    catalog.push({
      probeId: item.probeId,
      verificationMode: "source_probe",
      targetId:
        item.targetId ||
        suite.scenarios?.[index]?.targetId ||
        triggerSpec.targetId ||
        null,
      originalTraceNumber: item.originalTraceNumber,
      originalTraceName: trace.name,
      purpose: trace.purpose || "",
      assertion: structuredClone(triggerSpec.probeAssertion),
      scenario: suite.scenarios?.[index]
        ? structuredClone(suite.scenarios[index])
        : null,
      probePlan: suite.probePlans?.[index]
        ? structuredClone(suite.probePlans[index])
        : null,
      triggerSpec: structuredClone(triggerSpec),
      instrumentationEntry: structuredClone(entry)
    });
  }
  for (const [index, plan] of (suite.probePlans || []).entries()) {
    if (plan?.status !== "visual_fallback") continue;
    const trace = suite.traces[index];
    const targetId =
      plan.targetId ||
      suite.scenarios?.[index]?.targetId ||
      trace?.coverage?.[0] ||
      null;
    if (!trace || !targetId) {
      throw new Error(`visual fallback target catalog is incomplete for trace ${index + 1}`);
    }
    const probeId = visualProbeIdFor(targetId);
    if (probeIds.has(probeId)) {
      throw new Error("duplicate visual fallback id " + JSON.stringify(probeId));
    }
    probeIds.add(probeId);
    catalog.push({
      probeId,
      verificationMode: "visual_fallback",
      targetId,
      originalTraceNumber: index + 1,
      originalTraceName: trace.name,
      purpose: trace.purpose || "",
      assertion: null,
      scenario: suite.scenarios?.[index]
        ? structuredClone(suite.scenarios[index])
        : null,
      probePlan: structuredClone(plan),
      triggerSpec: suite.triggerSpecs?.[index]
        ? structuredClone(suite.triggerSpecs[index])
        : null,
      instrumentationEntry: instrumentation.entries?.[index]
        ? structuredClone(instrumentation.entries[index])
        : null,
      visualProbe: structuredClone(plan.visualProbe)
    });
  }
  return catalog;
}

function buildVisualFallbackCandidates({ suite, workingSuite, catalog }) {
  return catalog
    .filter((item) => item.verificationMode === "visual_fallback")
    .map((item) => {
      const index = item.originalTraceNumber - 1;
      const trace = structuredClone(
        workingSuite?.traces?.[index] || suite.traces[index]
      );
      return {
        candidateId: `visual-${item.targetId}`,
        originalTraceNumber: item.originalTraceNumber,
        traceName: trace.name,
        variant: "visual-fallback",
        repaired: false,
        verificationPath: null,
        verificationMode: "visual_fallback",
        replayDurationMs: analyzeTraceDifficulty(trace, index).replayDurationMs,
        passedProbeIds: [item.probeId],
        trace
      };
    });
}

function visualProbeIdFor(targetId) {
  if (typeof targetId !== "string" || !targetId) {
    throw new Error("visual fallback requires a targetId");
  }
  return `visual:${targetId}`;
}

function assignCoverage({
  probeIds,
  selectedCandidates,
  catalogByProbeId
}) {
  const byProbeId = new Map();
  const byCandidateId = new Map(
    selectedCandidates.map((candidate) => [candidate.candidateId, []])
  );
  for (const probeId of probeIds) {
    const owners = selectedCandidates
      .filter((candidate) => candidate.passedProbeIds.includes(probeId))
      .sort(
        (left, right) =>
          left.replayDurationMs - right.replayDurationMs ||
          left.candidateId.localeCompare(right.candidateId)
      );
    if (owners.length === 0) {
      throw new Error("optimized solution omitted probe " + probeId);
    }
    const owner = owners[0];
    const target = catalogByProbeId.get(probeId);
    const assignment = {
      probeId,
      targetId: target?.targetId || null,
      candidateId: owner.candidateId,
      originalTraceNumber: owner.originalTraceNumber,
      outputTraceName: null
    };
    byProbeId.set(probeId, assignment);
    byCandidateId.get(owner.candidateId).push(probeId);
  }
  for (const candidate of selectedCandidates) {
    if (byCandidateId.get(candidate.candidateId).length === 0) {
      throw new Error(
        "solver selected redundant candidate " + candidate.candidateId
      );
    }
  }
  return { byProbeId, byCandidateId };
}

function buildFinalArtifacts({
  suite,
  instrumentation,
  selectedCandidates,
  assignments,
  catalogByProbeId,
  solution
}) {
  const originalCounts = countBy(
    selectedCandidates,
    (candidate) => candidate.originalTraceNumber
  );
  const selected = selectedCandidates
    .map((candidate) => {
      const outputTraceName =
        originalCounts.get(candidate.originalTraceNumber) === 1
          ? candidate.traceName
          : candidate.traceName + "--" + candidate.variant;
      const assignedProbeIds = assignments.byCandidateId.get(
        candidate.candidateId
      ) || [];
      const primary = assignedProbeIds.length > 0
        ? catalogByProbeId.get(assignedProbeIds[0])
        : null;
      if (!primary && candidate.verificationMode !== "visual_only") {
        throw new Error(
          "missing primary target for " + candidate.candidateId
        );
      }
      for (const probeId of assignedProbeIds) {
        assignments.byProbeId.get(probeId).outputTraceName = outputTraceName;
      }
      const trace = structuredClone(candidate.trace);
      trace.name = outputTraceName;
      const observedProbeIds = unique(candidate.passedProbeIds)
        .filter((probeId) => catalogByProbeId.has(probeId));
      const observedTargetIds = observedProbeIds
        .map((probeId) => catalogByProbeId.get(probeId)?.targetId)
        .filter(Boolean);
      trace.coverage = primary ? observedTargetIds : [];
      return {
        candidateId: candidate.candidateId,
        originalTraceNumber: candidate.originalTraceNumber,
        originalTraceName: candidate.traceName,
        outputTraceName,
        variant: candidate.variant,
        repaired: candidate.repaired,
        replayDurationMs: candidate.replayDurationMs,
        verificationPath: candidate.verificationPath,
        passedProbeIds: candidate.passedProbeIds,
        observedProbeIds,
        observedTargetIds,
        verificationMode:
          candidate.verificationMode ||
          primary?.verificationMode ||
          "source_probe",
        primaryProbeId: primary?.probeId || null,
        primaryTargetId: primary?.targetId || null,
        primary,
        trace
      };
    })
    .sort(
      (left, right) =>
        left.replayDurationMs - right.replayDurationMs ||
        left.candidateId.localeCompare(right.candidateId)
    );

  const evaluationCatalog = [...catalogByProbeId.values()]
    .filter((item) => assignments.byProbeId.has(item.probeId))
    .map((item) => ({
      probeId: item.probeId,
      verificationMode: item.verificationMode || "source_probe",
      targetId: item.targetId,
      originalTraceNumber: item.originalTraceNumber,
      originalTraceName: item.originalTraceName,
      purpose: item.purpose,
      assertion: structuredClone(item.assertion),
      scenario: structuredClone(item.scenario),
      visualProbe: item.visualProbe ? structuredClone(item.visualProbe) : null
    }));
  const coverageAssignments = evaluationCatalog.map((item) => {
    const assignment = assignments.byProbeId.get(item.probeId);
    return {
      probeId: item.probeId,
      verificationMode: item.verificationMode || "source_probe",
      targetId: item.targetId,
      selectedByCandidateId: assignment.candidateId,
      selectedByOriginalTraceNumber: assignment.originalTraceNumber,
      selectedByTraceName: assignment.outputTraceName
    };
  });
  const traceSuite = {
    ...suite,
    name: (suite.name || "trace-suite") + "-v6-final",
    traces: selected.map((item) => item.trace),
    scenarios: selected.map((item) =>
      rewriteTraceName(item.primary?.scenario, item.outputTraceName)
    ),
    probePlans: selected.map((item) =>
      rewriteTraceName(item.primary?.probePlan, item.outputTraceName)
    ),
    triggerSpecs: selected.map((item) =>
      rewriteTraceName(item.primary?.triggerSpec, item.outputTraceName)
    ),
    evaluationCatalog,
    selectionVersion: 2,
    selection: {
      strategy: STRATEGY,
      optimal: true,
      sourceTraceCount: suite.traces.length,
      selectedTraceCount: selected.length,
      totalReplayDurationMs: selected.reduce(
        (sum, item) => sum + Number(item.replayDurationMs || 0),
        0
      ),
      selectedCandidates: selected.map((item) => ({
        candidateId: item.candidateId,
        originalTraceNumber: item.originalTraceNumber,
        variant: item.variant,
        verificationMode: item.verificationMode,
        outputTraceName: item.outputTraceName,
        replayDurationMs: item.replayDurationMs
      })),
      coverageAssignments
    }
  };
  const entries = selected
    .filter((item) => item.primary)
    .map((item) =>
      rewriteTraceName(
        item.primary.instrumentationEntry,
        item.outputTraceName
      )
    );
  const finalInstrumentation = {
    ...instrumentation,
    entries,
    evaluationEntries: evaluationCatalog.map((item) =>
      structuredClone(
        catalogByProbeId.get(item.probeId).instrumentationEntry
      )
    ),
    summary: {
      total: entries.length,
      instrumented: entries.filter(
        (entry) => entry?.status === "instrumented"
      ).length,
      skipped: entries.filter(
        (entry) => ["skip", "requirement_missing"].includes(entry?.status)
      ).length,
      compositeRequired: entries.filter(
        (entry) => entry?.status === "composite_required"
      ).length,
      evaluationProbes: evaluationCatalog.length,
      visualFallback: entries.filter(
        (entry) => entry?.status === "visual_fallback"
      ).length
    },
    selection: {
      strategy: STRATEGY,
      selectedCandidateIds: selected.map((item) => item.candidateId),
      evaluationProbeIds: evaluationCatalog.map((item) => item.probeId)
    }
  };
  return {
    traceSuite,
    instrumentation: finalInstrumentation,
    selected: selected.map(({ trace, primary, ...item }) => item)
  };
}

function removeDominatedCandidates(candidates) {
  const dominated = [];
  const kept = candidates.filter((candidate, index) => {
    const better = candidates.find((other, otherIndex) => {
      if (index === otherIndex) return false;
      if ((candidate.mask | other.mask) !== other.mask) return false;
      return (
        other.replayDurationMs < candidate.replayDurationMs ||
        (
          other.replayDurationMs === candidate.replayDurationMs &&
          other.candidateId.localeCompare(candidate.candidateId) < 0
        )
      );
    });
    if (better) {
      dominated.push({
        candidateId: candidate.candidateId,
        dominatedByCandidateId: better.candidateId
      });
      return false;
    }
    return true;
  });
  return { candidates: kept, dominated };
}

function greedyCover(candidates, allMask) {
  let coveredMask = 0n;
  let cost = 0;
  const chosen = [];
  while (coveredMask !== allMask) {
    const options = candidates
      .filter((candidate) => (candidate.mask & ~coveredMask) !== 0n)
      .sort((left, right) =>
        compareCandidateGain(left, right, coveredMask)
      );
    if (options.length === 0) {
      throw new Error("candidate traces cannot cover the target universe");
    }
    const selected = options[0];
    chosen.push(selected);
    cost += selected.replayDurationMs;
    coveredMask |= selected.mask;
  }
  for (let index = chosen.length - 1; index >= 0; index--) {
    const without = chosen.filter((_, itemIndex) => itemIndex !== index);
    const mask = without.reduce(
      (combined, candidate) => combined | candidate.mask,
      0n
    );
    if (mask === allMask) {
      cost -= chosen[index].replayDurationMs;
      chosen.splice(index, 1);
    }
  }
  return { candidates: chosen, cost };
}

function compareCandidateGain(left, right, coveredMask) {
  const leftGain = countBits(left.mask & ~coveredMask);
  const rightGain = countBits(right.mask & ~coveredMask);
  if (left.replayDurationMs === 0 || right.replayDurationMs === 0) {
    if (left.replayDurationMs === 0 && right.replayDurationMs !== 0) return -1;
    if (right.replayDurationMs === 0 && left.replayDurationMs !== 0) return 1;
  }
  const ratio =
    rightGain * left.replayDurationMs -
    leftGain * right.replayDurationMs;
  return (
    ratio ||
    rightGain - leftGain ||
    left.replayDurationMs - right.replayDurationMs ||
    left.candidateId.localeCompare(right.candidateId)
  );
}

function remainingCostLowerBound(
  candidates,
  targetCount,
  coveredMask,
  allMask
) {
  const uncoveredMask = allMask & ~coveredMask;
  const uncoveredCount = countBits(uncoveredMask);
  let maximumCheapestTarget = 0;
  for (let target = 0; target < targetCount; target++) {
    const bit = 1n << BigInt(target);
    if ((uncoveredMask & bit) === 0n) continue;
    let cheapest = Infinity;
    for (const candidate of candidates) {
      if ((candidate.mask & bit) !== 0n) {
        cheapest = Math.min(cheapest, candidate.replayDurationMs);
      }
    }
    maximumCheapestTarget = Math.max(maximumCheapestTarget, cheapest);
  }
  let ratioCost = 0;
  let ratioGain = 1;
  let ratioSet = false;
  for (const candidate of candidates) {
    const gain = countBits(candidate.mask & uncoveredMask);
    if (gain === 0) continue;
    if (
      !ratioSet ||
      candidate.replayDurationMs * ratioGain < ratioCost * gain
    ) {
      ratioCost = candidate.replayDurationMs;
      ratioGain = gain;
      ratioSet = true;
    }
  }
  const efficiencyBound = ratioSet
    ? Math.ceil(uncoveredCount * ratioCost / ratioGain)
    : Infinity;
  return Math.max(maximumCheapestTarget, efficiencyBound);
}

function chooseBranchTarget(targetCount, coveredMask, coverers) {
  let selected = -1;
  let minimumOptions = Infinity;
  for (let target = 0; target < targetCount; target++) {
    const bit = 1n << BigInt(target);
    if ((coveredMask & bit) !== 0n) continue;
    const options = coverers[target].length;
    if (options < minimumOptions) {
      selected = target;
      minimumOptions = options;
    }
  }
  return selected;
}

function normalizeSolution(solution) {
  const candidates = [...solution.candidates];
  return {
    candidates,
    cost: solution.cost,
    key: candidates
      .map((candidate) => candidate.candidateId)
      .sort()
      .join("\u0000")
  };
}

function compareSolutions(left, right) {
  return (
    left.cost - right.cost ||
    left.candidates.length - right.candidates.length ||
    left.key.localeCompare(right.key)
  );
}

function maskFor(probeIds, targetIndex) {
  let mask = 0n;
  for (const probeId of unique(probeIds || [])) {
    const index = targetIndex.get(probeId);
    if (index != null) mask |= 1n << BigInt(index);
  }
  return mask;
}

function countBits(value) {
  let count = 0;
  let remaining = value;
  while (remaining) {
    remaining &= remaining - 1n;
    count++;
  }
  return count;
}

function resolveReportArtifact(path, selectionReportPath) {
  if (isAbsolute(path)) return path;
  const base = selectionReportPath
    ? dirname(resolve(selectionReportPath))
    : process.cwd();
  return resolve(base, path);
}

function candidateReportView(candidate) {
  const { trace, ...output } = candidate;
  return output;
}

function rewriteTraceName(value, traceName) {
  if (!value) return value;
  return { ...structuredClone(value), traceName };
}

function countBy(items, key) {
  const counts = new Map();
  for (const item of items) {
    const value = key(item);
    counts.set(value, (counts.get(value) || 0) + 1);
  }
  return counts;
}

function unique(values) {
  return [...new Set(values)];
}

function nonNegativeInteger(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error(label + " must be a non-negative safe integer");
  }
  return number;
}

function emptySolverStats(inputCandidates) {
  return {
    exploredNodes: 0,
    prunedByBound: 0,
    prunedByMemo: 0,
    inputCandidates,
    candidatesAfterDominance: 0,
    dominatedCandidates: 0,
    greedyUpperBoundMs: 0
  };
}

function validateInputs({
  suite,
  workingSuite,
  instrumentation,
  selectionReport
}) {
  if (!Array.isArray(suite?.traces)) {
    throw new Error("source trace suite must contain traces");
  }
  if (!Array.isArray(suite.triggerSpecs)) {
    throw new Error("source trace suite must contain triggerSpecs");
  }
  if (!Array.isArray(workingSuite?.traces)) {
    throw new Error("working trace suite must contain traces");
  }
  if (workingSuite.traces.length !== suite.traces.length) {
    throw new Error("working and source trace suites must have equal lengths");
  }
  if (!Array.isArray(instrumentation?.entries)) {
    throw new Error("instrumentation report must contain entries");
  }
  if (!Array.isArray(selectionReport?.iterations)) {
    throw new Error("selection report must contain iterations");
  }
  if (!Array.isArray(selectionReport.coverage)) {
    throw new Error("selection report must contain coverage");
  }
  if (!String(selectionReport.status || "").startsWith("completed")) {
    throw new Error(
      "selection report must be completed before final optimization"
    );
  }
}
