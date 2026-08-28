import { cp, readFile, rm, writeFile } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";
import { createChatCompletion } from "./api-client.mjs";
import { extractJsonObject } from "./contracts.mjs";
import { writeJson, writeText } from "./files.mjs";
import { prepareGameRoot } from "./game-preparer.mjs";
import { replayTrace } from "./replay-stage.mjs";
import { validateTrace } from "./replayer.mjs";
import {
  MAX_TRACE_DURATION_MS,
  normalizeTraceObservation,
  TRIGGER_OBSERVATION_MARKER_LABEL
} from "./trace-observation.mjs";
import {
  collectSourceSnapshot,
  formatSourceSnapshot
} from "./source-context.mjs";
import { verifyTraceTarget } from "./visual-trigger-verifier.mjs";

const DEFAULT_MAX_ROUNDS = 8;
const MAX_REPAIR_ROUNDS = 18;
const MAX_RESPONSE_ATTEMPTS = 3;
const ALLOWED_REPAIR_EVENT_TYPES = new Set([
  "wait",
  "marker",
  "pointer.move",
  "pointer.down",
  "pointer.up",
  "pointer.click",
  "wheel",
  "key.down",
  "key.up",
  "key.press"
]);
const ALLOWED_FAILURE_CLASSES = new Set([
  "deterministic_interaction",
  "runtime_state_progress",
  "random_dependency",
  "coordinate_or_timing",
  "probe_suspect"
]);
const ALLOWED_SEED_MODES = new Set(["keep", "switch_if_exhausted"]);
const ALLOWED_SEED_ACTIONS = new Set(["keep", "switch"]);
const ALLOWED_MILESTONE_STATUSES = new Set([
  "pass",
  "fail",
  "uncertain",
  "not_checked"
]);
const ALLOWED_OUTCOMES = new Set(["complete", "repair", "blocked"]);
const ALLOWED_REUSE_MODES = new Set(["current", "donor_prefix", "donor_full"]);
const ALLOWED_BOOTSTRAP_MODES = new Set(["none", "append"]);
const ALLOWED_STATE_BOOTSTRAP_MODES = new Set([
  "none",
  "trigger_condition",
  "ineligible"
]);
const ALLOWED_TRIGGER_INJECTION_FAILURE_CLASSIFICATIONS = new Set([
  "code_issue",
  "replay_trace_issue"
]);
const STATE_BOOTSTRAP_AUDIT_PREFIX = "__trigger_condition__:";
const STATE_BOOTSTRAP_HEALTH_PREFIX = "__trigger_condition_health__:";
const MAX_STATE_BOOTSTRAP_ANCHOR_BYTES = 6000;
const MAX_STATE_BOOTSTRAP_WRITES = 32;
const MAX_STATE_BOOTSTRAP_CALLS = 12;
const MAX_STATE_BOOTSTRAP_JSON_BYTES = 12000;
const MIN_TRIGGER_OBSERVATION_MS = 1000;
const MAX_TRIGGER_OBSERVATION_MS = 30000;
const TRIGGER_RUNTIME_HEARTBEAT_FRAMES = 12;
const ALLOWED_STATE_CHECK_OPERATORS = new Set(["===", ">", ">=", "<", "<="]);
const ALLOWED_TRIGGER_ANCHOR_MODES = new Set([
  "wrap_expression",
  "after_statement"
]);

export async function repairFailedTraces({
  profile,
  sourceRoot,
  suite,
  verification,
  instrumentation,
  runtimeRoot,
  path = "/index.html",
  port = 0,
  autoBuild = true,
  outputDir,
  maxRounds = DEFAULT_MAX_ROUNDS,
  traceNumbers,
  donorVariants = [],
  initialStateEvidence = null,
  stateBootstrapPolicy = "allow",
  createCompletion = createChatCompletion,
  executeRound,
  prepareStateBootstrap = prepareStateBootstrapRuntime
}) {
  assertRepairInputs({ suite, verification, instrumentation });
  if (!["allow", "forbid", "require"].includes(stateBootstrapPolicy)) {
    throw new Error("stateBootstrapPolicy must be allow, forbid, or require");
  }
  const roundsLimit = boundedInteger(
    maxRounds,
    1,
    MAX_REPAIR_ROUNDS,
    DEFAULT_MAX_ROUNDS
  );
  const root = resolve(outputDir);
  const skill = await readFile(
    new URL("../skills/trace-repair/SKILL.md", import.meta.url),
    "utf8"
  );
  const sourceSnapshot = await collectSourceSnapshot(sourceRoot, {
    maxBytes: profile.maxSourceBytes,
    maxFileBytes: profile.maxSourceFileBytes
  });
  const formattedSource = formatSourceSnapshot(sourceSnapshot);
  const selected = selectFailedTraces({
    suite,
    verification,
    instrumentation,
    traceNumbers
  });
  if (selected.length === 0) {
    throw new Error("no failed traces matched the requested selection");
  }

  let roundExecutor = executeRound;
  const instrumentedSourceRoot = instrumentation.instrumentedRoot || runtimeRoot;
  let preparedRuntimeRoot = runtimeRoot || instrumentation.instrumentedRoot;
  if (!roundExecutor) {
    if (!preparedRuntimeRoot) {
      throw new Error("instrumented runtime root is required for trace repair");
    }
    const prepared = await prepareGameRoot({
      root: preparedRuntimeRoot,
      path,
      autoBuild
    });
    preparedRuntimeRoot = prepared.runtimeRoot;
    roundExecutor = (options) => executeRepairRound({
      ...options,
      profile,
      verifyTarget: verifyTraceTarget,
      runtimeRoot: options.runtimeRoot || preparedRuntimeRoot,
      path,
      port
    });
  }

  const repairedSuite = {
    ...suite,
    traces: suite.traces.map((trace) => structuredClone(trace))
  };
  const report = {
    version: 1,
    status: "running",
    startedAt: new Date().toISOString(),
    sourceRoot: resolve(sourceRoot),
    runtimeRoot: preparedRuntimeRoot ? resolve(preparedRuntimeRoot) : null,
    maxRounds: roundsLimit,
    selectedTraceNumbers: selected.map((item) => item.traceNumber),
    results: []
  };
  const reportPath = join(root, "repair-report.json");
  await writeJson(reportPath, report);

  for (const item of selected) {
    console.log(
      `[repair-traces] planning ${item.traceNumber}/${suite.traces.length} ${item.trace.name}`
    );
    try {
      const result = await repairOneTrace({
        profile,
        skill,
        formattedSource,
        sourceSnapshot,
        suite,
        item,
        outputDir: root,
        maxRounds: roundsLimit,
        stateBootstrapPolicy,
        donorVariants,
        initialStateEvidence,
        instrumentedSourceRoot,
        path,
        autoBuild,
        prepareStateBootstrap,
        createCompletion,
        executeRound: roundExecutor
      });
      report.results.push(result);
      repairedSuite.traces[item.index] = result.trace;
    } catch (error) {
      report.results.push({
        traceNumber: item.traceNumber,
        traceName: item.trace.name,
        status: "error",
        error: error.message,
        trace: item.trace,
        rounds: []
      });
      console.warn(
        `[repair-traces] ${item.trace.name} failed: ${error.message}`
      );
    }
    await writeJson(reportPath, report);
  }

  const completed = report.results.filter((result) => result.status === "completed").length;
  report.status = "completed";
  report.completedAt = new Date().toISOString();
  report.summary = {
    total: report.results.length,
    completed,
    unresolved: report.results.length - completed
  };
  await writeJson(reportPath, report);
  return { traceSuite: repairedSuite, report, reportPath };
}

