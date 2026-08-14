import { access, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createAdaptiveSelectionPlan } from "./adaptive-trace-selection.mjs";
import { DETERMINISTIC_RUNTIME_VERSION } from "./deterministic-runtime.mjs";
import { readJson, writeJson } from "./files.mjs";
import { prepareGameRoot } from "./game-preparer.mjs";
import { repairFailedTraces } from "./trace-repair.mjs";
import { closeStaticServer, startStaticServer } from "./static-server.mjs";
import { traceReplayDurationMs } from "./trace-observation.mjs";
import { verifyTraceTarget } from "./visual-trigger-verifier.mjs";

const STRATEGY = "wavefront-verified-donor-reuse";
const DEFAULT_REPAIR_WAVES = 1;
const DEFAULT_REPAIR_ROUNDS = 3;
const DEFAULT_DONOR_LIMIT = 5;

export async function runWaveTraceSelection({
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
  repairWaves = DEFAULT_REPAIR_WAVES,
  repairRoundsPerWave = DEFAULT_REPAIR_ROUNDS,
  donorLimit = DEFAULT_DONOR_LIMIT,
  retryReportPath,
  checkpointOnly = false,
  traceNumbers,
  resume = false,
  verifySuite = verifyTraceTarget,
  repairTraces = repairFailedTraces
}) {
  if (resume) {
    throw new Error("wave selection resume is not implemented; start a new --run-dir");
  }
  if (checkpointOnly && !retryReportPath) {
    throw new Error("checkpoint-only selection requires --retry-report");
  }
  const waveLimit = Math.min(
    1,
    boundedInteger(repairWaves, 0, 10, DEFAULT_REPAIR_WAVES)
  );
  const roundLimit = boundedInteger(
    repairRoundsPerWave,
    1,
    18,
    DEFAULT_REPAIR_ROUNDS
  );
  const candidateLimit = boundedInteger(donorLimit, 1, 12, DEFAULT_DONOR_LIMIT);
  const root = resolve(outputDir);
  const paths = {
    ranking: join(root, "trace-ranking.json"),
    report: join(root, "selection-report.json"),
    workingSuite: join(root, "working-trace-suite.json"),
    selectedSuite: join(root, "selected-trace-suite.json"),
    selectedInstrumentation: join(root, "selected-instrumentation.json"),
    variants: join(root, "variants")
  };
  await mkdir(paths.variants, { recursive: true });
  if (await exists(paths.report)) {
    throw new Error(
      `selection report already exists at ${paths.report}; use a new --run-dir`
    );
  }

  const plan = createAdaptiveSelectionPlan(suite, instrumentation, {
    includeVisualFallback: true
  });
  const probeById = new Map(plan.probeCatalog.map((item) => [item.probeId, item]));
  const probeByTraceNumber = new Map(
    plan.probeCatalog.map((item) => [item.originalTraceNumber, item])
  );
  const requested = normalizeTraceNumbers(traceNumbers);
  let workingSuite = structuredClone(suite);
  const variants = [];
  const runtimeVariants = new Map();
  const currentVariantByTrace = new Map();
  const coveredProbeIds = new Set();
  const coverageOwner = new Map();
  let allowedTraceNumbers = requested ? new Set(requested) : null;

  const report = {
    version: 2,
    strategy: STRATEGY,
    status: "running",
    startedAt: new Date().toISOString(),
    sourceSuiteName: suite.name || null,
    sourceTraceCount: suite.traces.length,
    instrumentedProbeCount: plan.probeCatalog.length,
    configuration: {
      deterministicRuntimeVersion: DETERMINISTIC_RUNTIME_VERSION,
      discoveryRepairEnabled: false,
      repairWaves: waveLimit,
      repairRoundsPerWave: roundLimit,
      triggerInjectionFallbackWave: true,
      checkpointOnly: Boolean(checkpointOnly),
      triggerInjectionExecutions: 1,
      donorLimit: candidateLimit
    },
    excluded: plan.excluded,
    waves: [],
    iterations: [],
    variants,
    selected: [],
    coverage: [],
    artifacts: paths
  };

  if (retryReportPath) {
    const parentPath = resolve(retryReportPath);
    const parentReport = await readJson(parentPath);
    const parentRuntimeVersion =
      parentReport?.configuration?.deterministicRuntimeVersion || null;
    if (parentRuntimeVersion !== DETERMINISTIC_RUNTIME_VERSION) {
      throw new Error(
        `retry report deterministic runtime ${JSON.stringify(parentRuntimeVersion)} ` +
        `is incompatible with ${JSON.stringify(DETERMINISTIC_RUNTIME_VERSION)}; ` +
        "rerun discovery before inheriting coverage or donor variants"
      );
    }
    const parentWorkingPath = parentReport?.artifacts?.workingSuite;
    if (!parentWorkingPath || !(await exists(parentWorkingPath))) {
      throw new Error("retry report does not reference an existing working Trace Suite");
    }
    const parentWorking = await readJson(parentWorkingPath);
    if (parentWorking.traces?.length !== suite.traces.length) {
      throw new Error("retry report Trace Suite does not align with the supplied suite");
    }
    workingSuite = structuredClone(parentWorking);
    const unresolved = unique(
      (parentReport.iterations || [])
        .filter((item) => item.status === "unresolved")
        .map((item) => item.originalTraceNumber)
    ).filter((traceNumber) => {
      const probe = probeByTraceNumber.get(traceNumber);
      const covered = parentReport.coverage?.some(
        (item) => item.probeId === probe?.probeId && item.status === "covered"
      );
      return probe && !covered;
    });
    if (requested) {
      const unresolvedSet = new Set(unresolved);
      const invalid = requested.filter((value) => !unresolvedSet.has(value));
      if (invalid.length) {
        throw new Error(
          `retry trace number(s) are not unresolved and uncovered: ${invalid.join(", ")}`
        );
      }
      allowedTraceNumbers = new Set(requested);
    } else {
      allowedTraceNumbers = new Set(unresolved);
    }
    report.retry = {
      parentReportPath: parentPath,
      parentStatus: parentReport.status,
      scheduledTraceNumbers: [...allowedTraceNumbers]
    };
    for (const selected of parentReport.selected || []) {
      const traceNumber = Number(selected.originalTraceNumber);
      const parentVariant = (parentReport.variants || []).find(
        (item) => item.variantId === selected.variantId
      );
      const trace = parentVariant?.tracePath && await exists(parentVariant.tracePath)
        ? await readJson(parentVariant.tracePath)
        : workingSuite.traces[traceNumber - 1];
      if (!trace) continue;
      const passedProbeIds = normalizePassedProbeIds(
        selected.coveredProbeIds || [],
        probeById
      );
      if (!passedProbeIds.length) continue;
      const ownProbeId = probeByTraceNumber.get(traceNumber)?.probeId;
      const ownProbePassed = parentVariant?.ownProbePassed === true ||
        passedProbeIds.includes(ownProbeId);
      const variant = await persistVariant({
        root: paths.variants,
        sequence: variants.length + 1,
        originalTraceNumber: traceNumber,
        trace,
        passedProbeIds,
        ownProbePassed,
        wave: -1,
        phase: "parent",
        verificationPath: selected.verificationPath || null,
        stateSummary: parentVariant?.stateSummary ||
          "Imported probe-verified coverage provider from the parent run",
        stateNodes: buildVerifiedStateNodes(passedProbeIds, probeById),
        stateEvidence: parentVariant?.stateEvidence || null
      });
      variants.push(variant.metadata);
      runtimeVariants.set(variant.metadata.variantId, variant.runtime);
      currentVariantByTrace.set(traceNumber, variant.runtime);
      for (const probeId of passedProbeIds) {
        coveredProbeIds.add(probeId);
        coverageOwner.set(probeId, variant.metadata.variantId);
      }
    }
    for (const traceNumber of allowedTraceNumbers || []) {
      const parentVariant = [...(parentReport.variants || [])].reverse().find(
        (item) => Number(item.originalTraceNumber) === traceNumber &&
          item.tracePath && item.passedProbeIds?.length
      );
      if (!parentVariant || !(await exists(parentVariant.tracePath))) continue;
      const trace = await readJson(parentVariant.tracePath);
      const passedProbeIds = normalizePassedProbeIds(
        parentVariant.passedProbeIds || [],
        probeById
      );
      if (!passedProbeIds.length) continue;
      const ownProbeId = probeByTraceNumber.get(traceNumber)?.probeId;
      const variant = await persistVariant({
        root: paths.variants,
        sequence: variants.length + 1,
        originalTraceNumber: traceNumber,
        trace,
        passedProbeIds,
        ownProbePassed: parentVariant.ownProbePassed === true ||
          passedProbeIds.includes(ownProbeId),
        wave: -1,
        phase: "parent_current",
        verificationPath: parentVariant.verificationPath || null,
        stateSummary: parentVariant.stateSummary ||
          "Imported latest executed state from the parent run",
        stateNodes: buildVerifiedStateNodes(passedProbeIds, probeById),
        stateEvidence: parentVariant.stateEvidence || null
      });
      variants.push(variant.metadata);
      runtimeVariants.set(variant.metadata.variantId, variant.runtime);
      currentVariantByTrace.set(traceNumber, variant.runtime);
      workingSuite.traces[traceNumber - 1] = structuredClone(trace);
    }
    for (const traceNumber of allowedTraceNumbers || []) {
      if (currentVariantByTrace.has(traceNumber)) continue;
      const trace = workingSuite.traces[traceNumber - 1];
      const probe = probeByTraceNumber.get(traceNumber);
      if (!trace || !probe) continue;
      const parentIteration = [...(parentReport.iterations || [])].reverse().find(
        (item) => Number(item.originalTraceNumber) === traceNumber
      );
      const passedProbeIds = normalizePassedProbeIds(
        parentIteration?.passedProbeIds || [],
        probeById
      );
      const variant = await persistVariant({
        root: paths.variants,
        sequence: variants.length + 1,
        originalTraceNumber: traceNumber,
        trace,
        passedProbeIds,
        ownProbePassed: false,
        wave: -1,
        phase: "parent_uncovered",
        verificationPath: parentIteration?.verificationPath || null,
        stateSummary: "Imported unresolved Trace from the parent run",
        stateNodes: buildVerifiedStateNodes(passedProbeIds, probeById),
        stateEvidence: null
      });
      variant.runtime.result = {
        traceName: trace.name,
        probeId: probe.probeId,
        status: parentIteration?.ownProbe?.status || "failed",
        reason: parentIteration?.ownProbe?.reason || "uncovered in parent run",
        passedProbeIds,
        observedProbeIds: parentIteration?.observedProbeIds || [],
        probeRecords: {},
        runtimeErrors: []
      };
      variants.push(variant.metadata);
      runtimeVariants.set(variant.metadata.variantId, variant.runtime);
      currentVariantByTrace.set(traceNumber, variant.runtime);
    }
    for (const traceNumber of allowedTraceNumbers || []) {
      const currentVariant = currentVariantByTrace.get(traceNumber);
      if (!currentVariant || currentVariant.result) continue;
      const probe = probeByTraceNumber.get(traceNumber);
      const parentIteration = [...(parentReport.iterations || [])].reverse().find(
        (item) => Number(item.originalTraceNumber) === traceNumber
      );
      currentVariant.result = {
        traceName: currentVariant.traceName,
        probeId: probe?.probeId || null,
        status: parentIteration?.ownProbe?.status || "failed",
        reason: parentIteration?.ownProbe?.reason || "uncovered in parent run",
        passedProbeIds: structuredClone(currentVariant.passedProbeIds || []),
        observedProbeIds: structuredClone(parentIteration?.observedProbeIds || []),
        probeRecords: {},
        runtimeErrors: []
      };
    }
  }

  await Promise.all([
    writeJson(paths.ranking, plan),
    writeJson(paths.workingSuite, workingSuite),
    writeJson(paths.report, report)
  ]);

  let preparedRuntimeRoot = runtimeRoot || instrumentation.instrumentedRoot || null;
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

    if (!checkpointOnly) {
    const discovery = newWave(0, "discovery", coveredProbeIds.size);
    report.waves.push(discovery);
    console.log(
      `[select-traces] wave 0 discovery: replay without repair; starting coverage ` +
      `${coveredProbeIds.size}/${plan.probeCatalog.length}`
    );
    for (const ranked of plan.eligibleRanking) {
      if (allowedTraceNumbers && !allowedTraceNumbers.has(ranked.originalTraceNumber)) {
        continue;
      }
      const probe = probeById.get(ranked.probeId);
      const traceNumber = ranked.originalTraceNumber;
      if (coveredProbeIds.has(probe.probeId)) {
        const iteration = skippedIteration({
          wave: 0,
          phase: "discovery",
          ranked,
          probe,
          coverageOwner,
          runtimeVariants
        });
        discovery.iterations.push(iteration);
        report.iterations.push(iteration);
        console.log(
          `[select-traces] wave 0 skip rank ${ranked.eligibleRank} trace ` +
          `${traceNumber} ${probe.traceName}: target already covered`
        );
        await checkpointState({ report, paths, workingSuite, plan, variants,
          runtimeVariants, coveredProbeIds, coverageOwner });
        continue;
      }
      const trace = structuredClone(workingSuite.traces[probe.originalIndex]);
      const previousVariant = currentVariantByTrace.get(traceNumber) || null;
      const iterationDir = join(
        root,
        "waves",
        "wave-00-discovery",
        traceStem(ranked, traceNumber, suite.traces.length, trace.name)
      );
      await mkdir(join(iterationDir, "replay-artifacts"), { recursive: true });
      console.log(
        `[select-traces] wave 0 replay rank ${ranked.eligibleRank}/${plan.eligibleRanking.length} ` +
        `trace ${traceNumber} ${trace.name}`
      );
      let execution;
      try {
        execution = await verifyTraceVariant({
          profile,
          verifySuite,
          baseSuite: workingSuite,
          trace,
          traceNumber,
          instrumentation,
          url: targetUrl,
          path,
          headed,
          outputDir: join(iterationDir, "replay-artifacts")
        });
      } catch (error) {
        console.warn(
          `[select-traces] wave 0 trace ${traceNumber} replay failed: ${error.message}`
        );
        execution = failedExecution({ trace, traceNumber, probe, error });
      }
      const verificationPath = await writeJson(
        join(iterationDir, "verification.json"),
        execution.verification
      );
      const registered = await registerExecution({
        variants,
        runtimeVariants,
        currentVariantByTrace,
        workingSuite,
        paths,
        plan,
        probeById,
        coveredProbeIds,
        coverageOwner,
        traceNumber,
        trace,
        result: execution.result,
        wave: 0,
        phase: "discovery",
        verificationPath,
        sourceVariantId: previousVariant?.variantId || null,
        stateSummary: discoveryStateSummary(trace, execution.result),
        stateEvidence: previousVariant?.stateEvidence || null
      });
      const iteration = completedIteration({
        wave: 0,
        phase: "discovery",
        ranked,
        probe,
        result: execution.result,
        registered,
        verificationPath,
        repair: null
      });
      discovery.iterations.push(iteration);
      report.iterations.push(iteration);
      console.log(
        `[select-traces] wave 0 trace ${traceNumber} own=${registered.ownProbePassed ? "pass" : "fail"}; ` +
        `new coverage ${registered.newlyCoveredProbeIds.length}, total ` +
        `${coveredProbeIds.size}/${plan.probeCatalog.length}`
      );
      await checkpointState({ report, paths, workingSuite, plan, variants,
        runtimeVariants, coveredProbeIds, coverageOwner });
    }
    finalizeWave(discovery, coveredProbeIds.size);
    await checkpointState({ report, paths, workingSuite, plan, variants,
      runtimeVariants, coveredProbeIds, coverageOwner });

    for (let waveNumber = 1; waveNumber <= waveLimit; waveNumber++) {
      if (coveredProbeIds.size === plan.probeCatalog.length) break;
      const wave = newWave(waveNumber, "repair", coveredProbeIds.size);
      report.waves.push(wave);
      let advancedVariants = 0;
      console.log(
        `[select-traces] wave ${waveNumber} repair: reuse-first, at most ` +
        `${roundLimit} replay(s) per target`
      );
      for (const ranked of plan.eligibleRanking) {
        if (allowedTraceNumbers && !allowedTraceNumbers.has(ranked.originalTraceNumber)) {
          continue;
        }
        const probe = probeById.get(ranked.probeId);
        const traceNumber = ranked.originalTraceNumber;
        if (coveredProbeIds.has(probe.probeId)) {
          const iteration = skippedIteration({
            wave: waveNumber,
            phase: "repair",
            ranked,
            probe,
            coverageOwner,
            runtimeVariants
          });
          wave.iterations.push(iteration);
          report.iterations.push(iteration);
          continue;
        }
        const baseVariant = currentVariantByTrace.get(traceNumber);
        if (!baseVariant) continue;
        const donors = rankDonorVariants({
          targetProbe: probe,
          targetTrace: baseVariant.trace,
          variants: [...runtimeVariants.values()],
          plan,
          limit: candidateLimit,
          excludedVariantIds: baseVariant.usedDonorVariantIds || []
        });
        const iterationDir = join(
          root,
          "waves",
          `wave-${String(waveNumber).padStart(2, "0")}-repair`,
          traceStem(ranked, traceNumber, suite.traces.length, probe.traceName)
        );
        const repairDir = join(iterationDir, "repair");
        await mkdir(repairDir, { recursive: true });
        console.log(
          `[select-traces] wave ${waveNumber} repair trace ${traceNumber} ` +
          `${probe.traceName}; donor candidates ${donors.length}`
        );
        const repairSuite = structuredClone(workingSuite);
        repairSuite.traces[probe.originalIndex] = structuredClone(baseVariant.trace);
        try {
        const repairOutput = await repairTraces({
          profile,
          sourceRoot,
          suite: repairSuite,
          verification: compactVerification(baseVariant.result),
          instrumentation,
          runtimeRoot: preparedRuntimeRoot,
          path,
          port: 0,
          autoBuild: false,
          outputDir: repairDir,
          maxRounds: roundLimit,
          traceNumbers: [traceNumber],
          donorVariants: donors,
          initialStateEvidence: baseVariant.stateEvidence || null,
          stateBootstrapPolicy: "forbid"
        });
        const repairResult = repairOutput.report.results.find(
          (item) => item.traceNumber === traceNumber
        );
        const roundVariantIds = [];
        const roundNewlyCoveredProbeIds = [];
        let sourceVariantId = baseVariant.variantId;
        for (const round of repairResult?.rounds || []) {
          if (!round.tracePath || !(await exists(round.tracePath)) ||
              !Array.isArray(round.finalProbe?.passedProbeIds) ||
              round.finalProbe.passedProbeIds.length === 0) {
            continue;
          }
          const replayTrace = await readJson(round.tracePath);
          const roundTrace = {
            ...replayTrace,
            events: (replayTrace.events || []).filter(
              (event) => event.type !== "screenshot"
            )
          };
          const roundRegistered = await registerExecution({
            variants,
            runtimeVariants,
            currentVariantByTrace,
            workingSuite,
            paths,
            plan,
            probeById,
            coveredProbeIds,
            coverageOwner,
            traceNumber,
            trace: roundTrace,
            result: round.finalProbe,
            wave: waveNumber,
            phase: "repair_round",
            verificationPath: join(dirname(round.tracePath), "trigger-verification.json"),
            sourceVariantId,
            reuseDecision: repairResult?.reuseDecision || null,
            stateSummary: round.review?.progress?.stateSummary || null,
            stateEvidence: repairRoundStateEvidence(round)
          });
          sourceVariantId = roundRegistered.variantId;
          roundVariantIds.push(roundRegistered.variantId);
          roundNewlyCoveredProbeIds.push(...roundRegistered.newlyCoveredProbeIds);
        }
        const repairedTrace = structuredClone(
          repairResult?.trace || repairOutput.traceSuite.traces[probe.originalIndex]
        );
        const verificationDir = join(iterationDir, "final-replay-artifacts");
        await mkdir(verificationDir, { recursive: true });
        const execution = await verifyTraceVariant({
          profile,
          verifySuite,
          baseSuite: workingSuite,
          trace: repairedTrace,
          traceNumber,
          instrumentation,
          url: targetUrl,
          path,
          headed,
          outputDir: verificationDir
        });
        const verificationPath = await writeJson(
          join(iterationDir, "final-verification.json"),
          execution.verification
        );
        const stateSummary = latestRepairStateSummary(repairResult) ||
          discoveryStateSummary(repairedTrace, execution.result);
        const stateEvidence = latestRepairStateEvidence(repairResult);
        const registered = await registerExecution({
          variants,
          runtimeVariants,
          currentVariantByTrace,
          workingSuite,
          paths,
          plan,
          probeById,
          coveredProbeIds,
          coverageOwner,
          traceNumber,
          trace: repairedTrace,
          result: execution.result,
          wave: waveNumber,
          phase: "repair",
          verificationPath,
          sourceVariantId,
          reuseDecision: repairResult?.reuseDecision || null,
          stateSummary,
          stateEvidence
        });
        registered.newlyCoveredProbeIds = unique([
          ...roundNewlyCoveredProbeIds,
          ...registered.newlyCoveredProbeIds
        ]);
        if (repairAdvanced(repairResult)) advancedVariants++;
        const repair = {
          status: repairResult?.status || "missing_result",
          resolution: repairResult?.resolution || repairResult?.error || null,
          reportPath: repairOutput.reportPath,
          rounds: repairResult?.rounds?.length || 0,
          reuseDecision: repairResult?.reuseDecision || null,
          donorVariantId: repairResult?.donorVariantId || null,
          donorCandidateIds: donors.map((item) => item.variantId),
          roundVariantIds
        };
        const iteration = completedIteration({
          wave: waveNumber,
          phase: "repair",
          ranked,
          probe,
          result: execution.result,
          registered,
          verificationPath,
          repair
        });
        wave.iterations.push(iteration);
        report.iterations.push(iteration);
        console.log(
          `[select-traces] wave ${waveNumber} trace ${traceNumber} ` +
          `own=${registered.ownProbePassed ? "pass" : "fail"}; new coverage ` +
          `${registered.newlyCoveredProbeIds.length}, total ` +
          `${coveredProbeIds.size}/${plan.probeCatalog.length}`
        );
        await checkpointState({ report, paths, workingSuite, plan, variants,
          runtimeVariants, coveredProbeIds, coverageOwner });
        } catch (error) {
          console.warn(
            `[select-traces] wave ${waveNumber} trace ${traceNumber} repair failed: ` +
            error.message
          );
          const iteration = {
            wave: waveNumber,
            phase: "repair",
            eligibleRank: ranked.eligibleRank,
            originalRank: ranked.rank,
            originalTraceNumber: traceNumber,
            traceName: probe.traceName,
            probeId: probe.probeId,
            targetId: probe.targetId,
            difficultyScore: ranked.difficultyScore,
            status: "unresolved",
            replayed: false,
            variantId: baseVariant.variantId,
            repair: {
              status: "error",
              error: error.message,
              rounds: 0,
              donorCandidateIds: donors.map((item) => item.variantId)
            },
            ownProbe: {
              status: baseVariant.result?.status || "failed",
              reason: baseVariant.result?.reason || error.message,
              passed: false
            },
            observedProbeIds: baseVariant.result?.observedProbeIds || [],
            passedProbeIds: baseVariant.passedProbeIds,
            newlyCoveredProbeIds: []
          };
          wave.iterations.push(iteration);
          report.iterations.push(iteration);
          await checkpointState({ report, paths, workingSuite, plan, variants,
            runtimeVariants, coveredProbeIds, coverageOwner });
        }
      }
      finalizeWave(wave, coveredProbeIds.size, advancedVariants);
      if (wave.newlyCoveredProbes === 0 && advancedVariants === 0) {
        wave.stopReason = "no new coverage and no reported trace progress";
        await checkpointState({ report, paths, workingSuite, plan, variants,
          runtimeVariants, coveredProbeIds, coverageOwner });
        console.log(
          `[select-traces] stopping after wave ${waveNumber}: no coverage or state progress`
        );
        break;
      }
      await checkpointState({ report, paths, workingSuite, plan, variants,
        runtimeVariants, coveredProbeIds, coverageOwner });
    }

    }

    if ((checkpointOnly || waveLimit > 0) &&
        coveredProbeIds.size < plan.probeCatalog.length) {
      const injectionWave = newWave(2, "trigger_injection", coveredProbeIds.size);
      report.waves.push(injectionWave);
      console.log(
        "[select-traces] wave 2 trigger-condition fallback: one-shot direct condition injection"
      );
      for (const ranked of plan.eligibleRanking) {
        if (allowedTraceNumbers &&
            !allowedTraceNumbers.has(ranked.originalTraceNumber)) {
          continue;
        }
        const probe = probeById.get(ranked.probeId);
        const traceNumber = ranked.originalTraceNumber;
        if (coveredProbeIds.has(probe.probeId)) {
          const iteration = skippedIteration({
            wave: 2,
            phase: "trigger_injection",
            ranked,
            probe,
            coverageOwner,
            runtimeVariants
          });
          injectionWave.iterations.push(iteration);
          report.iterations.push(iteration);
          continue;
        }
        const baseVariant = currentVariantByTrace.get(traceNumber);
        if (!baseVariant) continue;
        const iterationDir = join(
          root,
          "waves",
          "wave-02-trigger-injection",
          traceStem(ranked, traceNumber, suite.traces.length, probe.traceName)
        );
        const repairDir = join(iterationDir, "repair");
        await mkdir(repairDir, { recursive: true });
        console.log(
          `[select-traces] wave 2 trigger injection trace ${traceNumber} ${probe.traceName}`
        );
        const repairSuite = structuredClone(workingSuite);
        repairSuite.traces[probe.originalIndex] =
          structuredClone(baseVariant.trace);
        try {
          const repairOutput = await repairTraces({
            profile,
            sourceRoot,
            suite: repairSuite,
            verification: compactVerification(baseVariant.result),
            instrumentation,
            runtimeRoot: preparedRuntimeRoot,
            path,
            port: 0,
            autoBuild: false,
            outputDir: repairDir,
            maxRounds: roundLimit,
            traceNumbers: [traceNumber],
            donorVariants: [],
            initialStateEvidence: null,
            stateBootstrapPolicy: "require"
          });
          const repairResult = repairOutput.report.results.find(
            (item) => item.traceNumber === traceNumber
          );
          if (repairResult?.status === "trigger_injection_ineligible") {
            const failureClassification = normalizeWave2FailureClassification(
              repairResult.failureClassification,
              repairResult.resolution
            );
            const iteration = {
              wave: 2,
              phase: "trigger_injection",
              eligibleRank: ranked.eligibleRank,
              originalRank: ranked.rank,
              originalTraceNumber: traceNumber,
              traceName: probe.traceName,
              probeId: probe.probeId,
              targetId: probe.targetId,
              difficultyScore: ranked.difficultyScore,
              status: "unresolved",
              replayed: false,
              variantId: baseVariant.variantId,
              repair: {
                status: "trigger_injection_ineligible",
                resolution: repairResult.resolution,
                reportPath: repairOutput.reportPath,
                rounds: 0,
                stateBootstrap: repairResult.stateBootstrap,
                stateBootstrapPolicy: "required",
                failureClassification
              },
              failureClassification,
              ownProbe: {
                status: baseVariant.result?.status || "failed",
                reason: repairResult.resolution,
                passed: false
              },
              observedProbeIds: baseVariant.result?.observedProbeIds || [],
              passedProbeIds: baseVariant.passedProbeIds,
              newlyCoveredProbeIds: []
            };
            injectionWave.iterations.push(iteration);
            report.iterations.push(iteration);
            console.log(
              `[select-traces] wave 2 trace ${traceNumber} trigger injection ineligible: ` +
              repairResult.resolution
            );
            await checkpointState({ report, paths, workingSuite, plan, variants,
              runtimeVariants, coveredProbeIds, coverageOwner });
            continue;
          }
          const executedRound = [...(repairResult?.rounds || [])]
            .reverse()
            .find((round) => round?.tracePath && round?.finalProbe);
          if (!executedRound) {
            throw new Error(
              repairResult?.error ||
              repairResult?.resolution ||
              "trigger injection produced no executed verification"
            );
          }
          const executionContext = triggerInjectionExecutionContext(repairResult);
          if (!executionContext) {
            throw new Error("trigger injection did not persist its execution context");
          }
          const repairedTrace = structuredClone(
            repairResult?.trace ||
            repairOutput.traceSuite.traces[probe.originalIndex]
          );
          repairedTrace.benchmarkExecutionContext = executionContext;
          const verificationPath = join(
            dirname(executedRound.tracePath),
            "trigger-verification.json"
          );
          const registered = await registerExecution({
            variants,
            runtimeVariants,
            currentVariantByTrace,
            workingSuite,
            paths,
            plan,
            probeById,
            coveredProbeIds,
            coverageOwner,
            traceNumber,
            trace: repairedTrace,
            result: executedRound.finalProbe,
            wave: 2,
            phase: "trigger_injection",
            verificationPath,
            sourceVariantId: baseVariant.variantId,
            reuseDecision: null,
            stateSummary:
              executedRound.review?.progress?.stateSummary ||
              "one-shot trigger-condition injection execution",
            stateEvidence: repairRoundStateEvidence(executedRound)
          });
          const repair = {
            status: repairResult?.status || "missing_result",
            resolution:
              repairResult?.resolution || repairResult?.error || null,
            reportPath: repairOutput.reportPath,
            rounds: repairResult?.rounds?.length || 0,
            stateBootstrap: repairResult?.stateBootstrap || null,
            executionContext,
            failureClassification: repairResult?.failureClassification || null
          };
          const iteration = completedIteration({
            wave: 2,
            phase: "trigger_injection",
            ranked,
            probe,
            result: executedRound.finalProbe,
            registered,
            verificationPath,
            repair
          });
          injectionWave.iterations.push(iteration);
          report.iterations.push(iteration);
          console.log(
            `[select-traces] wave 2 trace ${traceNumber} ` +
            `own=${registered.ownProbePassed ? "pass" : "fail"}; new coverage ` +
            `${registered.newlyCoveredProbeIds.length}, total ` +
            `${coveredProbeIds.size}/${plan.probeCatalog.length}`
          );
          await checkpointState({ report, paths, workingSuite, plan, variants,
            runtimeVariants, coveredProbeIds, coverageOwner });
        } catch (error) {
          console.warn(
            `[select-traces] wave 2 trace ${traceNumber} trigger injection failed: ` +
            error.message
          );
          const iteration = {
            wave: 2,
            phase: "trigger_injection",
            eligibleRank: ranked.eligibleRank,
            originalRank: ranked.rank,
            originalTraceNumber: traceNumber,
            traceName: probe.traceName,
            probeId: probe.probeId,
            targetId: probe.targetId,
            difficultyScore: ranked.difficultyScore,
            status: "unresolved",
            replayed: false,
            variantId: baseVariant.variantId,
            repair: {
              status: "error",
              error: error.message,
              rounds: 0,
              stateBootstrapPolicy: "required",
              failureClassification: normalizeWave2FailureClassification(
                null,
                error.message
              )
            },
            failureClassification: normalizeWave2FailureClassification(
              null,
              error.message
            ),
            ownProbe: {
              status: baseVariant.result?.status || "failed",
              reason: baseVariant.result?.reason || error.message,
              passed: false
            },
            observedProbeIds: baseVariant.result?.observedProbeIds || [],
            passedProbeIds: baseVariant.passedProbeIds,
            newlyCoveredProbeIds: []
          };
          injectionWave.iterations.push(iteration);
          report.iterations.push(iteration);
          await checkpointState({ report, paths, workingSuite, plan, variants,
            runtimeVariants, coveredProbeIds, coverageOwner });
        }
      }
      finalizeWave(injectionWave, coveredProbeIds.size);
      await checkpointState({ report, paths, workingSuite, plan, variants,
        runtimeVariants, coveredProbeIds, coverageOwner });
    }

    const finalSelection = greedyVariantCover({
      variants: [...runtimeVariants.values()],
      targetProbeIds: coveredProbeIds
    });
    const finalArtifacts = buildFinalArtifacts({
      suite,
      instrumentation,
      selectedVariants: finalSelection.selected,
      assignments: finalSelection.assignments,
      probeById
    });
    report.status = coveredProbeIds.size === plan.probeCatalog.length
      ? "completed"
      : "completed_with_uncovered";
    report.completedAt = new Date().toISOString();
    updateReportViews({
      report,
      plan,
      variants,
      runtimeVariants,
      coveredProbeIds,
      coverageOwner: finalSelection.assignments,
      selectedVariants: finalSelection.selected
    });
    await Promise.all([
      writeJson(paths.report, report),
      writeJson(paths.workingSuite, workingSuite),
      writeJson(paths.selectedSuite, finalArtifacts.traceSuite),
      writeJson(paths.selectedInstrumentation, finalArtifacts.instrumentation)
    ]);
    return {
      plan,
      report,
      reportPath: paths.report,
      traceSuite: finalArtifacts.traceSuite,
      traceSuitePath: paths.selectedSuite,
      instrumentation: finalArtifacts.instrumentation,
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
      variants,
      runtimeVariants,
      coveredProbeIds,
      coverageOwner,
      selectedVariants: uniqueOwners(coverageOwner, runtimeVariants)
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

function failedExecution({ trace, traceNumber, probe, error }) {
  const result = {
    index: traceNumber - 1,
    traceName: trace.name,
    purpose: trace.purpose || "",
    probeId: probe.probeId,
    assertion: probe.assertion,
    status: "failed",
    reason: `replay execution failed: ${error.message}`,
    passedProbeIds: [],
    failedProbeIds: [probe.probeId],
    observedProbeIds: [],
    probeResults: [],
    probeRecords: {},
    runtimeErrors: [error.message]
  };
  return {
    result,
    verification: {
      version: 1,
      summary: { total: 1, passed: 0, failed: 1 },
      results: [result]
    }
  };
}

async function verifyTraceVariant({
  profile,
  verifySuite,
  baseSuite,
  trace,
  traceNumber,
  instrumentation,
  url,
  path,
  headed,
  outputDir
}) {
  const candidateSuite = structuredClone(baseSuite);
  candidateSuite.traces[traceNumber - 1] = structuredClone(trace);
  const executionContext = trace.benchmarkExecutionContext || null;
  const verification = await verifySuite({
    profile,
    suite: candidateSuite,
    instrumentation,
    traceNumber,
    root: executionContext?.runtimeRoot || null,
    url: executionContext?.mode === "trigger_condition" ? null : url,
    path,
    port: 0,
    autoBuild: false,
    headed,
    outputDir,
    traceNumbers: [traceNumber]
  });
  const result = verification.results?.find(
    (item) => item.index === traceNumber - 1 && item.traceName === trace.name
  ) || verification.results?.find((item) => item.traceName === trace.name);
  if (!result) {
    throw new Error(`verification did not return trace ${traceNumber} ${trace.name}`);
  }
  return { verification, result };
}

async function registerExecution({
  variants,
  runtimeVariants,
  currentVariantByTrace,
  workingSuite,
  paths,
  plan,
  probeById,
  coveredProbeIds,
  coverageOwner,
  traceNumber,
  trace,
  result,
  wave,
  phase,
  verificationPath,
  sourceVariantId = null,
  reuseDecision = null,
  stateSummary = null,
  stateEvidence = null
}) {
  const probe = plan.probeCatalog.find(
    (item) => item.originalTraceNumber === traceNumber
  );
  const sourceVariant = sourceVariantId
    ? runtimeVariants.get(sourceVariantId)
    : null;
  const usedDonorVariantIds = unique([
    ...(sourceVariant?.usedDonorVariantIds || []),
    reuseDecision?.donorVariantId
  ].filter(Boolean));
  const passedProbeIds = normalizePassedProbeIds(result.passedProbeIds || [], probeById);
  const ownProbePassed = passedProbeIds.includes(probe.probeId);
  const variant = await persistVariant({
    root: paths.variants,
    sequence: variants.length + 1,
    originalTraceNumber: traceNumber,
    trace,
    passedProbeIds,
    ownProbePassed,
    wave,
    phase,
    verificationPath,
    sourceVariantId,
    reuseDecision,
    usedDonorVariantIds,
    stateSummary,
    stateNodes: buildVerifiedStateNodes(passedProbeIds, probeById),
    stateEvidence
  });
  variant.runtime.result = structuredClone(result);
  variants.push(variant.metadata);
  runtimeVariants.set(variant.metadata.variantId, variant.runtime);
  currentVariantByTrace.set(traceNumber, variant.runtime);
  workingSuite.traces[traceNumber - 1] = structuredClone(trace);
  const newlyCoveredProbeIds = [];
  for (const probeId of passedProbeIds) {
    if (coveredProbeIds.has(probeId)) continue;
    coveredProbeIds.add(probeId);
    coverageOwner.set(probeId, variant.metadata.variantId);
    newlyCoveredProbeIds.push(probeId);
  }
  return {
    variantId: variant.metadata.variantId,
    ownProbePassed,
    passedProbeIds,
    newlyCoveredProbeIds
  };
}

async function persistVariant({
  root,
  sequence,
  originalTraceNumber,
  trace,
  passedProbeIds,
  ownProbePassed,
  wave,
  phase,
  verificationPath,
  sourceVariantId = null,
  reuseDecision = null,
  usedDonorVariantIds = [],
  stateSummary = null,
  stateNodes = [],
  stateEvidence = null
}) {
  const variantId = `v${String(sequence).padStart(4, "0")}-w${wave}-t${String(
    originalTraceNumber
  ).padStart(3, "0")}-${safeName(trace.name)}`;
  const tracePath = await writeJson(join(root, `${variantId}.json`), trace);
  const metadata = {
    variantId,
    originalTraceNumber,
    traceName: trace.name,
    purpose: trace.purpose || "",
    wave,
    phase,
    sourceVariantId,
    reuseDecision,
    usedDonorVariantIds,
    tracePath,
    verificationPath,
    ownProbePassed,
    passedProbeIds,
    stateSummary,
    stateNodes,
    stateEvidence,
    randomSeed: trace.target?.randomSeed ?? trace.randomSeed ?? null,
    viewport: trace.viewport,
    eventCount: trace.events?.length || 0,
    replayDurationMs: traceDuration(trace),
    executionContext: trace.benchmarkExecutionContext
      ? structuredClone(trace.benchmarkExecutionContext)
      : null
  };
  return {
    metadata,
    runtime: {
      ...metadata,
      trace: structuredClone(trace),
      result: null
    }
  };
}

export function rankDonorVariants({
  targetProbe,
  targetTrace,
  variants,
  plan,
  limit,
  excludedVariantIds = []
}) {
  const targetText = searchableText(targetProbe, targetTrace);
  const targetTokens = tokenize(targetText);
  const targetPrerequisiteTokens = tokenize(prerequisiteText(targetProbe));
  const excluded = new Set(excludedVariantIds);
  const ranked = variants
    .filter((variant) =>
      variant.originalTraceNumber !== targetProbe.originalTraceNumber &&
      !excluded.has(variant.variantId) &&
      variant.passedProbeIds.length > 0
    )
    .map((variant) => {
      const donorProbe = plan.probeCatalog.find(
        (item) => item.originalTraceNumber === variant.originalTraceNumber
      );
      const probeStateNodes = variant.stateNodes?.length
        ? variant.stateNodes
        : buildVerifiedStateNodes(variant.passedProbeIds, new Map(
            plan.probeCatalog.map((item) => [item.probeId, item])
          ));
      const executedStateNode = executedVisualStateNode(variant);
      const stateNodes = executedStateNode
        ? [executedStateNode, ...probeStateNodes]
        : probeStateNodes;
      const matchedStateNodes = stateNodes
        .map((node) => {
          const nodeTokens = tokenize(stateNodeText(node));
          const prerequisiteShared = tokenOverlap(targetPrerequisiteTokens, nodeTokens);
          const semanticShared = tokenOverlap(targetTokens, nodeTokens);
          return {
            ...node,
            matchScore: prerequisiteShared * 100 + semanticShared * 10,
            prerequisiteShared,
            semanticShared
          };
        })
        .sort((a, b) => b.matchScore - a.matchScore)
        .slice(0, 8);
      const shared = tokenOverlap(targetTokens, tokenize(searchableText(
        donorProbe,
        variant.trace,
        variant.stateSummary
      )));
      const donorTokens = tokenize(searchableText(
        donorProbe,
        variant.trace,
        variant.stateSummary
      ));
      const semanticSimilarity = shared / Math.sqrt(
        Math.max(1, targetTokens.size * donorTokens.size)
      );
      const prerequisiteShared = tokenOverlap(targetPrerequisiteTokens, donorTokens);
      const prerequisiteSimilarity = prerequisiteShared / Math.sqrt(
        Math.max(1, targetPrerequisiteTokens.size * donorTokens.size)
      );
      const bestStateScore = matchedStateNodes[0]?.matchScore || 0;
      const score = semanticSimilarity * 600 + prerequisiteSimilarity * 1400 +
        shared * 2 + prerequisiteShared * 4 +
        bestStateScore * 3 +
        (variant.ownProbePassed ? 400 : 0) +
        Math.min(8, variant.passedProbeIds.length / 10) -
        traceDuration(variant.trace) / 60000;
      return { variant, score, matchedStateNodes };
    })
    .filter(({ variant, matchedStateNodes }) =>
      variant.ownProbePassed ||
      (matchedStateNodes[0]?.matchScore || 0) > 0
    )
    .sort((a, b) => b.score - a.score);
  const bestByOriginalTrace = new Map();
  for (const candidate of ranked) {
    if (!bestByOriginalTrace.has(candidate.variant.originalTraceNumber)) {
      bestByOriginalTrace.set(candidate.variant.originalTraceNumber, candidate);
    }
  }
  return [...bestByOriginalTrace.values()]
    .slice(0, limit)
    .map(({ variant, matchedStateNodes }) => ({
      variantId: variant.variantId,
      originalTraceNumber: variant.originalTraceNumber,
      traceName: variant.traceName,
      purpose: variant.purpose,
      wave: variant.wave,
      ownProbePassed: variant.ownProbePassed,
      donorConfidence: variant.ownProbePassed
        ? "complete_trace"
        : "probe_verified_partial",
      executedStateEvidence: compactExecutedStateEvidence(variant.stateEvidence),
      passedProbeIds: variant.passedProbeIds,
      stateSummary: variant.stateSummary,
      matchedStateNodes,
      candidateCutoffs: replayCandidateCutoffs(variant.trace),
      trace: structuredClone(variant.trace)
    }));
}

function greedyVariantCover({ variants, targetProbeIds }) {
  const remaining = new Set(targetProbeIds);
  const selected = [];
  const assignments = new Map();
  const candidates = variants.filter((variant) =>
    variant.passedProbeIds.some((probeId) => remaining.has(probeId))
  );
  while (remaining.size > 0) {
    let best = null;
    let bestIds = [];
    for (const variant of candidates) {
      if (selected.some((item) => item.variantId === variant.variantId)) continue;
      const ids = variant.passedProbeIds.filter((probeId) => remaining.has(probeId));
      if (!ids.length) continue;
      if (!best || ids.length > bestIds.length ||
          (ids.length === bestIds.length &&
           traceDuration(variant.trace) < traceDuration(best.trace))) {
        best = variant;
        bestIds = ids;
      }
    }
    if (!best) break;
    selected.push(best);
    for (const probeId of bestIds) {
      remaining.delete(probeId);
      assignments.set(probeId, best.variantId);
    }
  }
  return { selected, assignments, uncovered: [...remaining] };
}

function buildFinalArtifacts({
  suite,
  instrumentation,
  selectedVariants,
  assignments,
  probeById
}) {
  const duplicateCounts = new Map();
  const traces = [];
  const scenarios = [];
  const probePlans = [];
  const triggerSpecs = [];
  const entries = [];
  for (const variant of selectedVariants) {
    const originalIndex = variant.originalTraceNumber - 1;
    const count = duplicateCounts.get(variant.traceName) || 0;
    duplicateCounts.set(variant.traceName, count + 1);
    const outputName = count === 0
      ? variant.traceName
      : `${variant.traceName}--${variant.variantId}`;
    const assignedTargets = [...assignments.entries()]
      .filter(([, variantId]) => variantId === variant.variantId)
      .map(([probeId]) => probeById.get(probeId)?.targetId)
      .filter(Boolean);
    const trace = structuredClone(variant.trace);
    trace.name = outputName;
    trace.coverage = unique([...(trace.coverage || []), ...assignedTargets]);
    traces.push(trace);
    if (suite.scenarios) scenarios.push(structuredClone(suite.scenarios[originalIndex]));
    if (suite.probePlans) {
      const value = structuredClone(suite.probePlans[originalIndex]);
      value.traceName = outputName;
      probePlans.push(value);
    }
    if (suite.triggerSpecs) {
      const value = structuredClone(suite.triggerSpecs[originalIndex]);
      value.traceName = outputName;
      triggerSpecs.push(value);
    }
    const entry = structuredClone(instrumentation.entries[originalIndex]);
    entry.traceName = outputName;
    entries.push(entry);
  }
  const traceSuite = {
    ...suite,
    name: `${suite.name || "trace-suite"}-selected`,
    traces,
    scenarios,
    probePlans,
    triggerSpecs,
    selectionVersion: 2,
    selection: {
      strategy: STRATEGY,
      sourceTraceCount: suite.traces.length,
      selectedTraceCount: selectedVariants.length,
      selectedVariantIds: selectedVariants.map((item) => item.variantId),
      coverageAssignments: Object.fromEntries(assignments)
    }
  };
  const selectedInstrumentation = {
    ...instrumentation,
    entries,
    summary: {
      total: entries.length,
      instrumented: entries.filter((entry) => entry.status === "instrumented").length,
      single_probe: entries.filter(
        (entry) => entry.verificationMode === "single_probe"
      ).length,
      requirement_missing: entries.filter(
        (entry) => entry.status === "requirement_missing"
      ).length,
      composite_required: entries.filter(
        (entry) => entry.status === "composite_required"
      ).length,
      visual_fallback: entries.filter(
        (entry) => entry.status === "visual_fallback"
      ).length,
      skipped: entries.filter(
        (entry) => ["skip", "requirement_missing", "composite_required"].includes(entry.status)
      ).length
    },
    selection: {
      strategy: STRATEGY,
      selectedVariantIds: selectedVariants.map((item) => item.variantId)
    }
  };
  return { traceSuite, instrumentation: selectedInstrumentation };
}

async function checkpointState({
  report,
  paths,
  workingSuite,
  plan,
  variants,
  runtimeVariants,
  coveredProbeIds,
  coverageOwner
}) {
  updateReportViews({
    report,
    plan,
    variants,
    runtimeVariants,
    coveredProbeIds,
    coverageOwner,
    selectedVariants: uniqueOwners(coverageOwner, runtimeVariants)
  });
  await Promise.all([
    writeJson(paths.report, report),
    writeJson(paths.workingSuite, workingSuite)
  ]);
}

function updateReportViews({
  report,
  plan,
  variants,
  runtimeVariants,
  coveredProbeIds,
  coverageOwner,
  selectedVariants
}) {
  const selectedById = new Map(selectedVariants.map((item) => [item.variantId, item]));
  const wave2FailureByProbeId = new Map();
  for (const iteration of report.iterations) {
    if (iteration.phase !== "trigger_injection" || iteration.status !== "unresolved") {
      continue;
    }
    const classification = iteration.failureClassification ||
      iteration.repair?.failureClassification;
    if (classification?.classification) {
      wave2FailureByProbeId.set(iteration.probeId, classification);
    }
  }
  report.variants = variants;
  report.selected = selectedVariants.map((variant, selectionIndex) => {
    const covered = plan.probeCatalog.filter(
      (probe) => coverageOwner.get(probe.probeId) === variant.variantId
    );
    return {
      selectionIndex,
      selectedTraceNumber: selectionIndex + 1,
      variantId: variant.variantId,
      originalTraceNumber: variant.originalTraceNumber,
      traceName: variant.traceName,
      repaired: ["repair", "repair_round", "trigger_injection"].includes(variant.phase),
      wave: variant.wave,
      coverageSource:
        variant.executionContext?.mode === "trigger_condition" ||
        variant.phase === "trigger_injection"
        ? "trigger_condition_injection"
        : variant.phase === "repair" || variant.phase === "repair_round"
          ? "repaired_replay"
          : "natural_replay",
      ownProbePassed: variant.ownProbePassed,
      verificationPath: variant.verificationPath,
      coveredProbeIds: covered.map((item) => item.probeId),
      coveredOriginalTraceNumbers: covered.map((item) => item.originalTraceNumber),
      coveredTargetIds: unique(covered.map((item) => item.targetId).filter(Boolean))
    };
  });
  report.coverage = [
    ...plan.probeCatalog.map((probe) => {
      const variantId = coverageOwner.get(probe.probeId) || null;
      const owner = selectedById.get(variantId) || runtimeVariants.get(variantId);
      const failureClassification = coveredProbeIds.has(probe.probeId)
        ? null
        : wave2FailureByProbeId.get(probe.probeId) || null;
      return {
        probeId: probe.probeId,
        targetId: probe.targetId,
        originalTraceNumber: probe.originalTraceNumber,
        originalTraceName: probe.traceName,
        verificationMode: probe.verificationMode || "source_probe",
        visualProbe: probe.visualProbe
          ? structuredClone(probe.visualProbe)
          : null,
        status: coveredProbeIds.has(probe.probeId)
          ? "covered"
          : failureClassification?.classification || "uncovered",
        failureClassification,
        selectedByVariantId: variantId,
        selectedByOriginalTraceNumber: owner?.originalTraceNumber || null,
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
      selectedByVariantId: null,
      selectedByOriginalTraceNumber: null,
      selectedByTraceName: null,
      scenario: item.scenario
    }))
  ];
  report.summary = {
    sourceTraces: plan.summary.sourceTraces,
    eligibleTraces: plan.probeCatalog.length,
    excludedTraces: plan.excluded.length,
    visualFallbackTraces:
      plan.probeCatalog.filter(
        (item) => item.verificationMode === "visual_fallback"
      ).length +
      plan.excluded.filter((item) => item.status === "visual_fallback").length,
    unmetRequirementTraces: plan.excluded.filter(
      (item) => item.status === "skip"
    ).length,
    wavesCompleted: report.waves.filter((wave) => wave.completedAt).length,
    processedCandidates: report.iterations.length,
    replayedCandidates: report.iterations.filter((item) => item.replayed).length,
    replayExecutions: report.iterations.filter((item) => item.replayed).length +
      report.iterations.reduce((sum, item) => sum + Number(item.repair?.rounds || 0), 0),
    repairInvocations: report.iterations.filter((item) => item.repair).length,
    selectedTraces: selectedVariants.length,
    variants: variants.length,
    redundantTraces: report.iterations.filter(
      (item) => item.status === "covered_without_replay"
    ).length,
    unresolvedCandidates: plan.probeCatalog.filter(
      (probe) => !coveredProbeIds.has(probe.probeId)
    ).length,
    coveredProbes: coveredProbeIds.size,
    uncoveredProbes: plan.probeCatalog.length - coveredProbeIds.size,
    codeIssueTargets: report.coverage.filter(
      (item) => item.status === "code_issue"
    ).length,
    replayTraceIssueTargets: report.coverage.filter(
      (item) => item.status === "replay_trace_issue"
    ).length
  };
}

function completedIteration({
  wave,
  phase,
  ranked,
  probe,
  result,
  registered,
  verificationPath,
  repair
}) {
  return {
    iteration: null,
    wave,
    phase,
    eligibleRank: ranked.eligibleRank,
    originalRank: ranked.rank,
    originalTraceNumber: probe.originalTraceNumber,
    traceName: probe.traceName,
    probeId: probe.probeId,
    targetId: probe.targetId,
    difficultyScore: ranked.difficultyScore,
    replayDurationMs: ranked.replayDurationMs,
    status: registered.ownProbePassed ? "selected" : "unresolved",
    replayed: true,
    variantId: registered.variantId,
    verificationPath,
    repair,
    failureClassification: repair?.failureClassification || null,
    ownProbe: {
      status: registered.ownProbePassed ? "passed" : result.status,
      reason: result.reason,
      passed: registered.ownProbePassed
    },
    observedProbeIds: result.observedProbeIds || [],
    passedProbeIds: registered.passedProbeIds,
    newlyCoveredProbeIds: registered.newlyCoveredProbeIds
  };
}

function normalizeWave2FailureClassification(classification, reason) {
  if (["code_issue", "replay_trace_issue"].includes(classification?.classification)) {
    return structuredClone(classification);
  }
  return {
    version: 1,
    stage: "classify_trigger_injection_failure",
    classification: "replay_trace_issue",
    reason:
      "Wave 2 did not produce a conclusive source-level code issue; the remaining " +
      `failure is attributed to replay/Trace execution. ${reason || ""}`.trim(),
    sourceEvidence: []
  };
}

function skippedIteration({
  wave,
  phase,
  ranked,
  probe,
  coverageOwner,
  runtimeVariants
}) {
  const variantId = coverageOwner.get(probe.probeId) || null;
  const owner = runtimeVariants.get(variantId);
  return {
    wave,
    phase,
    eligibleRank: ranked.eligibleRank,
    originalRank: ranked.rank,
    originalTraceNumber: probe.originalTraceNumber,
    traceName: probe.traceName,
    probeId: probe.probeId,
    targetId: probe.targetId,
    difficultyScore: ranked.difficultyScore,
    status: "covered_without_replay",
    replayed: false,
    coveredByVariantId: variantId,
    coveredByOriginalTraceNumber: owner?.originalTraceNumber || null,
    coveredByTraceName: owner?.traceName || null
  };
}

function compactVerification(result) {
  return {
    version: 1,
    summary: {
      total: 1,
      passed: result.status === "passed" ? 1 : 0,
      failed: result.status === "failed" ? 1 : 0
    },
    results: [structuredClone(result)]
  };
}

function newWave(index, phase, startCoverage) {
  return {
    index,
    phase,
    status: "running",
    startedAt: new Date().toISOString(),
    startCoverage,
    endCoverage: startCoverage,
    newlyCoveredProbes: 0,
    iterations: []
  };
}

function finalizeWave(wave, endCoverage, advancedVariants = 0) {
  wave.status = "completed";
  wave.completedAt = new Date().toISOString();
  wave.endCoverage = endCoverage;
  wave.newlyCoveredProbes = endCoverage - wave.startCoverage;
  wave.advancedVariants = advancedVariants;
}

function repairAdvanced(result) {
  return Boolean(result?.rounds?.some(
    (round) => round.review?.progress?.advancedSincePrevious
  ));
}

function triggerInjectionExecutionContext(result) {
  const runtime = result?.stateBootstrapRuntime;
  const bootstrap = result?.stateBootstrap;
  if (bootstrap?.mode !== "trigger_condition" ||
      !runtime?.runtimeRoot ||
      !runtime?.sourceRoot) {
    return null;
  }
  return {
    version: 1,
    mode: "trigger_condition",
    coverageSource: "trigger_condition_injection",
    fixtureId: bootstrap.fixtureId,
    sourceRoot: runtime.sourceRoot,
    runtimeRoot: runtime.runtimeRoot,
    artifactPath: runtime.artifactPath || null,
    auditProbeId: runtime.auditProbeId || null,
    healthProbeId: runtime.healthProbeId || null,
    observationMs: bootstrap.observationMs
  };
}

function latestRepairStateSummary(result) {
  const rounds = result?.rounds || [];
  return rounds[rounds.length - 1]?.review?.progress?.stateSummary || null;
}

function latestRepairStateEvidence(result) {
  const rounds = result?.rounds || [];
  const latest = rounds[rounds.length - 1];
  return repairRoundStateEvidence(latest);
}

function repairRoundStateEvidence(round) {
  if (!round) return null;
  const imagePaths = (round.imagePaths || []).filter(Boolean);
  if (!imagePaths.length) return null;
  return {
    source: "executed_repair_round",
    roundNumber: round.roundNumber,
    randomSeed: round.randomSeed || null,
    imagePaths,
    stateSummary: round.review?.progress?.stateSummary || null,
    completedMilestoneIds:
      round.review?.progress?.completedMilestoneIds || [],
    finalProbe: round.finalProbe
      ? {
          status: round.finalProbe.status,
          reason: round.finalProbe.reason
        }
      : null
  };
}

function buildVerifiedStateNodes(passedProbeIds, probeById) {
  return passedProbeIds.map((probeId) => {
    const probe = probeById.get(probeId);
    if (!probe) return null;
    const scenario = probe.scenario || {};
    const triggerState = scenario.triggerState || {};
    return {
      stateNodeId: `probe:${probeId}`,
      probeId,
      targetId: probe.targetId || scenario.targetId || null,
      kind: reusableStateKind(scenario),
      title: scenario.originalTarget || probe.traceName || probeId,
      activation: scenario.activation || null,
      description: triggerState.description || null,
      sourceBasis: triggerState.whyThisIsTheTrigger || null
    };
  }).filter(Boolean);
}

function executedVisualStateNode(variant) {
  const evidence = variant.stateEvidence;
  if (!variant.stateSummary || !Array.isArray(evidence?.imagePaths) ||
      evidence.imagePaths.length === 0) {
    return null;
  }
  return {
    stateNodeId: `executed:${variant.variantId}`,
    probeId: null,
    targetId: null,
    kind: "executed_visual_state",
    title: variant.stateSummary,
    activation: null,
    description: "VLM-reviewed visible state from this deterministic replay",
    sourceBasis: `${variant.passedProbeIds.length} source probes passed during the same replay`,
    evidenceKind: "executed_visual",
    roundNumber: evidence.roundNumber ?? null,
    randomSeed: evidence.randomSeed || variant.randomSeed || null
  };
}

function compactExecutedStateEvidence(evidence) {
  if (!evidence || !Array.isArray(evidence.imagePaths) ||
      evidence.imagePaths.length === 0) {
    return null;
  }
  return {
    source: evidence.source || "executed_replay",
    roundNumber: evidence.roundNumber ?? null,
    randomSeed: evidence.randomSeed || null,
    stateSummary: evidence.stateSummary || null,
    imageCount: evidence.imagePaths.length
  };
}

function stateNodeText(node) {
  return [
    node.kind,
    node.title,
    node.activation,
    node.description,
    node.sourceBasis
  ].filter(Boolean).join(" ");
}

function reusableStateKind(scenario) {
  const text = [
    scenario.originalTarget,
    scenario.activation,
    scenario.triggerState?.description
  ].filter(Boolean).join(" ").toLowerCase();
  if (/skill|ability|bonus|offer|choice/.test(text)) return "choice_state";
  if (/game over|terminal|try again|retry/.test(text)) return "terminal_state";
  if (/life|health|resource|multiplier|score/.test(text)) return "resource_state";
  if (/cat|character|entity|spawn|sleep|awake|hop/.test(text)) return "entity_state";
  if (/round|board|grid|scene|level|stage/.test(text)) return "progress_state";
  if (/touch|pointer|click|drag|hover|key/.test(text)) return "input_state";
  return "behavior_state";
}

function replayCandidateCutoffs(trace) {
  const events = trace?.events || [];
  const output = [];
  for (let index = 0; index < events.length; index++) {
    const event = events[index];
    const next = events[index + 1];
    const time = Number(event.t || 0);
    const nextTime = next ? Number(next.t || 0) : null;
    const gapMs = next ? nextTime - time : 0;
    let reason = null;
    if (event.type === "marker") reason = "marker_boundary";
    else if (!next) reason = "trace_end";
    else if (gapMs >= 500) reason = "stable_gap_before_next_action";
    if (!reason) continue;
    output.push({
      eventIndex: index,
      t: time,
      reason,
      gapMs,
      nextEvent: next
        ? { eventIndex: index + 1, t: nextTime, type: next.type }
        : null
    });
  }
  return output.slice(-16);
}

function discoveryStateSummary(trace, result) {
  const markers = (trace.events || [])
    .filter((event) => event.type === "marker")
    .map((event) => event.label)
    .filter(Boolean)
    .slice(-4);
  return [
    `own probe ${result.status}: ${result.reason || "no reason"}`,
    markers.length ? `late markers: ${markers.join(" | ")}` : null
  ].filter(Boolean).join("; ");
}

function searchableText(probe, trace, extra = "") {
  const scenario = probe?.scenario || {};
  const triggerState = scenario.triggerState || {};
  const evidence = (scenario.sourceEvidence || []).flatMap((item) => [
    item.sourceFile,
    item.symbol,
    item.evidence
  ]);
  const markers = (trace?.events || [])
    .filter((event) => event.type === "marker")
    .map((event) => event.label);
  return [
    trace?.name,
    trace?.purpose,
    scenario.originalTarget,
    scenario.activation,
    triggerState.description,
    triggerState.whyThisIsTheTrigger,
    ...evidence,
    ...markers,
    extra
  ].filter(Boolean).join(" ");
}

function prerequisiteText(probe) {
  const activation = String(probe?.scenario?.activation || "");
  const firstStage = activation
    .split(/\b(?:and then|then|after that|followed by|before)\b/i)
    .map((part) => part.trim())
    .find(Boolean);
  return firstStage || activation;
}

function tokenize(value) {
  const words = String(value || "").toLowerCase().match(/[a-z0-9_]{3,}/g) || [];
  return new Set(words.map(normalizeToken).filter((word) =>
    word.length >= 3 && !DONOR_STOP_WORDS.has(word)
  ));
}

const DONOR_STOP_WORDS = new Set([
  "the", "and", "that", "this", "with", "from", "into", "then", "than",
  "when", "while", "where", "whose", "which", "after", "before", "during",
  "through", "under", "over", "only", "also", "been", "being", "does",
  "not", "for", "its", "their", "they", "them", "user", "game", "state",
  "target", "trace", "source", "visible", "current", "reached", "reaches",
  "trigger", "effect", "value", "values", "calls", "called", "begins"
]);

function normalizeToken(word) {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("s") && !word.endsWith("ss")) {
    return word.slice(0, -1);
  }
  return word;
}

function tokenOverlap(a, b) {
  let count = 0;
  for (const value of a) if (b.has(value)) count++;
  return count;
}

function uniqueOwners(coverageOwner, runtimeVariants) {
  const ids = unique([...coverageOwner.values()]);
  return ids.map((id) => runtimeVariants.get(id)).filter(Boolean);
}

function normalizePassedProbeIds(values, probeById) {
  const ids = unique(Array.isArray(values) ? values.map(String) : []);
  for (const probeId of ids) {
    if (!probeById.has(probeId)) {
      throw new Error(`verification returned unknown passed probe ${JSON.stringify(probeId)}`);
    }
  }
  return ids;
}

function normalizeTraceNumbers(values) {
  if (values == null) return null;
  if (!Array.isArray(values)) throw new Error("traceNumbers must be an array");
  const output = unique(values.map(Number));
  if (output.some((value) => !Number.isInteger(value) || value < 1)) {
    throw new Error("traceNumbers must contain positive integers");
  }
  return output;
}

function traceDuration(trace) {
  return traceReplayDurationMs(trace);
}

function traceStem(ranked, traceNumber, total, name) {
  return `rank-${pad(ranked.eligibleRank, total)}-trace-${pad(traceNumber, total)}-${safeName(name)}`;
}

function pad(value, total) {
  return String(value).padStart(String(total).length, "0");
}

function safeName(value) {
  return String(value || "trace").replace(/[^a-zA-Z0-9._-]+/g, "-");
}

function unique(values) {
  return [...new Set(values)];
}

function boundedInteger(value, min, max, fallback) {
  const number = Number(value ?? fallback);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new Error(`expected an integer in ${min}..${max}`);
  }
  return number;
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