async function repairOneTrace({
  profile,
  skill,
  formattedSource,
  sourceSnapshot,
  suite,
  item,
  outputDir,
  maxRounds,
  stateBootstrapPolicy,
  donorVariants,
  initialStateEvidence,
  instrumentedSourceRoot,
  path,
  autoBuild,
  prepareStateBootstrap,
  createCompletion,
  executeRound
}) {
  const traceRoot = join(
    outputDir,
    `${String(item.traceNumber).padStart(2, "0")}-${safeName(item.trace.name)}`
  );
  const compatibleDonors = normalizeDonorVariants(donorVariants, item.trace);
  const priorEvidence = normalizeInitialStateEvidence(initialStateEvidence);
  const planText = planningPrompt({
    trace: item.trace,
    triggerSpec: item.triggerSpec,
    instrumentation: item.instrumentation.entry,
    verification: item.verification,
    maxRounds,
    formattedSource,
    donorVariants: compatibleDonors,
    initialStateEvidence: priorEvidence,
    stateBootstrapPolicy
  });
  const planCall = await requestValidatedJson({
    profile,
    skill,
    label: `Trace Repair Agent plan ${item.trace.name}`,
    baseText: planText,
    createCompletion,
    validate: (output) => validatePlan(
      output,
      item.trace,
      maxRounds,
      compatibleDonors,
      Boolean(priorEvidence),
      stateBootstrapPolicy,
      item.triggerSpec,
      item.instrumentation.entry
    ),
    directory: traceRoot,
    stem: "plan",
    sourceSnapshot,
    imagePaths: priorEvidence?.imagePaths || []
  });
  const planInputMessages = structuredClone(planCall.messages);
  const planResponse = planCall.response;
  const planOutput = planCall.output;
  const plan = planCall.validated;
  const auditMessages = [
    ...planInputMessages,
    { role: "assistant", content: planResponse.text }
  ];
  if (plan.stateBootstrap.mode === "ineligible") {
    const classified = await classifyTriggerInjectionFailure({
      profile,
      skill,
      createCompletion,
      traceRoot,
      sourceSnapshot,
      formattedSource,
      item,
      plan,
      execution: null
    });
    auditMessages.push(...classified.auditMessages);
    await writeJson(
      join(traceRoot, "conversation.json"),
      sanitizeMessages(auditMessages)
    );
    await writeJson(join(traceRoot, "final-trace.json"), plan.initialTrace);
    return {
      traceNumber: item.traceNumber,
      traceName: item.trace.name,
      status: "trigger_injection_ineligible",
      resolution: plan.stateBootstrap.reason,
      plan: planOutput,
      reuseDecision: plan.reuseDecision,
      donorVariantId: plan.reuseDecision.donorVariantId,
      plannedMaxRounds: 0,
      seedAttemptsUsed: 0,
      stateBootstrap: plan.stateBootstrap,
      stateBootstrapRuntime: null,
      triggerInjectionExecution: null,
      failureClassification: classified.result,
      rounds: [],
      trace: plan.initialTrace
    };
  }
  let stateBootstrapRuntime = null;
  if (plan.stateBootstrap.mode === "trigger_condition") {
    console.log(
      `[repair-traces] ${item.trace.name} preparing trigger-condition injection ` +
      `${JSON.stringify(plan.stateBootstrap.fixtureId)}`
    );
    stateBootstrapRuntime = await prepareStateBootstrap({
      instrumentedSourceRoot,
      outputDir: traceRoot,
      traceName: item.trace.name,
      targetId: item.instrumentation.entry.targetId,
      probeId: item.instrumentation.entry.probeId,
      stateBootstrap: plan.stateBootstrap,
      path,
      autoBuild
    });
  }
  let milestones = plan.milestones;
  const plannedMaxRounds = plan.executionBudget.maximum;
  const maxSeedAttempts = plan.seedPolicy.mode === "switch_if_exhausted"
    ? plan.seedPolicy.maxAttempts
    : 1;
  let currentTrace = structuredClone(plan.initialTrace);
  if (plan.stateBootstrap.mode === "trigger_condition") {
    const roundDir = join(traceRoot, "trigger-injection-execution");
    const execution = await executeRound({
      suite,
      trace: currentTrace,
      traceNumber: item.traceNumber,
      triggerSpec: item.triggerSpec,
      instrumentation: item.instrumentation,
      milestones: [],
      outputDir: roundDir,
      roundNumber: 1,
      runtimeRoot: stateBootstrapRuntime.runtimeRoot,
      stateBootstrap: plan.stateBootstrap
    });
    const targetPassed = execution.finalProbe?.status === "passed";
    const healthPassed =
      execution.finalProbe?.stateBootstrap?.status === "healthy";
    const runtimeHealthy =
      (execution.finalProbe?.runtimeErrors || []).length === 0;
    const status = targetPassed && healthPassed && runtimeHealthy
      ? "completed"
      : "exhausted";
    const resolution = status === "completed"
      ? "the injected trigger condition, target probe, and post-injection runtime health audit passed"
      : execution.finalProbe?.reason ||
        execution.finalProbe?.stateBootstrap?.reason ||
        "trigger-condition injection did not pass every acceptance gate";
    const rounds = [{
      roundNumber: 1,
      tracePath: execution.tracePath || null,
      videoPath: execution.videoPath || null,
      imagePaths: execution.imagePaths || [],
      finalProbe: execution.finalProbe,
      review: null,
      seedAttempt: 1,
      randomSeed: traceSeed(currentTrace),
      callArtifacts: null
    }];
    const classified = status === "completed"
      ? null
      : await classifyTriggerInjectionFailure({
          profile,
          skill,
          createCompletion,
          traceRoot,
          sourceSnapshot,
          formattedSource,
          item,
          plan,
          execution
        });
    if (classified) auditMessages.push(...classified.auditMessages);
    await writeJson(
      join(traceRoot, "conversation.json"),
      sanitizeMessages(auditMessages)
    );
    await writeJson(join(traceRoot, "final-trace.json"), currentTrace);
    return {
      traceNumber: item.traceNumber,
      traceName: item.trace.name,
      status,
      resolution,
      plan: planOutput,
      reuseDecision: plan.reuseDecision,
      donorVariantId: null,
      plannedMaxRounds: 1,
      seedAttemptsUsed: 1,
      stateBootstrap: plan.stateBootstrap,
      stateBootstrapRuntime,
      triggerInjectionExecution: {
        targetPassed,
        healthPassed,
        runtimeHealthy
      },
      failureClassification: classified?.result || null,
      rounds,
      trace: currentTrace
    };
  }
  const invariantTrace = structuredClone(currentTrace);
  const baseSeed = traceSeed(currentTrace, suite);
  let currentSeed = baseSeed;
  let seedAttempt = 1;
  let roundsOnCurrentSeed = 0;
  const rounds = [];
  let status = "exhausted";
  let resolution = `planned repair replay limit reached (${plannedMaxRounds})`;
  let previousRoundSummary = null;

  for (let roundNumber = 1; roundNumber <= plannedMaxRounds; roundNumber++) {
    console.log(
      `[repair-traces] ${item.trace.name} round ${roundNumber}/${plannedMaxRounds} ` +
      `(seed ${seedAttempt}/${maxSeedAttempts})`
    );
    roundsOnCurrentSeed++;
    const roundDir = join(
      traceRoot,
      `round-${String(roundNumber).padStart(2, "0")}`
    );
    const execution = await executeRound({
      suite,
      trace: currentTrace,
      traceNumber: item.traceNumber,
      triggerSpec: item.triggerSpec,
      instrumentation: item.instrumentation,
      milestones,
      outputDir: roundDir,
      roundNumber,
      runtimeRoot: stateBootstrapRuntime?.runtimeRoot || null,
      stateBootstrap: plan.stateBootstrap
    });
    const reviewText = reviewPrompt({
      roundNumber,
      maxRounds: plannedMaxRounds,
      trace: currentTrace,
      milestones,
      finalProbe: execution.finalProbe,
      planStrategy: planOutput.strategy,
      previousRoundSummary,
      executionBudget: plan.executionBudget,
      seedPolicy: plan.seedPolicy,
      seedAttempt,
      maxSeedAttempts,
      roundsOnCurrentSeed
    });
    const reviewCall = await requestValidatedJson({
      profile,
      skill,
      label: `Trace Repair Agent review ${item.trace.name} round ${roundNumber}`,
      baseText: reviewText,
      imagePaths: execution.imagePaths || [],
      createCompletion,
      validate: (output) => validateReview(output, {
        trace: currentTrace,
        milestones,
        seedPolicy: plan.seedPolicy,
        seedAttempt,
        maxSeedAttempts,
        failureClass: plan.failureClass,
        roundNumber,
        maxRounds: plannedMaxRounds
      }),
      directory: roundDir,
      stem: "review",
      attachments: {
        videoPath: execution.videoPath || null,
        imagePaths: execution.imagePaths || []
      }
    });
    const reviewInputMessages = structuredClone(reviewCall.messages);
    const reviewResponse = reviewCall.response;
    const reviewOutput = reviewCall.output;
    const review = reviewCall.validated;
    auditMessages.push(
      reviewInputMessages[1],
      { role: "assistant", content: reviewResponse.text }
    );

    const callArtifacts = reviewCall.artifacts;
    const allMilestonesPassed = milestones.every((milestone) =>
      review.milestoneResults.some(
        (result) => result.id === milestone.id && result.status === "pass"
      )
    );
    const finalProbePassed = execution.finalProbe?.status === "passed";
    rounds.push({
      roundNumber,
      tracePath: execution.tracePath || null,
      videoPath: execution.videoPath || null,
      imagePaths: execution.imagePaths || [],
      finalProbe: execution.finalProbe,
      review: reviewOutput,
      seedAttempt,
      randomSeed: currentSeed,
      callArtifacts
    });
    previousRoundSummary = summarizeReviewRound({
      roundNumber,
      review,
      finalProbe: execution.finalProbe
    });

    if (allMilestonesPassed && finalProbePassed) {
      status = "completed";
      resolution = "all visual milestones and the final target verifier passed";
      break;
    }
    if (review.outcome === "blocked") {
      status = "blocked";
      resolution = review.diagnosis;
      break;
    }
    if (roundNumber === plannedMaxRounds) break;
    if (review.outcome !== "repair" || !review.repairedTrace) {
      status = "blocked";
      resolution =
        "the repair agent did not return a repaired Trace for an unresolved replay";
      break;
    }
    if (review.seedDecision.action === "switch") {
      if (seedAttempt >= maxSeedAttempts) {
        status = "blocked";
        resolution = "the planned deterministic seed attempts were exhausted";
        break;
      }
      seedAttempt++;
      roundsOnCurrentSeed = 0;
      currentSeed = derivedRepairSeed(baseSeed, item.trace.name, seedAttempt);
      console.log(
        `[repair-traces] ${item.trace.name} switching to deterministic seed ` +
        `${JSON.stringify(currentSeed)}`
      );
    }
    currentTrace = normalizeRepairedTrace(review.repairedTrace, invariantTrace, {
      randomSeed: currentSeed
    });
    if (review.nextMilestones) {
      milestones = validateMilestones(review.nextMilestones, currentTrace);
    }
  }

  await writeJson(
    join(traceRoot, "conversation.json"),
    sanitizeMessages(auditMessages)
  );
  await writeJson(join(traceRoot, "final-trace.json"), currentTrace);
  return {
    traceNumber: item.traceNumber,
    traceName: item.trace.name,
    status,
    resolution,
    plan: planOutput,
    reuseDecision: plan.reuseDecision,
    donorVariantId: plan.reuseDecision.donorVariantId,
    plannedMaxRounds,
    seedAttemptsUsed: seedAttempt,
    stateBootstrap: plan.stateBootstrap,
    stateBootstrapRuntime,
    triggerInjectionExecution: null,
    rounds,
    trace: currentTrace
  };
}

async function executeRepairRound({
  profile,
  suite,
  trace,
  traceNumber,
  triggerSpec,
  instrumentation,
  milestones,
  outputDir,
  runtimeRoot,
  path,
  port,
  stateBootstrap,
  verifyTarget = verifyTraceTarget
}) {
  const runTrace = suite.determinism && !trace.determinism
    ? { ...trace, determinism: suite.determinism }
    : trace;
  const imagePaths = milestones.map((milestone) =>
    join(outputDir, `checkpoint-${safeName(milestone.id)}.png`)
  );
  const replayTraceValue = {
    ...runTrace,
    events: [
      ...runTrace.events,
      ...milestones.map((milestone, index) => ({
        t: milestone.checkpoint.t,
        type: "screenshot",
        path: imagePaths[index]
      }))
    ]
  };
  const tracePath = join(outputDir, "replay.trace.json");
  const videoPath = join(outputDir, "replay.webm");
  const finalImagePath = join(outputDir, "final.png");
  await writeJson(tracePath, replayTraceValue);
  await replayTrace({
    trace: tracePath,
    root: runtimeRoot,
    path,
    port,
    outputDir,
    video: videoPath,
    screenshot: finalImagePath,
    noBuild: true
  });

  const verificationSuite = {
    ...suite,
    traces: suite.traces.map((item, index) =>
      index === traceNumber - 1 ? structuredClone(trace) : structuredClone(item)
    )
  };
  const verification = await verifyTarget({
    profile,
    suite: verificationSuite,
    instrumentation: instrumentation.report,
    traceNumber,
    root: runtimeRoot,
    path,
    port: 0,
    autoBuild: false,
    outputDir,
    traceNumbers: [traceNumber]
  });
  const finalProbe = verification.results[0];
  if (stateBootstrap?.mode === "trigger_condition") {
    const conditionRecord = finalProbe?.probeRecords?.[stateBootstrap.auditProbeId];
    const healthRecord = finalProbe?.probeRecords?.[stateBootstrap.healthProbeId];
    const conditionObservation = conditionRecord?.observations?.find(
      (observation) => observation?.value === true
    );
    const healthObservation = healthRecord?.observations?.find(
      (observation) => observation?.value === true
    );
    const runtimeErrors = finalProbe?.runtimeErrors || [];
    finalProbe.stateBootstrap = {
      fixtureId: stateBootstrap.fixtureId,
      auditProbeId: stateBootstrap.auditProbeId,
      healthProbeId: stateBootstrap.healthProbeId,
      status: conditionObservation && healthObservation && runtimeErrors.length === 0
        ? "healthy"
        : "invalid",
      conditionObserved: Boolean(conditionObservation),
      heartbeatObserved: Boolean(healthObservation),
      runtimeErrorCount: runtimeErrors.length,
      reason: conditionObservation && healthObservation && runtimeErrors.length === 0
        ? "the trigger condition was installed once and the page remained healthy for the post-injection heartbeat"
        : "the condition audit, post-injection heartbeat, or zero-runtime-error gate failed"
    };
    if (!conditionObservation || !healthObservation || runtimeErrors.length > 0) {
      throw new Error(
        `trigger-condition injection ${JSON.stringify(stateBootstrap.fixtureId)} failed its runtime health audit`
      );
    }
  }
  await writeJson(join(outputDir, "trigger-verification.json"), verification);
  return {
    tracePath,
    videoPath,
    imagePaths: [
      ...imagePaths,
      finalImagePath,
      ...(finalProbe?.triggerScreenshotPaths || [])
    ],
    finalProbe
  };
}

async function prepareStateBootstrapRuntime({
  instrumentedSourceRoot,
  outputDir,
  traceName,
  targetId,
  probeId,
  stateBootstrap,
  path,
  autoBuild
}) {
  if (!instrumentedSourceRoot) {
    throw new Error("state bootstrap requires the instrumented source root");
  }
  const sourceRoot = resolve(instrumentedSourceRoot);
  const bootstrapRoot = resolve(outputDir, "state-bootstrap-source");
  if (bootstrapRoot === sourceRoot || !bootstrapRoot.startsWith(`${resolve(outputDir)}${sep}`)) {
    throw new Error("state bootstrap output root is unsafe");
  }
  await rm(bootstrapRoot, { recursive: true, force: true });
  await cp(sourceRoot, bootstrapRoot, {
    recursive: true,
    force: true,
    filter(source) {
      const rel = relative(sourceRoot, source);
      return rel !== "dist" && !rel.startsWith(`dist${sep}`) && rel !== ".git";
    }
  });

  const sourcePath = resolve(bootstrapRoot, stateBootstrap.sourceFile);
  if (!sourcePath.startsWith(`${bootstrapRoot}${sep}`)) {
    throw new Error("state bootstrap source path escapes the isolated source root");
  }
  const original = await readFile(sourcePath, "utf8");
  const occurrences = original.split(stateBootstrap.exactSource).length - 1;
  if (occurrences !== 1) {
    throw new Error(
      `state bootstrap exactSource must match once in ${stateBootstrap.sourceFile}; ` +
      `found ${occurrences}`
    );
  }
  const generatedSetup = renderTriggerConditionSetup(stateBootstrap);
  if (probeId && generatedSetup.includes(probeId)) {
    throw new Error("state bootstrap setup must not invoke or mention the target probe");
  }
  const originalProbeCount = (original.match(/TRACE_PROBE_BEGIN/g) || []).length;
  const updated = original.replace(stateBootstrap.exactSource, generatedSetup);
  const updatedProbeCount = (updated.match(/TRACE_PROBE_BEGIN/g) || []).length;
  if (updatedProbeCount !== originalProbeCount) {
    throw new Error("state bootstrap replacement changed existing trigger probe markers");
  }
  await writeFile(sourcePath, updated, "utf8");
  const artifact = {
    version: 1,
    mode: stateBootstrap.mode,
    traceName,
    targetId: targetId || null,
    probeId: probeId || null,
    fixtureId: stateBootstrap.fixtureId,
    sourceRoot,
    bootstrapSourceRoot: bootstrapRoot,
    sourceFile: stateBootstrap.sourceFile,
    anchorMode: stateBootstrap.anchorMode,
    exactSource: stateBootstrap.exactSource,
    instanceExpression: stateBootstrap.instanceExpression,
    callsBefore: stateBootstrap.callsBefore,
    writes: stateBootstrap.writes,
    callsAfter: stateBootstrap.callsAfter,
    checks: stateBootstrap.checks,
    generatedSetup,
    auditExpression: stateBootstrap.auditExpression,
    auditProbeId: stateBootstrap.auditProbeId,
    healthProbeId: stateBootstrap.healthProbeId,
    observationMs: stateBootstrap.observationMs,
    triggerDelayMs: stateBootstrap.triggerDelayMs,
    forbiddenChanges: stateBootstrap.forbiddenChanges
  };
  await writeJson(join(outputDir, "state-bootstrap.json"), artifact);
  const prepared = await prepareGameRoot({
    root: bootstrapRoot,
    path,
    // The isolated trigger-fixture source has just been modified and its old dist
    // directory is intentionally excluded from the copy. It must be rebuilt
    // even when the ordinary repair runtime was supplied with --no-build.
    autoBuild: true
  });
  return {
    fixtureId: stateBootstrap.fixtureId,
    sourceRoot: bootstrapRoot,
    runtimeRoot: prepared.runtimeRoot,
    sourceFile: sourcePath,
    auditProbeId: stateBootstrap.auditProbeId,
    healthProbeId: stateBootstrap.healthProbeId,
    artifactPath: join(outputDir, "state-bootstrap.json")
  };
}

function renderTriggerConditionSetup(stateBootstrap) {
  const instance = "__benchmarkGame";
  const renderCall = (call) =>
    `  ${instance}.${call.path}(${call.args.map((value) => JSON.stringify(value)).join(", ")});`;
  const fixtureBody = [
    `((${instance}) => {`,
    "  const __benchmarkProbeRuntime = Reflect.get(",
    "    globalThis, \"__HTML_GAME_EVAL_TRIGGER_PROBE__\"",
    "  );",
    "  __benchmarkProbeRuntime?.reset?.();",
    "  const __benchmarkOriginalRaf = globalThis.requestAnimationFrame;",
    "  let __benchmarkGameFrameRequests = 0;",
    "  globalThis.requestAnimationFrame = (callback) => {",
    "    __benchmarkGameFrameRequests += 1;",
    "    return __benchmarkOriginalRaf.call(globalThis, callback);",
    "  };",
    ...stateBootstrap.callsBefore.map(renderCall),
    ...stateBootstrap.writes.map(
      (write) => `  ${instance}.${write.path} = ${JSON.stringify(write.value)};`
    ),
    ...stateBootstrap.callsAfter.map(renderCall),
    `  /* STATE_BOOTSTRAP_AUDIT ${stateBootstrap.fixtureId} */`,
    "  __benchmarkProbeRuntime?.(",
    "    \"state\",",
    `    ${JSON.stringify(stateBootstrap.auditProbeId)},`,
    `    (${stateBootstrap.auditExpression}),`,
    "    \"value\"",
    "  );",
    `  let __benchmarkHealthFrames = 0;`,
    "  const __benchmarkHealthTick = () => {",
    "    __benchmarkHealthFrames += 1;",
    `    if (__benchmarkHealthFrames >= ${TRIGGER_RUNTIME_HEARTBEAT_FRAMES}) {`,
    "      globalThis.requestAnimationFrame = __benchmarkOriginalRaf;",
    "      __benchmarkProbeRuntime?.(",
    "        \"state\",",
    `        ${JSON.stringify(stateBootstrap.healthProbeId)},`,
    "        __benchmarkGameFrameRequests > 0,",
    "        \"value\"",
    "      );",
    "    } else {",
    "      __benchmarkOriginalRaf.call(globalThis, __benchmarkHealthTick);",
    "    }",
    "  };",
    "  __benchmarkOriginalRaf.call(globalThis, __benchmarkHealthTick);",
    `  return ${instance};`,
    `})`
  ].join("\n");
  if (stateBootstrap.anchorMode === "after_statement") {
    return [
      stateBootstrap.exactSource,
      `${fixtureBody}(${stateBootstrap.instanceExpression});`
    ].join("\n");
  }
  return `${fixtureBody}(${stateBootstrap.instanceExpression})`;
}

function planningPrompt({
  trace,
  triggerSpec,
  instrumentation,
  verification,
  maxRounds,
  formattedSource,
  donorVariants,
  initialStateEvidence,
  stateBootstrapPolicy
}) {
  return [
    "STAGE: PLAN",
    `HARD REPAIR REPLAY CEILING: ${maxRounds}`,
    "The first replay captures milestone images of the current failed Trace. A repair returned " +
      "after replay N can execute only when N is below the maximum.",
    "Choose a smaller evidence-based maximum when possible. Count executions at genuinely " +
      "unknown runtime-state boundaries, not one execution per milestone or game round.",
    "A single repaired Trace should include every consecutive action supported by the same " +
      "visible state, even when that completes several milestones or game rounds.",
    "Before planning new actions, compare the failed Trace with the probe-verified execution variants. " +
      "Reuse a compatible donor prefix or full donor only when it reaches a genuine prerequisite " +
      "of this target. Reuse means replaying the donor actions from page load with the donor seed; " +
      "it is not an in-memory browser snapshot.",
    "For a probe_verified_partial donor, trust only its listed passedProbeIds and matched state " +
      "nodes. Its own intended target failed and must not be treated as verified.",
    "A matched node with evidenceKind executed_visual is a VLM-reviewed screenshot state from " +
      "that exact deterministic replay. It may be selected directly when its summary proves the " +
      "needed visible prerequisite; do not invent a replacement stateNodeId.",
    "When using a donor prefix, choose an inclusive eventIndex at the last action that is common " +
      "to the donor and this target, before their behavior must diverge.",
    initialStateEvidence
      ? "The attached PRIOR EXECUTED STATE images are trusted evidence from the current Trace's " +
        "last replay. When they visibly prove the next target-specific action, use bootstrap.mode " +
        "append to truncate stale downstream inputs and append every safe action supported by " +
        "those images before repair round 1."
      : "No prior replay images are available for a bootstrap action; use bootstrap.mode none.",
    "Classify whether the failure is deterministic, runtime-state, random-dependent, " +
      "coordinate/timing, or a likely probe problem.",
    stateBootstrapPolicy === "forbid"
      ? "This is ordinary Wave 1 repair. stateBootstrap.mode trigger_condition is forbidden; " +
        "use normal replay actions and return stateBootstrap.mode none."
      : stateBootstrapPolicy === "require"
        ? "This is direct trigger-condition Wave 2. Return stateBootstrap.mode trigger_condition " +
          "with a one-shot, source-grounded fixture that places the running game in the exact " +
          "activation condition. If no safe condition-only fixture exists, return " +
          "stateBootstrap.mode ineligible with a concrete reason. Do not repeat page-load play."
        : "A direct trigger-condition fixture is available only under the constraints below.",
    "A trigger_condition fixture may call existing game setup/transition methods and write fields " +
      "that are part of the activation condition, including entity collections or positions when " +
      "the trigger itself requires them. It executes exactly once in an isolated instrumented-source " +
      "copy. It must not edit method bodies, rules, limits, render/update/collision logic, scoring, " +
      "or expected-outcome state; invoke probes; fabricate a passing probe result; freeze the game; " +
      "or keep overriding state on later frames. Prefer existing source methods over raw writes. " +
      "Return checks proving the injected condition, forbiddenChanges documenting every outcome " +
      "that remains untouched, and observationMs long enough for the unchanged game to show the " +
      "downstream effect. The harness resets probes before injection, rebuilds, requires the target " +
      "probe, requires the unchanged game to schedule its own animation frame after injection, " +
      "and rejects runtime errors. The harness health timer does not count as a game frame.",
    "Preserve the original game's lifecycle and runtime invariants. Every injected call or write " +
      "must be the minimum source-grounded predecessor state required by the authoritative trigger. " +
      "Do not flip an existing false boolean to true, or true to false, merely to bypass a guard, " +
      "start a loop, suppress a terminal state, enable an unavailable feature, or force the probe. " +
      "A boolean may change only when that exact field value is explicitly part of the trigger " +
      "condition and source evidence proves that normal gameplay can produce it. Never change fixed " +
      "configuration flags, feature gates, pause/running/game-over/win flags, scheduler state, random " +
      "behavior, timers, or safety guards unless the authoritative trigger itself requires that " +
      "specific predecessor value. A source-constant or deliberately fixed false flag must never be " +
      "changed to true. If the trigger cannot be reached without weakening one of these " +
      "invariants, return stateBootstrap.mode ineligible instead of constructing a fixture.",
    "The injected state must remain compatible with the unchanged update, render, input, animation, " +
      "collision, modal, navigation, and reload paths. It must not create impossible combinations, " +
      "disable normal frame progression, repeatedly reapply state, or make the game unhealthy after " +
      "injection. List protected lifecycle/configuration fields and normal execution paths in " +
      "forbiddenChanges, and leave them untouched.",
    "Use anchorMode wrap_expression for a unique constructor/factory expression returning the " +
      "game instance. Use after_statement when a unique initialization statement leaves an " +
      "in-scope side-effect-free game reference. The harness preserves that statement verbatim.",
    "Do not call the target probe anchor method directly. Inject its state prerequisites and let " +
      "the unchanged update/input path reach the existing probe.",
    stateBootstrapPolicy === "require"
      ? "Plan from trigger-only evidence. Do not use expected effects, visual outcomes, or judge " +
        "criteria to construct the condition. There is no visual-fallback repair in this wave."
      : "",
    "Use stateBootstrap.mode none for ordinary interaction, timing, random, and probe failures.",
    "Plan the shortest reliable path from page load to the unchanged final trigger.",
    "Return only the PLAN JSON object defined by the skill.",
    "",
    "FAILED TRACE:",
    JSON.stringify(trace, null, 2),
    "",
    "FINAL TRIGGER SPECIFICATION:",
    JSON.stringify(
      stateBootstrapPolicy === "require"
        ? triggerInjectionTriggerSpec(triggerSpec)
        : triggerSpec,
      null,
      2
    ),
    "",
    "INSTRUMENTATION ENTRY:",
    JSON.stringify(
      stateBootstrapPolicy === "require"
        ? triggerInjectionInstrumentation(instrumentation)
        : instrumentation,
      null,
      2
    ),
    "",
    "FAILED VERIFICATION RESULT:",
    JSON.stringify(verification, null, 2),
    "",
    "VERIFIED DONOR VARIANTS (possibly empty):",
    JSON.stringify(donorVariants.map(compactDonorForPrompt), null, 2),
    "",
    "PRIOR EXECUTED STATE EVIDENCE (possibly null; attached images follow this order):",
    JSON.stringify(compactInitialStateEvidence(initialStateEvidence), null, 2),
    "",
    formattedSource
  ].join("\n");
}

function triggerInjectionTriggerSpec(triggerSpec) {
  if (!triggerSpec || typeof triggerSpec !== "object") return triggerSpec ?? null;
  return {
    traceName: triggerSpec.traceName || null,
    purpose: triggerSpec.purpose || null,
    status: triggerSpec.status || null,
    targetId: triggerSpec.targetId || null,
    triggerBoundary: triggerSpec.triggerBoundary
      ? structuredClone(triggerSpec.triggerBoundary)
      : null,
    anchor: triggerSpec.anchor ? structuredClone(triggerSpec.anchor) : null,
    probeAssertion: triggerSpec.probeAssertion
      ? structuredClone(triggerSpec.probeAssertion)
      : null,
    sourceEvidence: structuredClone(triggerSpec.sourceEvidence || []),
    implementationEvidence: structuredClone(triggerSpec.implementationEvidence || []),
    capture: triggerSpec.capture ? structuredClone(triggerSpec.capture) : null
  };
}

function triggerInjectionInstrumentation(instrumentation) {
  if (!instrumentation || typeof instrumentation !== "object") {
    return instrumentation ?? null;
  }
  return {
    targetId: instrumentation.targetId || null,
    traceName: instrumentation.traceName || null,
    purpose: instrumentation.purpose || null,
    probeId: instrumentation.probeId || null,
    status: instrumentation.status || null,
    verificationMode: instrumentation.verificationMode || null,
    implementationEvidence: structuredClone(
      instrumentation.implementationEvidence || []
    ),
    reason: instrumentation.reason || null,
    anchor: instrumentation.anchor
      ? structuredClone(instrumentation.anchor)
      : null,
    probeTemplate: instrumentation.probeTemplate || null,
    assertion: instrumentation.assertion
      ? structuredClone(instrumentation.assertion)
      : null
  };
}

async function classifyTriggerInjectionFailure({
  profile,
  skill,
  createCompletion,
  traceRoot,
  sourceSnapshot,
  formattedSource,
  item,
  plan,
  execution
}) {
  try {
    const call = await requestValidatedJson({
      profile,
      skill,
      label: `Trace Repair Agent trigger injection classification ${item.trace.name}`,
      baseText: triggerInjectionFailureClassificationPrompt({
        trace: item.trace,
        triggerSpec: item.triggerSpec,
        instrumentation: item.instrumentation.entry,
        verification: item.verification,
        stateBootstrap: plan.stateBootstrap,
        execution,
        formattedSource
      }),
      createCompletion,
      validate: validateTriggerInjectionFailureClassification,
      directory: traceRoot,
      stem: "trigger-injection-failure-classification",
      sourceSnapshot,
      attachments: execution
        ? {
            videoPath: execution.videoPath || null,
            imagePaths: execution.imagePaths || []
          }
        : null
    });
    return {
      result: {
        ...call.validated,
        artifacts: call.artifacts
      },
      auditMessages: [
        call.messages[1],
        { role: "assistant", content: call.response.text }
      ]
    };
  } catch (error) {
    return {
      result: {
        version: 1,
        stage: "classify_trigger_injection_failure",
        classification: "replay_trace_issue",
        reason:
          "The harness could not complete the dedicated source/replay attribution: " +
          error.message,
        sourceEvidence: [],
        classifierError: error.message
      },
      auditMessages: []
    };
  }
}

function triggerInjectionFailureClassificationPrompt({
  trace,
  triggerSpec,
  instrumentation,
  verification,
  stateBootstrap,
  execution,
  formattedSource
}) {
  return [
    "STAGE: CLASSIFY_TRIGGER_INJECTION_FAILURE",
    "Wave 2 either could not construct a safe trigger-condition fixture or the one-shot " +
      "fixture execution did not pass. Attribute the remaining failure to exactly one class.",
    "Judge only whether the requirement's activation condition can be reached by the candidate " +
      "game source. Do not judge whether the expected visual/audio result appears.",
    "Use code_issue only when the supplied source omits or contradicts the activation condition, " +
      "so no ordinary source-grounded execution can reach it without changing game behavior.",
    "Use replay_trace_issue when the source contains a reachable activation path but the Trace, " +
      "coordinates, timing, deterministic fixture, replayer, runtime health audit, or probe " +
      "execution failed to demonstrate it. Uncertainty defaults to replay_trace_issue.",
    "Return only the classification JSON object defined by the skill.",
    "",
    "FAILED TRACE:",
    JSON.stringify(trace, null, 2),
    "",
    "TRIGGER-ONLY SPECIFICATION:",
    JSON.stringify(triggerInjectionTriggerSpec(triggerSpec), null, 2),
    "",
    "INSTRUMENTATION ENTRY:",
    JSON.stringify(triggerInjectionInstrumentation(instrumentation), null, 2),
    "",
    "PRIOR VERIFICATION:",
    JSON.stringify(verification, null, 2),
    "",
    "WAVE 2 FIXTURE DECISION:",
    JSON.stringify(stateBootstrap, null, 2),
    "",
    "WAVE 2 EXECUTION RESULT (null when no safe fixture was produced):",
    JSON.stringify(compactTriggerInjectionExecution(execution), null, 2),
    "",
    formattedSource
  ].join("\n");
}

function compactTriggerInjectionExecution(execution) {
  if (!execution) return null;
  return {
    tracePath: execution.tracePath || null,
    videoPath: execution.videoPath || null,
    finalProbe: execution.finalProbe || null
  };
}

function validateTriggerInjectionFailureClassification(output) {
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    throw new Error("trigger injection failure classification must be an object");
  }
  if (output.version !== 1) {
    throw new Error("trigger injection failure classification.version must be 1");
  }
  if (output.stage !== "classify_trigger_injection_failure") {
    throw new Error(
      "trigger injection failure classification.stage must be classify_trigger_injection_failure"
    );
  }
  if (!ALLOWED_TRIGGER_INJECTION_FAILURE_CLASSIFICATIONS.has(output.classification)) {
    throw new Error(
      "trigger injection failure classification must be code_issue or replay_trace_issue"
    );
  }
  if (typeof output.reason !== "string" || !output.reason.trim()) {
    throw new Error("trigger injection failure classification requires a reason");
  }
  if (!Array.isArray(output.sourceEvidence)) {
    throw new Error("trigger injection failure classification.sourceEvidence must be an array");
  }
  for (const [index, evidence] of output.sourceEvidence.entries()) {
    if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
      throw new Error(`trigger injection sourceEvidence ${index} must be an object`);
    }
    for (const key of ["sourceFile", "symbol", "evidence"]) {
      if (typeof evidence[key] !== "string" || !evidence[key].trim()) {
        throw new Error(`trigger injection sourceEvidence ${index}.${key} is required`);
      }
    }
  }
  return {
    version: 1,
    stage: "classify_trigger_injection_failure",
    classification: output.classification,
    reason: output.reason.trim(),
    sourceEvidence: output.sourceEvidence.map((item) => ({
      sourceFile: item.sourceFile.trim(),
      symbol: item.symbol.trim(),
      evidence: item.evidence.trim()
    }))
  };
}

function reviewPrompt({
  roundNumber,
  maxRounds,
  trace,
  milestones,
  finalProbe,
  planStrategy,
  previousRoundSummary,
  executionBudget,
  seedPolicy,
  seedAttempt,
  maxSeedAttempts,
  roundsOnCurrentSeed
}) {
  return [
    "STAGE: REVIEW_AND_REPAIR",
    `REPAIR ROUND: ${roundNumber} OF ${maxRounds}`,
    `REPAIRED TRACE EXECUTIONS AVAILABLE AFTER THIS REVIEW: ${Math.max(0, maxRounds - roundNumber)}`,
    `CURRENT DETERMINISTIC SEED ATTEMPT: ${seedAttempt} OF ${maxSeedAttempts}`,
    `REPLAYS USED ON CURRENT SEED: ${roundsOnCurrentSeed}; PLANNED RANDOM-HORIZON THRESHOLD: ${executionBudget.maxPerSeed}`,
    roundNumber < maxRounds
      ? "Use the remaining execution budget deliberately; the replacement Trace must make " +
        "all progress supported by the current images."
      : "This is the final replay. A replacement Trace returned now will not be executed; " +
        "report the exact unresolved state without claiming speculative progress.",
    "This request is self-contained. No earlier raw messages or images are attached.",
    "CURRENT TRACE is the complete cumulative Trace returned by the previous repair round.",
    "Preserve its successful prefix. Prefer a compact tracePatch that truncates after the last " +
      "proven event and appends the next evidence-based action batch; a full repairedTrace remains " +
      "valid only when a patch cannot express the change.",
    "When a required visible choice is present, the next repair must click that exact visible " +
      "label/region and continue to the next genuinely unknown state; do not stop on the choice UI.",
    "Do not stop after one milestone or one game round. Add every consecutive safe action " +
      "supported by the supplied images, and stop only at the next genuinely unknown state.",
    seedPolicy.mode === "switch_if_exhausted"
      ? "Request a seed switch only when current evidence shows this deterministic random " +
        "sequence has been explored to the planned horizon without the required random offer. " +
        "If the required offer is visible or the trace is making useful progress, keep the seed " +
        "even after that threshold."
      : "Keep the current deterministic seed; this plan does not permit switching it.",
    "Inspect the attached checkpoint images in milestone order.",
    "The images are ordered as the ACTIVE MILESTONES, followed by one final replay frame.",
    "Return only the REVIEW_AND_REPAIR JSON object defined by the skill.",
    "",
    "ORIGINAL PLAN STRATEGY:",
    planStrategy,
    "",
    "EXECUTION BUDGET:",
    JSON.stringify(executionBudget, null, 2),
    "",
    "SEED POLICY:",
    JSON.stringify(seedPolicy, null, 2),
    "",
    "PREVIOUS ROUND SUMMARY:",
    previousRoundSummary
      ? JSON.stringify(previousRoundSummary, null, 2)
      : "None. This is the first replay round.",
    "",
    "CURRENT TRACE:",
    JSON.stringify(trace, null, 2),
    "",
    "ACTIVE MILESTONES:",
    JSON.stringify(milestones, null, 2),
    "",
    "FINAL TARGET VERIFIER RESULT:",
    JSON.stringify(compactFinalProbeForReview(finalProbe), null, 2)
  ].join("\n");
}

function compactFinalProbeForReview(finalProbe) {
  if (!finalProbe || typeof finalProbe !== "object") return finalProbe ?? null;
  return {
    traceName: finalProbe.traceName || null,
    probeId: finalProbe.probeId || null,
    assertion: finalProbe.assertion || null,
    status: finalProbe.status || null,
    reason: finalProbe.reason || null,
    verificationMode: finalProbe.verificationMode || "source_probe",
    visualTrigger: finalProbe.visualTrigger || null,
    evaluation: finalProbe.evaluation || null,
    record: finalProbe.record || null,
    runtimeErrors: finalProbe.runtimeErrors || []
  };
}

function summarizeReviewRound({ roundNumber, review, finalProbe }) {
  return {
    roundNumber,
    milestoneStatuses: review.milestoneResults.map((result) => ({
      id: result.id,
      status: result.status
    })),
    firstFailedMilestoneId: review.firstFailedMilestoneId,
    diagnosis: review.diagnosis,
    outcome: review.outcome,
    progress: review.progress,
    seedDecision: review.seedDecision,
    finalProbe: finalProbe && typeof finalProbe === "object"
      ? {
          status: finalProbe.status,
          reason: finalProbe.reason
        }
      : finalProbe ?? null
  };
}

function validatePlan(
  output,
  trace,
  hardMaxRounds,
  donorVariants = [],
  hasInitialStateEvidence = false,
  stateBootstrapPolicy = "allow",
  triggerSpec = null,
  instrumentation = null
) {
  if (output?.version !== 1 || output?.stage !== "plan") {
    throw new Error("repair plan must have version 1 and stage plan");
  }
  if (output.traceName !== trace.name) {
    throw new Error("repair plan traceName does not match the Trace");
  }
  if (typeof output.strategy !== "string" || !output.strategy.trim()) {
    throw new Error("repair plan strategy is required");
  }
  if (!ALLOWED_FAILURE_CLASSES.has(output.failureClass)) {
    throw new Error("repair plan failureClass is invalid");
  }
  const reuseDecision = validateReuseDecision(
    output.reuseDecision,
    donorVariants
  );
  const reusedTrace = applyReuseDecision({
    originalTrace: trace,
    donorVariants,
    reuseDecision
  });
  const bootstrap = validateBootstrap(
    output.bootstrap,
    reusedTrace,
    reuseDecision,
    hasInitialStateEvidence
  );
  const traceBootstrapped = applyTracePatch(reusedTrace, bootstrap, {
    label: "repair plan bootstrap"
  });
  const stateBootstrap = validateStateBootstrap(output.stateBootstrap, {
    trace: traceBootstrapped,
    failureClass: output.failureClass,
    reuseDecision,
    traceBootstrap: bootstrap,
    triggerSpec,
    instrumentation
  });
  if (stateBootstrapPolicy === "forbid" &&
      stateBootstrap.mode !== "none") {
    throw new Error("trigger-condition injection is forbidden in ordinary repair wave");
  }
  if (stateBootstrapPolicy === "require" &&
      !["trigger_condition", "ineligible"].includes(stateBootstrap.mode)) {
    throw new Error(
      "direct-injection Wave 2 requires trigger_condition or ineligible"
    );
  }
  const initialTrace = applyStateBootstrapTrace(traceBootstrapped, stateBootstrap);
  const budget = output.executionBudget;
  if (!budget || typeof budget !== "object") {
    throw new Error("repair plan executionBudget is required");
  }
  for (const field of ["min", "recommended", "maximum", "maxPerSeed"]) {
    if (!Number.isInteger(budget[field]) || budget[field] < 1) {
      throw new Error(`repair plan executionBudget.${field} must be a positive integer`);
    }
  }
  if (budget.min > budget.recommended ||
      budget.recommended > budget.maximum ||
      budget.maximum > hardMaxRounds) {
    throw new Error(
      "repair plan execution budget must satisfy min <= recommended <= maximum <= hard ceiling"
    );
  }
  if (budget.maxPerSeed > budget.maximum) {
    throw new Error("repair plan maxPerSeed cannot exceed maximum");
  }
  const requestedSeedPolicy = output.seedPolicy;
  if (!requestedSeedPolicy || !ALLOWED_SEED_MODES.has(requestedSeedPolicy.mode)) {
    throw new Error("repair plan seedPolicy.mode is invalid");
  }
  if (typeof requestedSeedPolicy.reason !== "string" || !requestedSeedPolicy.reason.trim()) {
    throw new Error("repair plan seedPolicy.reason is required");
  }
  if (!Number.isInteger(requestedSeedPolicy.maxAttempts) ||
      requestedSeedPolicy.maxAttempts < 1 || requestedSeedPolicy.maxAttempts > 3) {
    throw new Error("repair plan seedPolicy.maxAttempts must be in 1..3");
  }
  if (requestedSeedPolicy.mode === "keep" && requestedSeedPolicy.maxAttempts !== 1) {
    throw new Error("repair plan keep seed policy requires maxAttempts 1");
  }
  if (requestedSeedPolicy.mode === "switch_if_exhausted" &&
      output.failureClass !== "random_dependency") {
    throw new Error("seed switching is allowed only for random_dependency failures");
  }
  const seedPolicy = structuredClone(requestedSeedPolicy);
  if (seedPolicy.mode === "switch_if_exhausted") {
    seedPolicy.maxAttempts = Math.min(3, hardMaxRounds);
  }
  const executionBudget = structuredClone(budget);
  if (seedPolicy.mode === "keep") {
    // maxPerSeed is irrelevant without seed switching. Normalize it instead
    // of spending another model call correcting an otherwise valid plan.
    executionBudget.maxPerSeed = executionBudget.maximum;
  }
  if (executionBudget.maxPerSeed * seedPolicy.maxAttempts <
      executionBudget.maximum) {
    throw new Error(
      "repair plan maximum exceeds maxPerSeed multiplied by seed attempts"
    );
  }
  return {
    milestones: stateBootstrap.mode === "trigger_condition"
      ? []
      : validateMilestones(output.milestones, initialTrace),
    failureClass: output.failureClass,
    executionBudget,
    seedPolicy: structuredClone(seedPolicy),
    reuseDecision,
    bootstrap,
    stateBootstrap,
    initialTrace
  };
}

function validateBootstrap(value, trace, reuseDecision, hasInitialStateEvidence) {
  const bootstrap = value ?? {
    mode: "none",
    basis: "no bootstrap actions requested",
    truncateAfterEventIndex: null,
    events: []
  };
  if (!bootstrap || !ALLOWED_BOOTSTRAP_MODES.has(bootstrap.mode)) {
    throw new Error("repair plan bootstrap.mode is invalid");
  }
  if (typeof bootstrap.basis !== "string" || !bootstrap.basis.trim()) {
    throw new Error("repair plan bootstrap.basis is required");
  }
  if (bootstrap.mode === "none") {
    if (bootstrap.truncateAfterEventIndex != null ||
        (Array.isArray(bootstrap.events) && bootstrap.events.length > 0)) {
      throw new Error("bootstrap none mode cannot modify the Trace");
    }
    return {
      mode: "none",
      basis: bootstrap.basis,
      truncateAfterEventIndex: null,
      events: []
    };
  }
  if (!hasInitialStateEvidence) {
    throw new Error("bootstrap append requires prior executed state evidence");
  }
  if (reuseDecision.mode !== "current") {
    throw new Error("bootstrap append cannot combine current-state evidence with a donor");
  }
  return validateTracePatch(bootstrap, trace, "repair plan bootstrap");
}

function validateStateBootstrap(value, {
  trace,
  failureClass: _failureClass,
  reuseDecision,
  traceBootstrap,
  triggerSpec,
  instrumentation
}) {
  const bootstrap = value ?? {
    mode: "none",
    reason: "the Trace can be repaired through normal replay actions"
  };
  if (!bootstrap || !ALLOWED_STATE_BOOTSTRAP_MODES.has(bootstrap.mode)) {
    throw new Error("repair plan stateBootstrap.mode is invalid");
  }
  if (typeof bootstrap.reason !== "string" || !bootstrap.reason.trim()) {
    throw new Error("repair plan stateBootstrap.reason is required");
  }
  if (bootstrap.mode === "none" || bootstrap.mode === "ineligible") {
    return {
      mode: bootstrap.mode,
      reason: bootstrap.reason,
      fixtureId: null,
      sourceFile: null,
      anchorMode: null,
      exactSource: null,
      instanceExpression: null,
      callsBefore: [],
      writes: [],
      callsAfter: [],
      checks: [],
      auditExpression: null,
      initialEvents: null,
      forbiddenChanges: [],
      observationMs: null,
      triggerDelayMs: null,
      auditProbeId: null,
      healthProbeId: null
    };
  }
  if (reuseDecision.mode !== "current" || traceBootstrap.mode !== "none") {
    throw new Error(
      "trigger_condition cannot be combined with donor reuse or an action bootstrap"
    );
  }
  if (!/^[a-z0-9][a-z0-9_-]{2,80}$/i.test(bootstrap.fixtureId || "")) {
    throw new Error("stateBootstrap.fixtureId is invalid");
  }
  validateStateBootstrapSourceFile(bootstrap.sourceFile);
  if (typeof bootstrap.exactSource !== "string" || !bootstrap.exactSource.trim()) {
    throw new Error("stateBootstrap.exactSource is required");
  }
  if (Buffer.byteLength(bootstrap.exactSource, "utf8") >
      MAX_STATE_BOOTSTRAP_ANCHOR_BYTES) {
    throw new Error("stateBootstrap.exactSource is too large");
  }
  const anchorMode = bootstrap.anchorMode || "wrap_expression";
  if (!ALLOWED_TRIGGER_ANCHOR_MODES.has(anchorMode)) {
    throw new Error("stateBootstrap.anchorMode is invalid");
  }
  const exactSource = bootstrap.exactSource.trim();
  const instanceExpression = anchorMode === "wrap_expression"
    ? validateInstanceFactoryExpression(
        bootstrap.instanceExpression ?? bootstrap.constructorExpression
      )
    : validateInstanceReference(bootstrap.instanceExpression);
  if (anchorMode === "wrap_expression" &&
      exactSource.replace(/;$/, "").trim() !== instanceExpression) {
    throw new Error(
      "wrap_expression exactSource must be exactly the instance-producing expression"
    );
  }
  if (anchorMode === "after_statement" && !/[;}]\s*$/.test(exactSource)) {
    throw new Error("after_statement exactSource must be one complete statement");
  }
  const protectedCallNames = triggerProtectedCallNames(triggerSpec, instrumentation);
  const callsBefore = validateTriggerCalls(
    bootstrap.callsBefore ?? [],
    "stateBootstrap.callsBefore",
    protectedCallNames
  );
  const callsAfter = validateTriggerCalls(
    bootstrap.callsAfter ?? [],
    "stateBootstrap.callsAfter",
    protectedCallNames
  );
  if (!Array.isArray(bootstrap.writes) ||
      bootstrap.writes.length > MAX_STATE_BOOTSTRAP_WRITES) {
    throw new Error(
      `stateBootstrap.writes must contain at most ${MAX_STATE_BOOTSTRAP_WRITES} trigger-condition writes`
    );
  }
  const writes = bootstrap.writes.map((write, index) => {
    if (!write || typeof write !== "object") {
      throw new Error(`stateBootstrap.writes[${index}] must be an object`);
    }
    const path = validateTriggerStatePath(
      write.path,
      `stateBootstrap.writes[${index}].path`
    );
    validateBootstrapJsonValue(write.value, `stateBootstrap.writes[${index}].value`);
    return { path, value: structuredClone(write.value) };
  });
  if (callsBefore.length + writes.length + callsAfter.length === 0) {
    throw new Error("stateBootstrap must contain at least one call or write");
  }
  if (!Array.isArray(bootstrap.checks) || bootstrap.checks.length === 0) {
    throw new Error("stateBootstrap.checks must prove the injected trigger condition");
  }
  const checks = bootstrap.checks.map((check, index) => {
    if (!check || typeof check !== "object") {
      throw new Error(`stateBootstrap.checks[${index}] must be an object`);
    }
    const path = validateTriggerStatePath(
      check.path,
      `stateBootstrap.checks[${index}].path`
    );
    if (!ALLOWED_STATE_CHECK_OPERATORS.has(check.operator)) {
      throw new Error(`stateBootstrap.checks[${index}].operator is invalid`);
    }
    validateBootstrapJsonValue(check.value, `stateBootstrap.checks[${index}].value`);
    return { path, operator: check.operator, value: structuredClone(check.value) };
  });
  if (!Array.isArray(bootstrap.forbiddenChanges) ||
      bootstrap.forbiddenChanges.length === 0 ||
      bootstrap.forbiddenChanges.some(
        (item) => typeof item !== "string" || !item.trim()
      )) {
    throw new Error("stateBootstrap.forbiddenChanges must document protected outcome logic");
  }
  const triggerDelayMs = Number(bootstrap.triggerDelayMs ?? 100);
  if (!Number.isInteger(triggerDelayMs) || triggerDelayMs < 0 ||
      triggerDelayMs > 5000) {
    throw new Error("stateBootstrap.triggerDelayMs must be an integer in 0..5000");
  }
  const observationMs = Number(bootstrap.observationMs);
  if (!Number.isInteger(observationMs) ||
      observationMs < MIN_TRIGGER_OBSERVATION_MS ||
      observationMs > MAX_TRIGGER_OBSERVATION_MS) {
    throw new Error(
      `stateBootstrap.observationMs must be an integer in ` +
      `${MIN_TRIGGER_OBSERVATION_MS}..${MAX_TRIGGER_OBSERVATION_MS}`
    );
  }
  const auditExpression = checks.map(
    (check) =>
      `(__benchmarkGame.${check.path} ${check.operator} ${JSON.stringify(check.value)})`
  ).join(" && ");
  const auditProbeId = `${STATE_BOOTSTRAP_AUDIT_PREFIX}${bootstrap.fixtureId}`;
  const healthProbeId = `${STATE_BOOTSTRAP_HEALTH_PREFIX}${bootstrap.fixtureId}`;
  return {
    mode: "trigger_condition",
    reason: bootstrap.reason,
    fixtureId: bootstrap.fixtureId,
    sourceFile: bootstrap.sourceFile,
    anchorMode,
    exactSource,
    instanceExpression,
    callsBefore,
    writes,
    callsAfter,
    checks,
    auditExpression,
    initialEvents: triggerInjectionEvents(trace, { triggerDelayMs, observationMs }),
    forbiddenChanges: structuredClone(bootstrap.forbiddenChanges),
    observationMs,
    triggerDelayMs,
    auditProbeId,
    healthProbeId
  };
}

function validateTriggerStatePath(value, label) {
  if (typeof value !== "string" ||
      !/^[A-Za-z_$][\w$]*(?:(?:\.[A-Za-z_$][\w$]*)|(?:\[\d+\]))*$/.test(value)) {
    throw new Error(`${label} must be a safe property path`);
  }
  const unsafeSegment = value.split(/[.\[\]]/).filter(Boolean).find((segment) =>
    ["__proto__", "prototype", "constructor"].includes(segment.toLowerCase())
  );
  if (unsafeSegment) {
    throw new Error(`${label} contains unsafe property ${JSON.stringify(unsafeSegment)}`);
  }
  return value;
}

function validateTriggerCalls(value, label, protectedCallNames = new Set()) {
  if (!Array.isArray(value) || value.length > MAX_STATE_BOOTSTRAP_CALLS) {
    throw new Error(`${label} must contain at most ${MAX_STATE_BOOTSTRAP_CALLS} calls`);
  }
  return value.map((call, index) => {
    if (!call || typeof call !== "object") {
      throw new Error(`${label}[${index}] must be an object`);
    }
    const path = validateTriggerStatePath(call.path, `${label}[${index}].path`);
    const lowered = path.toLowerCase();
    if (/(?:^|\.)(?:draw|render|paint|score|award|complete|victory|win)$/.test(lowered)) {
      throw new Error(`${label}[${index}].path targets protected outcome/render logic`);
    }
    const methodName = path.split(".").at(-1).toLowerCase();
    if (protectedCallNames.has(methodName)) {
      throw new Error(
        `${label}[${index}].path directly invokes the target probe anchor; ` +
        "inject its source-grounded state prerequisites instead"
      );
    }
    if (!Array.isArray(call.args) || call.args.length > 8) {
      throw new Error(`${label}[${index}].args must contain at most 8 values`);
    }
    call.args.forEach((arg, argIndex) =>
      validateBootstrapJsonValue(arg, `${label}[${index}].args[${argIndex}]`)
    );
    return { path, args: structuredClone(call.args) };
  });
}

function triggerProtectedCallNames(triggerSpec, instrumentation) {
  const names = new Set();
  const candidates = [
    triggerSpec?.anchor?.symbol,
    instrumentation?.anchor?.symbol
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const name = candidate.split(/[.#]/).filter(Boolean).at(-1);
    if (name && /^[A-Za-z_$][\w$]*$/.test(name)) names.add(name.toLowerCase());
  }
  return names;
}

function validateBootstrapJsonValue(value, label) {
  let encoded;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new Error(`${label} must be JSON-serializable`);
  }
  if (encoded === undefined || Buffer.byteLength(encoded, "utf8") >
      MAX_STATE_BOOTSTRAP_JSON_BYTES) {
    throw new Error(`${label} exceeds the safe JSON value limit`);
  }
  if (value && typeof value === "object") {
    const stack = [value];
    while (stack.length) {
      const current = stack.pop();
      const unsafe = Object.keys(current).find((key) =>
        ["__proto__", "prototype", "constructor"].includes(key.toLowerCase())
      );
      if (unsafe) throw new Error(`${label} contains unsafe key ${JSON.stringify(unsafe)}`);
      for (const child of Object.values(current)) {
        if (child && typeof child === "object") stack.push(child);
      }
    }
  }
}

function validateInstanceFactoryExpression(value) {
  if (typeof value !== "string") {
    throw new Error("stateBootstrap.instanceExpression is required");
  }
  const expression = value.trim();
  const prefix = /^(?:new\s+)?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\(/.exec(expression);
  if (!prefix || /[\r\n`;]/.test(expression) || expression.includes("//") ||
      expression.includes("/*")) {
    throw new Error(
      "stateBootstrap.instanceExpression must be one source-grounded constructor or factory call"
    );
  }
  const openingIndex = expression.indexOf("(", prefix.index);
  let depth = 0;
  let quote = null;
  let escaped = false;
  let closingIndex = -1;
  for (let index = openingIndex; index < expression.length; index++) {
    const character = expression[index];
    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }
    if (character === "\"" || character === "'") {
      quote = character;
      continue;
    }
    if (character === "(") depth++;
    if (character === ")") {
      depth--;
      if (depth === 0) {
        closingIndex = index;
        break;
      }
      if (depth < 0) break;
    }
  }
  if (quote || depth !== 0 || closingIndex !== expression.length - 1) {
    throw new Error(
      "stateBootstrap.instanceExpression must be one balanced call expression"
    );
  }
  return expression;
}

function validateInstanceReference(value) {
  if (typeof value !== "string" ||
      !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(value.trim())) {
    throw new Error(
      "stateBootstrap.instanceExpression must be a side-effect-free identifier or property path"
    );
  }
  return value.trim();
}

function validateStateBootstrapSourceFile(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("stateBootstrap.sourceFile is required");
  }
  const normalized = value.replaceAll("\\", "/");
  if (normalized.startsWith("/") ||
      normalized.split("/").some((part) => part === ".." || part === "")) {
    throw new Error("stateBootstrap.sourceFile must be a safe relative path");
  }
  if (!new Set([".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"]).has(extname(normalized))) {
    throw new Error("stateBootstrap.sourceFile must be a JavaScript or TypeScript source file");
  }
}

function applyStateBootstrapTrace(trace, stateBootstrap) {
  if (stateBootstrap.mode !== "trigger_condition") {
    return structuredClone(trace);
  }
  const candidate = {
    ...structuredClone(trace),
    timing: {
      ...structuredClone(trace.timing || {}),
      postTriggerObservationMs: Math.max(
        Number(trace.timing?.postTriggerObservationMs || 0),
        stateBootstrap.observationMs
      )
    },
    events: structuredClone(stateBootstrap.initialEvents)
  };
  return normalizeRepairedTrace(candidate, trace, {
    randomSeed: traceSeed(trace)
  });
}

function triggerInjectionEvents(trace, { triggerDelayMs, observationMs }) {
  const durationMs = Math.max(
    Number(trace.timing?.postTriggerObservationMs || 0),
    observationMs
  );
  const markerTimeMs = triggerDelayMs;
  return [
    {
      t: markerTimeMs,
      type: "marker",
      label: TRIGGER_OBSERVATION_MARKER_LABEL
    },
    {
      t: markerTimeMs + durationMs,
      type: "wait"
    }
  ];
}

function validateReuseDecision(value, donorVariants) {
  if (!value || !ALLOWED_REUSE_MODES.has(value.mode)) {
    throw new Error("repair plan reuseDecision.mode is invalid");
  }
  if (typeof value.reason !== "string" || !value.reason.trim()) {
    throw new Error("repair plan reuseDecision.reason is required");
  }
  if (value.mode === "current") {
    if (value.donorVariantId != null || value.stateNodeId != null || value.cutoff != null) {
      throw new Error("current reuse mode cannot specify a donor or cutoff");
    }
    return {
      mode: "current",
      donorVariantId: null,
      stateNodeId: null,
      cutoff: null,
      reason: value.reason
    };
  }
  const donor = donorVariants.find(
    (item) => item.variantId === value.donorVariantId
  );
  if (!donor) {
    throw new Error("repair plan selected an unavailable donor variant");
  }
  const stateNode = donor.matchedStateNodes.find(
    (item) => item.stateNodeId === value.stateNodeId
  );
  if (!stateNode) {
    throw new Error("repair plan selected an unavailable donor state node");
  }
  if (stateNode.probeId && !donor.passedProbeIds.includes(stateNode.probeId)) {
    throw new Error("repair plan selected a donor state node without passed-probe evidence");
  }
  if (stateNode.evidenceKind === "executed_visual" &&
      !donor.executedStateEvidence) {
    throw new Error("repair plan selected a donor visual state without executed evidence");
  }
  if (value.mode === "donor_full") {
    if (value.cutoff != null) {
      throw new Error("donor_full reuse mode cannot specify a cutoff");
    }
    return {
      mode: value.mode,
      donorVariantId: donor.variantId,
      stateNodeId: stateNode.stateNodeId,
      cutoff: null,
      reason: value.reason
    };
  }
  const eventIndex = Number(value.cutoff?.eventIndex);
  if (!Number.isInteger(eventIndex) ||
      eventIndex < 0 ||
      eventIndex >= donor.trace.events.length) {
    throw new Error("donor_prefix requires a valid inclusive cutoff.eventIndex");
  }
  if (!donor.candidateCutoffs.some((item) => item.eventIndex === eventIndex)) {
    throw new Error("donor_prefix cutoff must use a supplied stable candidate boundary");
  }
  return {
    mode: value.mode,
    donorVariantId: donor.variantId,
    stateNodeId: stateNode.stateNodeId,
    cutoff: { eventIndex },
    reason: value.reason
  };
}

function applyReuseDecision({ originalTrace, donorVariants, reuseDecision }) {
  if (reuseDecision.mode === "current") {
    return structuredClone(originalTrace);
  }
  const donor = donorVariants.find(
    (item) => item.variantId === reuseDecision.donorVariantId
  );
  const donorTrace = donor.trace;
  const events = reuseDecision.mode === "donor_full"
    ? donorTrace.events
    : donorTrace.events.slice(0, reuseDecision.cutoff.eventIndex + 1);
  const maxDurationMs = Math.min(
    MAX_TRACE_DURATION_MS,
    Math.max(
      Number(originalTrace.timing?.maxDurationMs || 0),
      Number(donorTrace.timing?.maxDurationMs || 0),
      ...events.map((event) => Number(event.t || 0))
    )
  );
  const trace = {
    ...structuredClone(donorTrace),
    name: originalTrace.name,
    purpose: originalTrace.purpose,
    coverage: structuredClone(originalTrace.coverage || []),
    viewport: structuredClone(donorTrace.viewport),
    coordinates: donorTrace.coordinates
      ? structuredClone(donorTrace.coordinates)
      : structuredClone(originalTrace.coordinates),
    target: {
      ...structuredClone(originalTrace.target || {}),
      ...structuredClone(donorTrace.target || {}),
      randomSeed: traceSeed(donorTrace)
    },
    timing: {
      ...structuredClone(originalTrace.timing || {}),
      ...structuredClone(donorTrace.timing || {}),
      postTriggerObservationMs:
        originalTrace.timing?.postTriggerObservationMs ??
        donorTrace.timing?.postTriggerObservationMs,
      maxDurationMs
    },
    events: structuredClone(events)
  };
  validateTrace(trace);
  return trace;
}

function validateTracePatch(value, trace, label = "trace patch") {
  const cutoff = Number(value.truncateAfterEventIndex);
  if (!Number.isInteger(cutoff) || cutoff < -1 || cutoff >= trace.events.length) {
    throw new Error(`${label} requires a valid truncateAfterEventIndex`);
  }
  if (!Array.isArray(value.events) || value.events.length === 0) {
    throw new Error(`${label} requires at least one replacement event`);
  }
  const patch = {
    mode: "append",
    basis: value.basis || value.reason || "advance from executed evidence",
    truncateAfterEventIndex: cutoff,
    events: structuredClone(value.events)
  };
  const candidate = applyTracePatch(trace, patch, { label });
  if (JSON.stringify(candidate.events) === JSON.stringify(trace.events)) {
    throw new Error(`${label} must change the executable Trace`);
  }
  return patch;
}

function applyTracePatch(trace, patch, { label = "trace patch" } = {}) {
  if (!patch || patch.mode === "none") return structuredClone(trace);
  const prefix = trace.events.slice(0, patch.truncateAfterEventIndex + 1);
  const events = [...structuredClone(prefix), ...structuredClone(patch.events)];
  const latestTime = Math.max(0, ...events.map((event) => Number(event.t || 0)));
  const maxDurationMs = Math.min(
    MAX_TRACE_DURATION_MS,
    Math.max(Number(trace.timing?.maxDurationMs || 0), latestTime + 500)
  );
  const candidate = {
    ...structuredClone(trace),
    timing: {
      ...structuredClone(trace.timing || {}),
      maxDurationMs
    },
    events
  };
  try {
    return normalizeRepairedTrace(candidate, trace, {
      randomSeed: traceSeed(trace)
    });
  } catch (error) {
    throw new Error(`${label} is invalid: ${error.message}`);
  }
}

function normalizeDonorVariants(values, trace) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const output = [];
  for (const value of values) {
    if (!value || typeof value.variantId !== "string" ||
        !value.variantId || seen.has(value.variantId) ||
        value.traceName === trace.name || !value.trace) {
      continue;
    }
    try {
      validateTrace(value.trace);
    } catch {
      continue;
    }
    const passedProbeIds = Array.isArray(value.passedProbeIds)
      ? [...new Set(value.passedProbeIds.map(String))]
      : [];
    if (passedProbeIds.length === 0) continue;
    seen.add(value.variantId);
    output.push({
      variantId: value.variantId,
      originalTraceNumber: Number(value.originalTraceNumber) || null,
      traceName: value.traceName || value.trace.name,
      purpose: value.purpose || value.trace.purpose || "",
      wave: Number.isInteger(value.wave) ? value.wave : null,
      ownProbePassed: Boolean(value.ownProbePassed),
      donorConfidence: value.ownProbePassed
        ? "complete_trace"
        : "probe_verified_partial",
      executedStateEvidence: value.executedStateEvidence
        ? structuredClone(value.executedStateEvidence)
        : null,
      passedProbeIds,
      stateSummary: value.stateSummary || null,
      matchedStateNodes: Array.isArray(value.matchedStateNodes)
        ? structuredClone(value.matchedStateNodes).slice(0, 8)
        : [],
      candidateCutoffs: Array.isArray(value.candidateCutoffs)
        ? structuredClone(value.candidateCutoffs).slice(0, 16)
        : [],
      trace: structuredClone(value.trace)
    });
  }
  return output;
}

function normalizeInitialStateEvidence(value) {
  if (!value || typeof value !== "object") return null;
  const imagePaths = Array.isArray(value.imagePaths)
    ? value.imagePaths.filter((item) => typeof item === "string" && item).slice(-8)
    : [];
  if (!imagePaths.length) return null;
  return {
    source: value.source || "previous_executed_replay",
    roundNumber: Number.isInteger(value.roundNumber) ? value.roundNumber : null,
    randomSeed: value.randomSeed || null,
    stateSummary: value.stateSummary || null,
    completedMilestoneIds: Array.isArray(value.completedMilestoneIds)
      ? value.completedMilestoneIds.map(String)
      : [],
    finalProbe: value.finalProbe || null,
    imagePaths
  };
}

function compactInitialStateEvidence(value) {
  if (!value) return null;
  return {
    source: value.source,
    roundNumber: value.roundNumber,
    randomSeed: value.randomSeed,
    stateSummary: value.stateSummary,
    completedMilestoneIds: value.completedMilestoneIds,
    finalProbe: value.finalProbe,
    attachedImages: value.imagePaths.map((_, index) => ({
      index,
      role: index === value.imagePaths.length - 1
        ? "final replay frame"
        : "milestone checkpoint"
    }))
  };
}

function compactDonorForPrompt(donor) {
  return {
    variantId: donor.variantId,
    originalTraceNumber: donor.originalTraceNumber,
    traceName: donor.traceName,
    purpose: donor.purpose,
    wave: donor.wave,
    ownProbePassed: donor.ownProbePassed,
    donorConfidence: donor.donorConfidence,
    executedStateEvidence: donor.executedStateEvidence,
    passedProbeIds: donor.passedProbeIds,
    stateSummary: donor.stateSummary,
    matchedStateNodes: donor.matchedStateNodes,
    candidateCutoffs: donor.candidateCutoffs,
    viewport: donor.trace.viewport,
    randomSeed: traceSeed(donor.trace),
    timing: donor.trace.timing,
    events: donor.trace.events.map((event, eventIndex) => ({
      eventIndex,
      ...event
    }))
  };
}

function validateMilestones(milestones, trace) {
  if (!Array.isArray(milestones) || milestones.length < 1) {
    throw new Error("repair plan must contain at least 1 milestone");
  }
  const ids = new Set();
  const maxDurationMs = Number(trace.timing?.maxDurationMs || 0);
  for (const [index, milestone] of milestones.entries()) {
    if (!milestone || typeof milestone !== "object") {
      throw new Error(`milestone ${index} must be an object`);
    }
    const id = String(milestone.id || "");
    if (!/^[a-z0-9_]+$/.test(id) || ids.has(id)) {
      throw new Error(`milestone ${index} has an invalid or duplicate id`);
    }
    ids.add(id);
    const time = Number(milestone.checkpoint?.t);
    if (
      !Number.isFinite(time) ||
      time < 0 ||
      (maxDurationMs > 0 && time > maxDurationMs)
    ) {
      throw new Error(`milestone ${id} has an invalid checkpoint time`);
    }
    for (const field of [
      "description",
      "sourceBasis",
      "actionGoal"
    ]) {
      if (typeof milestone[field] !== "string" || !milestone[field].trim()) {
        throw new Error(`milestone ${id} requires ${field}`);
      }
    }
    for (const field of ["visiblePassCriteria", "visibleFailCriteria"]) {
      if (
        !Array.isArray(milestone[field]) ||
        milestone[field].length === 0 ||
        milestone[field].some((value) => typeof value !== "string" || !value.trim())
      ) {
        throw new Error(`milestone ${id} requires non-empty ${field}`);
      }
    }
  }
  return structuredClone(milestones);
}

function validateReview(output, {
  trace,
  milestones,
  seedPolicy,
  seedAttempt,
  maxSeedAttempts,
  failureClass,
  roundNumber,
  maxRounds
}) {
  if (output?.version !== 1 || output?.stage !== "review_and_repair") {
    throw new Error("repair review must have version 1 and stage review_and_repair");
  }
  if (output.traceName !== trace.name) {
    throw new Error("repair review traceName does not match the Trace");
  }
  if (!Array.isArray(output.milestoneResults)) {
    throw new Error("repair review milestoneResults must be an array");
  }
  const resultById = new Map();
  for (const result of output.milestoneResults) {
    if (!milestones.some((milestone) => milestone.id === result?.id)) {
      throw new Error(`repair review returned unknown milestone ${result?.id}`);
    }
    if (resultById.has(result.id)) {
      throw new Error(`repair review duplicated milestone ${result.id}`);
    }
    if (!ALLOWED_MILESTONE_STATUSES.has(result.status)) {
      throw new Error(`repair review has invalid status for ${result.id}`);
    }
    if (typeof result.evidence !== "string") {
      throw new Error(`repair review milestone ${result.id} requires evidence`);
    }
    resultById.set(result.id, result);
  }
  for (const milestone of milestones) {
    if (!resultById.has(milestone.id)) {
      throw new Error(`repair review omitted milestone ${milestone.id}`);
    }
  }
  if (!ALLOWED_OUTCOMES.has(output.outcome)) {
    throw new Error("repair review has an invalid outcome");
  }
  if (typeof output.diagnosis !== "string" || !output.diagnosis.trim()) {
    throw new Error("repair review diagnosis is required");
  }
  if (output.outcome === "repair" && !output.repairedTrace && !output.tracePatch) {
    throw new Error("repair outcome requires repairedTrace or tracePatch");
  }
  if (!output.progress || typeof output.progress !== "object") {
    throw new Error("repair review progress is required");
  }
  if (!Array.isArray(output.progress.completedMilestoneIds) ||
      output.progress.completedMilestoneIds.some(
        (id) => !milestones.some((milestone) => milestone.id === id)
      )) {
    throw new Error("repair review progress.completedMilestoneIds is invalid");
  }
  if (output.progress.completedGameRounds !== null &&
      (!Number.isInteger(output.progress.completedGameRounds) ||
       output.progress.completedGameRounds < 0)) {
    throw new Error("repair review completedGameRounds must be null or non-negative");
  }
  if (typeof output.progress.stateSummary !== "string" ||
      !output.progress.stateSummary.trim() ||
      typeof output.progress.advancedSincePrevious !== "boolean") {
    throw new Error("repair review progress summary and advancement flag are required");
  }
  if (!output.seedDecision ||
      !ALLOWED_SEED_ACTIONS.has(output.seedDecision.action) ||
      typeof output.seedDecision.reason !== "string" ||
      !output.seedDecision.reason.trim()) {
    throw new Error("repair review seedDecision is invalid");
  }
  if (output.seedDecision.action === "switch" &&
      (output.outcome !== "repair" ||
       seedPolicy.mode !== "switch_if_exhausted" ||
       seedAttempt >= maxSeedAttempts)) {
    throw new Error("repair review requested an unavailable deterministic seed switch");
  }
  if (output.outcome !== "repair" && output.seedDecision.action !== "keep") {
    throw new Error("only a repair outcome may request a seed switch");
  }
  if (output.outcome === "blocked" && roundNumber < maxRounds &&
      failureClass !== "probe_suspect") {
    throw new Error("blocked is not allowed while executable repair rounds remain");
  }
  if (output.outcome === "repair") {
    let normalizedTrace;
    if (output.tracePatch) {
      const patch = validateTracePatch(output.tracePatch, trace, "repair review tracePatch");
      normalizedTrace = applyTracePatch(trace, patch, {
        label: "repair review tracePatch"
      });
      output.tracePatch = patch;
      output.repairedTrace = normalizedTrace;
    } else {
      normalizedTrace = normalizeRepairedTrace(output.repairedTrace, trace, {
        randomSeed: traceSeed(trace)
      });
    }
    if (output.seedDecision.action === "keep" &&
        JSON.stringify(normalizedTrace.events) === JSON.stringify(trace.events)) {
      throw new Error("repair review must change the executable Trace or switch seed");
    }
    if (output.nextMilestones != null) {
      validateMilestones(output.nextMilestones, normalizedTrace);
    }
  }
  const firstFailed = output.milestoneResults.find(
    (result) => result.status === "fail" || result.status === "uncertain"
  );
  if ((output.firstFailedMilestoneId ?? null) !== (firstFailed?.id ?? null)) {
    throw new Error("repair review firstFailedMilestoneId is inconsistent");
  }
  return output;
}

function normalizeRepairedTrace(candidate, original, { randomSeed } = {}) {
  validateTrace(candidate);
  let normalized = {
    ...candidate,
    name: original.name,
    purpose: original.purpose,
    coverage: original.coverage,
    viewport: structuredClone(original.viewport),
    coordinates: original.coordinates
      ? structuredClone(original.coordinates)
      : candidate.coordinates,
    target: {
      ...original.target,
      randomSeed: randomSeed ?? traceSeed(original)
    },
    randomSeed: undefined,
    determinism: original.determinism
  };
  const observationDuration = Math.max(
    Number(candidate.timing?.postTriggerObservationMs || 0),
    Number(original.timing?.postTriggerObservationMs || 0)
  ) || undefined;
  if (observationDuration != null) {
    normalized = normalizeTraceObservation({
      ...normalized,
      timing: {
        ...(normalized.timing || {}),
        postTriggerObservationMs: observationDuration
      }
    }, {
      fallbackDurationMs: original.timing?.postTriggerObservationMs,
      required: true,
      appendWait: true
    });
  }
  const maxDurationMs = Number(normalized.timing?.maxDurationMs || 0);
  if (
    !Number.isFinite(maxDurationMs) ||
    maxDurationMs <= 0 ||
    maxDurationMs > MAX_TRACE_DURATION_MS
  ) {
    throw new Error(`repaired Trace maxDurationMs must be in 1..${MAX_TRACE_DURATION_MS}`);
  }
  for (const [index, event] of normalized.events.entries()) {
    const time = event.t != null
      ? Number(event.t)
      : Number(event.frame) * 1000 / Number(normalized.timing?.fps || 60);
    if (!Number.isFinite(time) || time < 0 || time > maxDurationMs) {
      throw new Error(`repaired Trace event ${index} has an invalid time`);
    }
    if (!ALLOWED_REPAIR_EVENT_TYPES.has(event.type)) {
      throw new Error(
        `repaired Trace event ${index} has unsupported type ${JSON.stringify(event.type)}`
      );
    }
    if (event.type.startsWith("pointer.") &&
        (!Number.isFinite(Number(event.x)) || !Number.isFinite(Number(event.y)))) {
      throw new Error(`repaired Trace event ${index} requires numeric x/y`);
    }
    if (event.type.startsWith("key.") && !(event.key ?? event.keycode)) {
      throw new Error(`repaired Trace event ${index} requires key`);
    }
  }
  return normalized;
}

async function requestValidatedJson({
  profile,
  skill,
  label,
  baseText,
  imagePaths = [],
  createCompletion,
  validate,
  directory,
  stem,
  sourceSnapshot,
  attachments
}) {
  let previousFailure = null;
  let lastError;
  for (let attempt = 1; attempt <= MAX_RESPONSE_ATTEMPTS; attempt++) {
    const correction = previousFailure
      ? [
          "",
          "YOUR PREVIOUS RESPONSE WAS REJECTED BEFORE ANY NEW GAME REPLAY.",
          `VALIDATION ERROR: ${previousFailure.error}`,
          "Return a corrected JSON object only. Preserve the requested semantics and use only " +
            "supported Trace actions.",
          "PREVIOUS RESPONSE:",
          previousFailure.text.slice(-16000)
        ].join("\n")
      : "";
    const text = `${baseText}${correction}`;
    const content = imagePaths.length > 0
      ? await multimodalContent({ text, imagePaths })
      : text;
    const messages = [
      { role: "system", content: skill },
      { role: "user", content }
    ];
    const response = await createCompletion(
      profile,
      messages,
      attempt === 1 ? label : `${label} format retry ${attempt}`
    );
    let output = null;
    let validated;
    let validationError = null;
    try {
      output = extractJsonObject(response.text, label);
      validated = validate(output);
    } catch (error) {
      validationError = error;
      lastError = error;
    }
    const artifactStem = validationError
      ? `${stem}-invalid-${String(attempt).padStart(2, "0")}`
      : stem;
    const artifacts = await writeRepairCallArtifacts({
      directory,
      stem: artifactStem,
      messages,
      response,
      output: validationError
        ? {
            validationError: validationError.message,
            parsedOutput: output
          }
        : output,
      sourceSnapshot,
      attachments
    });
    if (!validationError) {
      return { messages, response, output, validated, artifacts, attempts: attempt };
    }
    console.warn(
      `[repair-traces] ${label} response attempt ${attempt}/${MAX_RESPONSE_ATTEMPTS} ` +
      `rejected: ${validationError.message}`
    );
    previousFailure = {
      error: validationError.message,
      text: response.text
    };
  }
  throw new Error(
    `${label} returned invalid output after ${MAX_RESPONSE_ATTEMPTS} attempt(s): ` +
    `${lastError?.message || "unknown validation error"}`
  );
}

function traceSeed(trace, suite) {
  return trace?.target?.randomSeed ??
    trace?.randomSeed ??
    suite?.determinism?.probeSeed ??
    null;
}

function derivedRepairSeed(baseSeed, traceName, attempt) {
  return `${String(baseSeed ?? traceName)}:repair-seed-${attempt}`;
}

async function multimodalContent({ text, imagePaths }) {
  const content = [{ type: "text", text }];
  for (const imagePath of imagePaths) {
    const image = await readFile(imagePath);
    content.push({
      type: "image_url",
      image_url: {
        url: `data:${imageMime(imagePath)};base64,${image.toString("base64")}`
      }
    });
  }
  return content;
}

async function writeRepairCallArtifacts({
  directory,
  stem,
  messages,
  response,
  output,
  sourceSnapshot,
  attachments
}) {
  return {
    input: await writeJson(join(directory, `${stem}.input.json`), {
      messages: sanitizeMessages(messages),
      sourceSnapshot: sourceSnapshot
        ? {
            rootName: sourceSnapshot.rootName,
            includedFileCount: sourceSnapshot.includedFileCount,
            includedBytes: sourceSnapshot.includedBytes,
            omittedFileCount: sourceSnapshot.omittedFileCount
          }
        : undefined,
      attachments
    }),
    raw: await writeText(join(directory, `${stem}.raw.txt`), response.text),
    response: await writeJson(
      join(directory, `${stem}.response.json`),
      response.payload
    ),
    output: await writeJson(join(directory, `${stem}.output.json`), output)
  };
}

function sanitizeMessages(messages) {
  return messages.map((message) => ({
    ...message,
    content: Array.isArray(message.content)
      ? message.content.map((part) => {
          if (part?.image_url?.url?.startsWith("data:")) {
            return {
              ...part,
              image_url: { url: `[embedded image omitted: ${part.image_url.url.length} chars]` }
            };
          }
          return part;
        })
      : message.content
  }));
}

function selectFailedTraces({
  suite,
  verification,
  instrumentation,
  traceNumbers
}) {
  const requested = traceNumbers?.length
    ? new Set(traceNumbers.map(Number))
    : null;
  const verificationByName = new Map(
    verification.results.map((result) => [result.traceName, result])
  );
  const instrumentationByName = new Map(
    instrumentation.entries.map((entry) => [entry.traceName, entry])
  );
  return suite.traces.flatMap((trace, index) => {
    const traceNumber = index + 1;
    const result = verificationByName.get(trace.name);
    if (
      result?.status !== "failed" ||
      (requested && !requested.has(traceNumber))
    ) {
      return [];
    }
    const entry = instrumentationByName.get(trace.name);
    const probePlan = suite.probePlans?.[index] || null;
    const triggerSpec = suite.triggerSpecs[index];
    const supportedProbe =
      probePlan?.status === "single_probe" ||
      entry?.status === "instrumented";
    if (!entry || !supportedProbe || entry.status !== "instrumented") {
      throw new Error(`trace ${trace.name} does not have a supported final verifier`);
    }
    if (!triggerSpec || triggerSpec.traceName !== trace.name) {
      throw new Error(`trace ${trace.name} does not have a matching trigger specification`);
    }
    return [{
      index,
      traceNumber,
      trace,
      triggerSpec,
      verification: result,
      instrumentation: {
        report: instrumentation,
        entry
      },
      verificationMode: "source_probe"
    }];
  });
}

function assertRepairInputs({ suite, verification, instrumentation }) {
  if (!Array.isArray(suite?.traces) || !Array.isArray(suite?.triggerSpecs)) {
    throw new Error("repair requires a Trace Suite with triggerSpecs");
  }
  if (!Array.isArray(verification?.results)) {
    throw new Error("repair requires a trigger verification report");
  }
  if (!Array.isArray(instrumentation?.entries)) {
    throw new Error("repair requires an instrumentation report");
  }
}

function imageMime(path) {
  if (extname(path).toLowerCase() === ".jpg" ||
      extname(path).toLowerCase() === ".jpeg") {
    return "image/jpeg";
  }
  return "image/png";
}

function safeName(value) {
  return String(value || "trace")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "trace";
}

function boundedInteger(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}
