import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { createChatCompletion } from "./api-client.mjs";
import { extractJsonObject } from "./contracts.mjs";
import { establishDeterministicRuntime } from "./determinism-stage.mjs";
import { collectSourceSnapshot, formatSourceSnapshot } from "./source-context.mjs";
import { scanSourceBehaviorInventory } from "./source-behavior-scanner.mjs";
import { generateComprehensiveTargetPlan } from "./target-planner.mjs";
import {
  createLlmProbeInstrumentationSession
} from "./llm-probe-instrumenter.mjs";
import {
  MAX_TRACE_DURATION_MS,
  TRIGGER_OBSERVATION_MARKER_LABEL,
  normalizeTraceObservation
} from "./trace-observation.mjs";
import {
  normalizeTargetDefinition,
  normalizeTargetDefinitions
} from "./target-contract.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT_PATH = join(HERE, "..", "prompts", "trace-agent.system.md");
const TRIGGER_SKILL_PATH = join(HERE, "..", "skills", "trigger-spec", "SKILL.md");
const INSTRUMENTATION_SKILL_PATH = join(
  HERE,
  "..",
  "skills",
  "probe-instrumentation",
  "SKILL.md"
);
const TRACE_BATCH_SIZE = 10;
const TRACE_BATCH_MAX_ATTEMPTS = 2;
const PROBE_PLAN_VERSION = 6;
const PROBE_PLAN_MAX_ATTEMPTS = 3;
const VALUE_OPERATORS = new Set(["===", "!==", ">", ">=", "<", "<="]);
const TRANSITION_OPERATORS = new Set([
  ...VALUE_OPERATORS,
  "changed",
  "increased",
  "decreased"
]);
const PROBE_TEMPLATES = Object.freeze({
  function_reached: {
    spanKind: "function",
    mode: "function_entry",
    assertionType: "reached"
  },
  branch_reached: {
    spanKind: "branch",
    mode: "branch_entry",
    assertionType: "reached"
  },
  statement_before_reached: {
    spanKind: "statement",
    mode: "before_statement",
    assertionType: "reached"
  },
  statement_after_reached: {
    spanKind: "statement",
    mode: "after_statement",
    assertionType: "reached"
  },
  expression_result: {
    spanKind: "expression",
    mode: "wrap_expression",
    assertionType: "expression_result"
  },
  statement_state_value: {
    spanKind: "statement",
    mode: "after_statement",
    assertionType: "state_value"
  },
  statement_state_transition: {
    spanKind: "statement",
    mode: "around_statement",
    assertionType: "state_transition"
  }
});

export async function generateTargets(options) {
  const {
    formattedSource: _formattedSource,
    determinismSummary: _determinismSummary,
    ...output
  } = await generateTargetPlanningContext({
    ...options,
    requirements: "",
    runDeterminism: false,
    logLabel: options.logLabel || "targets"
  });
  return {
    ...output,
    rawText: output.calls.map((call) => call.rawText).join("\n"),
    rawResponse: output.calls.map((call) => call.rawResponse)
  };
}

export async function generateTrace({
  profile,
  sourceRoot,
  runtimeRoot,
  url,
  path,
  port,
  autoBuild,
  determinismArtifactDir,
  requirements = "",
  targetPlan: suppliedTargetPlan,
  onCall,
  resume = false,
  resumePrefix,
  instrumentationOutputRoot,
  instrumentationForce = false,
  instrumentationValidateBuild,
  createInstrumentationSession = createLlmProbeInstrumentationSession,
  establishDeterminism = establishDeterministicRuntime,
  scanSource = scanSourceBehaviorInventory,
  planTargets = generateComprehensiveTargetPlan
}) {
  if (resume && !resumePrefix) {
    throw new Error("trace resume requires a resumePrefix containing saved batch artifacts");
  }
  if (resume && !suppliedTargetPlan) {
    throw new Error("trace resume requires a supplied target plan");
  }
  const [systemPrompt, triggerSystemPrompt, instrumentationSystemPrompt] =
  await Promise.all([
    readFile(SYSTEM_PROMPT_PATH, "utf8"),
    readFile(TRIGGER_SKILL_PATH, "utf8"),
    instrumentationOutputRoot
      ? readFile(INSTRUMENTATION_SKILL_PATH, "utf8")
      : Promise.resolve(null)
  ]);
  const targetContext = await generateTargetPlanningContext({
    profile,
    sourceRoot,
    runtimeRoot,
    url,
    path,
    port,
    autoBuild,
    determinismArtifactDir,
    requirements,
    targetPlan: suppliedTargetPlan,
    onCall,
    establishDeterminism,
    scanSource,
    planTargets,
    logLabel: "trace"
  });
  const {
    determinism,
    determinismSummary,
    formattedSource,
    sourceSummary,
    sourceBehaviorInventory,
    rawTargetPlan,
    targetPruning,
    targetPlan,
    targetPlanning,
    targets
  } = targetContext;
  const calls = [...targetContext.calls];
  const warnings = [...targetContext.warnings];
  const scenarios = [];
  const traces = [];
  const probePlans = [];
  const triggerSpecs = [];
  const targetItems = targets.map((target, index) => {
    const fallbackTargetId = `target-${String(index + 1).padStart(3, "0")}`;
    const normalized = normalizeTargetDefinition(target, {
      label: `trace target ${index + 1}`,
      targetId: fallbackTargetId,
      allowLegacy: true
    });
    return {
      targetId: normalized.targetId || fallbackTargetId,
      targetText: normalized.targetText,
      ...(normalized.kind === "structured"
        ? {
            condition: normalized.condition,
            expectedOutcome: normalized.expectedOutcome
          }
        : { legacy: true })
    };
  });
  const batches = chunk(targetItems, TRACE_BATCH_SIZE);

  // Phase 1 is intentionally complete before any probe planning or source mutation begins.
  // This gives trace generation an independent checkpoint boundary and prevents a probe or
  // instrumentation failure from leaving later requirements without traces.
  for (const [batchIndex, targetBatch] of batches.entries()) {
    const savedBatch = resume
      ? await loadSavedTraceBatch({
          prefix: resumePrefix,
          batchIndex,
          targetBatch
        })
      : null;
    if (savedBatch) {
      console.log(
        `[trace] phase 1/2 resume trace batch ${batchIndex + 1}/${batches.length}`
      );
      traces.push(...savedBatch.traces);
      scenarios.push(
        ...targetBatch.map((target, index) =>
          targetTriggerContext(target, savedBatch.traces[index])
        )
      );
      continue;
    }
    console.log(
      `[trace] phase 1/2 generating trace batch ${batchIndex + 1}/${batches.length} ` +
      `with ${targetBatch.length} structured requirement(s)`
    );
    const traceUserPrompt = [
      "Generate exactly one independent replay trace for every structured validation requirement.",
      "Use requirement.condition as the exact trigger-entry goal. Do not broaden it and do not require requirement.expectedOutcome for Trace success.",
      "Analyze the source directly to find the controls and action sequence that enter the condition.",
      "Choose timing.postTriggerObservationMs from the source and expected outcome so the later recording has enough time to show the complete downstream effect. This wait captures evidence only; it is not an assertion.",
      "Put exactly one trigger-state observation marker at the point the condition should have been entered, and keep the timeline active for the full observation window.",
      "Preserve input order and put the exact requirement.targetId in trace.coverage.",
      "Return traces only. Do not return a scenario decomposition, probe plan, source edit, judgment, or repair.",
      "",
      "STRUCTURED VALIDATION REQUIREMENTS:",
      JSON.stringify({ requirements: targetBatch }, null, 2),
      "",
      "DETERMINISTIC RUNTIME:",
      JSON.stringify(determinismSummary, null, 2),
      "",
      formattedSource
    ].join("\n");
    let traceMessages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: traceUserPrompt }
    ];
    let batchTraces = null;
    let lastTraceError = null;
    for (let attemptIndex = 0; attemptIndex < TRACE_BATCH_MAX_ATTEMPTS; attemptIndex++) {
      if (attemptIndex > 0) {
        console.log(
          `[trace] regenerating trace batch ${batchIndex + 1}/${batches.length}, ` +
          `attempt ${attemptIndex + 1}/${TRACE_BATCH_MAX_ATTEMPTS}`
        );
      }
      const traceResponse = await createChatCompletion(
        profile,
        traceMessages,
        attemptIndex === 0
          ? `Trace Agent batch ${batchIndex + 1}`
          : `Trace Agent batch ${batchIndex + 1} repair ${attemptIndex}`
      );
      const traceCall = parseCall({
        stage: "trace-batch",
        batchIndex,
        attemptIndex,
        input: {
          messages: traceMessages,
          targets: targetBatch,
          sourceSnapshot: sourceSummary
        },
        response: traceResponse,
        label: `Trace Agent batch ${batchIndex + 1} attempt ${attemptIndex + 1} response`
      });
      const normalizedTraceBatch = traceCall.parseError
        ? failedTraceBatch(targetBatch, traceCall.parseError)
        : normalizeTraceBatchDetailed(
            traceList(traceCall.output),
            targetBatch
          );
      traceCall.validationError = normalizedTraceBatch.error;
      calls.push(traceCall);
      if (onCall) await onCall(traceCall);
      if (!normalizedTraceBatch.error) {
        batchTraces = normalizedTraceBatch.traces;
        if (attemptIndex > 0) {
          warnings.push(
            `Trace Agent batch ${batchIndex + 1} accepted after ${attemptIndex + 1} attempts`
          );
        }
        break;
      }

      lastTraceError = normalizedTraceBatch.error;
      console.warn(
        `[trace] Trace Agent batch ${batchIndex + 1} attempt ${attemptIndex + 1} ` +
        `rejected: ${lastTraceError}`
      );
      if (attemptIndex + 1 < TRACE_BATCH_MAX_ATTEMPTS) {
        traceMessages = [
          ...traceMessages,
          { role: "assistant", content: traceResponse.text },
          {
            role: "user",
            content: traceBatchRepairPrompt({
              error: lastTraceError,
              expectedCount: targetBatch.length
            })
          }
        ];
        continue;
      }

      batchTraces = traceBatchWithSkippedFailures(
        normalizedTraceBatch,
        targetBatch,
        lastTraceError
      );
      const skipped = batchTraces.filter(isTraceGenerationSkipped).length;
      warnings.push(
        `Trace Agent batch ${batchIndex + 1} remained invalid after ` +
        `${TRACE_BATCH_MAX_ATTEMPTS} attempts; marked ${skipped} requirement(s) ` +
        `as replay/trace unmet`
      );
      console.warn(
        `[trace] Trace Agent batch ${batchIndex + 1} continuing with ` +
        `${skipped} skipped replay/trace requirement(s)`
      );
    }
    if (!batchTraces) {
      throw new Error(
        `Trace Agent batch ${batchIndex + 1} failed without a recoverable result: ` +
        `${lastTraceError || "unknown error"}`
      );
    }
    traces.push(...batchTraces);
    scenarios.push(
      ...targetBatch.map((target, index) =>
        targetTriggerContext(target, batchTraces[index])
      )
    );
  }

  if (traces.length !== targets.length) {
    throw new Error(
      `trace phase completeness invariant failed: expected ${targets.length} trace(s), ` +
      `received ${traces.length}`
    );
  }
  console.log(
    `[trace] phase 1/2 completed: ${traces.length} trace(s) generated; ` +
    `starting probe planning and instrumentation`
  );

  const instrumentationSession = instrumentationOutputRoot
    ? await createInstrumentationSession({
        profile,
        sourceRoot,
        outputRoot: instrumentationOutputRoot,
        force: instrumentationForce,
        resume,
        autoBuild,
        path,
        systemPrompt: instrumentationSystemPrompt,
        validateBuild: instrumentationValidateBuild,
        onCall: async (call) => {
          calls.push(call);
          if (onCall) await onCall(call);
        }
      })
    : null;

  // Phase 2 starts only after the trace-phase invariant above has passed. Probe planning gets a
  // fresh, self-contained conversation containing only the trace, exact trigger condition, and
  // source. Source instrumentation then continues that accepted probe-plan conversation.
  let traceOffset = 0;
  for (const [batchIndex, targetBatch] of batches.entries()) {
    const batchTraces = traces.slice(traceOffset, traceOffset + targetBatch.length);
    const batchScenarios = scenarios.slice(traceOffset, traceOffset + targetBatch.length);
    traceOffset += targetBatch.length;
    const savedBatch = resume
      ? await loadSavedProbeBatch({
          prefix: resumePrefix,
          batchIndex,
          targetBatch,
          traces: batchTraces,
          scenarios: batchScenarios
        })
      : null;
    if (savedBatch) {
      console.log(
        `[trace] phase 2/2 resume probe batch ${batchIndex + 1}/${batches.length}`
      );
      if (instrumentationSession) {
        const restored = await instrumentationSession.restoreBatch({
          batchIndex,
          plans: savedBatch.probePlans,
          traces: batchTraces,
          scenarios: batchScenarios
        });
        if (restored.restored) {
          console.log(
            `[trace] restored completed probe instrumentation for batch ${batchIndex + 1}/${batches.length}`
          );
        } else {
          console.log(
            `[trace] batch ${batchIndex + 1}/${batches.length} has ` +
            `${restored.missingProbeIds.length} missing probe marker(s); retrying instrumentation only`
          );
          await instrumentationSession.instrumentBatch({
            batchIndex,
            plans: savedBatch.probePlans,
            traces: batchTraces,
            scenarios: batchScenarios,
            probeMessages: savedBatch.probeMessages,
            acceptedProbeResponseText: savedBatch.acceptedProbeResponseText
          });
        }
      }
      probePlans.push(...savedBatch.probePlans);
      triggerSpecs.push(
        ...savedBatch.probePlans.map((plan, index) =>
          toLegacyTriggerSpec(plan, batchTraces[index])
        )
      );
      continue;
    }
    if (batchTraces.every(isTraceGenerationSkipped)) {
      const batchProbePlans = batchTraces.map((trace, index) =>
        skippedTraceProbePlan(trace, batchScenarios[index])
      );
      console.log(
        `[trace] phase 2/2 skipping probe planning for batch ${batchIndex + 1}/${batches.length}; ` +
        `all ${batchTraces.length} trace(s) were invalid after regeneration`
      );
      if (instrumentationSession) {
        await instrumentationSession.instrumentBatch({
          batchIndex,
          plans: batchProbePlans,
          traces: batchTraces,
          scenarios: batchScenarios,
          probeMessages: [],
          acceptedProbeResponseText: null
        });
      }
      probePlans.push(...batchProbePlans);
      triggerSpecs.push(
        ...batchProbePlans.map((plan, index) =>
          toLegacyTriggerSpec(plan, batchTraces[index])
        )
      );
      continue;
    }
    console.log(
      `[trace] phase 2/2 generating probe plans for batch ${batchIndex + 1}/${batches.length} ` +
      `with ${targetBatch.length} trace(s)`
    );
    const probeUserPrompt = [
      "Using each generated trace, its exact structured trigger condition, and the source, classify every trace with exactly one version 6 probe disposition.",
      "A probe must prove only that the trace entered requirement.condition. Never assert requirement.expectedOutcome.",
      "Return exactly one status: single_probe, requirement_missing, or composite_required.",
      "Prefer single_probe when one closed template and one source location can prove the complete trigger, including through one side-effect-free conjunction.",
      "When the intended callback, branch, or expression text is repeated, keep the correct closed template and set anchor.exactSource to the smallest unique enclosing registration, assignment, call, or statement containing exactly one intended runtime span. For function_reached, the probe still fires inside that nested callback; never treat callback registration itself as activation.",
      "Do not return composite_required merely because a narrow inner callback is duplicated when unique enclosing source identifies the intended control.",
      "Return requirement_missing only when the candidate source conclusively omits the requirement; include absence evidence and finalDecision.requirementSatisfied=false.",
      "Return composite_required only when the requirement is implemented but no one source location and no one of the seven closed templates can prove the complete trigger. Include implementationEvidence and attemptedSingleProbeStrategies, but do not design or return composite components.",
      "Do not return visual fallback, component plans, ordered composition, correlation expressions, anchor.spanKind, capture, or a typed assertion. The harness derives single-probe fields from probeTemplate.",
      "Use the requirement and trace order. Generate probe plans only; do not execute, judge, or repair.",
      "",
      "STRUCTURED TRIGGER CONDITIONS:",
      JSON.stringify({
        requirements: targetBatch.map((target) => ({
          targetId: target.targetId,
          condition: target.condition || target.targetText
        }))
      }, null, 2),
      "",
      "GENERATED TRACE BATCH:",
      JSON.stringify({ traces: batchTraces }, null, 2),
      "",
      formattedSource
    ].join("\n");
    let probeMessages = [
      { role: "system", content: triggerSystemPrompt },
      { role: "user", content: probeUserPrompt }
    ];
    let batchProbePlans = null;
    let acceptedProbeResponseText = null;
    let lastProbeError = null;
    let lastProbeOutput = null;
    let lastProbeResponseText = null;
    for (let attemptIndex = 0; attemptIndex < PROBE_PLAN_MAX_ATTEMPTS; attemptIndex++) {
      if (attemptIndex > 0) {
        console.log(
          `[trace] repairing probe plans for batch ${batchIndex + 1}/${batches.length}, attempt ${attemptIndex + 1}/${PROBE_PLAN_MAX_ATTEMPTS}`
        );
      }
      const probeResponse = await createChatCompletion(
        profile,
        probeMessages,
        attemptIndex === 0
          ? `Probe Plan Agent batch ${batchIndex + 1}`
          : `Probe Plan Agent batch ${batchIndex + 1} repair ${attemptIndex}`
      );
      const probeCall = parseCall({
        stage: "probe-plan-batch",
        batchIndex,
        attemptIndex,
        input: {
          messages: probeMessages,
          targets: targetBatch,
          scenarios: batchScenarios,
          traces: batchTraces,
          sourceSnapshot: sourceSummary
        },
        response: probeResponse,
        label: `Probe Plan Agent batch ${batchIndex + 1} attempt ${attemptIndex + 1} response`
      });
      probeCall.output = injectSkippedTraceProbePlans(
        probeCall.output,
        batchScenarios,
        batchTraces
      );
      lastProbeOutput = probeCall.output;
      lastProbeResponseText = probeResponse.text;
      const normalized = probeCall.parseError
        ? { plans: null, error: probeCall.parseError }
        : normalizeProbePlanBatch(
            probeCall.output,
            batchScenarios,
            batchTraces
          );
      if (!normalized.error) {
        normalized.error = await validateProbePlanAnchors(
          normalized.plans,
          sourceRoot
        );
        if (normalized.error) normalized.plans = null;
      }
      probeCall.validationError = normalized.error;
      calls.push(probeCall);
      if (onCall) await onCall(probeCall);
      if (!normalized.error) {
        batchProbePlans = normalized.plans;
        acceptedProbeResponseText = probeResponse.text;
        if (attemptIndex > 0) {
          warnings.push(
            `Probe Plan Agent batch ${batchIndex + 1} accepted after ${attemptIndex + 1} attempts`
          );
        }
        break;
      }

      lastProbeError = normalized.error;
      console.warn(
        `[trace] Probe Plan Agent batch ${batchIndex + 1} attempt ${attemptIndex + 1} rejected: ${lastProbeError}`
      );
      if (attemptIndex + 1 < PROBE_PLAN_MAX_ATTEMPTS) {
        probeMessages = [
          ...probeMessages,
          { role: "assistant", content: probeResponse.text },
          {
            role: "user",
            content: probeRepairPrompt({
              error: lastProbeError,
              expectedCount: batchTraces.length
            })
          }
        ];
      }
    }
    if (!batchProbePlans) {
      const recovered = await recoverProbePlanBatchAfterRetries({
        value: lastProbeOutput,
        scenarios: batchScenarios,
        traces: batchTraces,
        sourceRoot,
        attempts: PROBE_PLAN_MAX_ATTEMPTS
      });
      if (recovered.error) {
        throw new Error(
          `Probe Plan Agent batch ${batchIndex + 1} failed after ${PROBE_PLAN_MAX_ATTEMPTS} attempts: ` +
          `${lastProbeError}; compatibility fallback rejected the batch: ${recovered.error}`
        );
      }
      batchProbePlans = recovered.plans;
      acceptedProbeResponseText = lastProbeResponseText;
      const fallbackTargets = recovered.fallbacks
        .map((fallback) => fallback.targetId)
        .join(", ");
      const warning =
        `Probe Plan Agent batch ${batchIndex + 1} exhausted ${PROBE_PLAN_MAX_ATTEMPTS} attempts; ` +
        `preserved valid plans and downgraded invalid single_probe plan(s) to composite_required: ` +
        fallbackTargets;
      warnings.push(warning);
      console.warn(`[trace] ${warning}`);
    }
    if (instrumentationSession) {
      console.log(
        `[trace] instrumenting probe source for batch ${batchIndex + 1}/${batches.length}`
      );
      await instrumentationSession.instrumentBatch({
        batchIndex,
        plans: batchProbePlans,
        traces: batchTraces,
        scenarios: batchScenarios,
        probeMessages,
        acceptedProbeResponseText
      });
    }
    probePlans.push(...batchProbePlans);
    triggerSpecs.push(
      ...batchProbePlans.map((plan, index) =>
        toLegacyTriggerSpec(plan, batchTraces[index])
      )
    );
  }

  if (
    traces.length !== targets.length ||
    probePlans.length !== targets.length ||
    triggerSpecs.length !== targets.length
  ) {
    throw new Error(
      `two-phase trace pipeline completeness invariant failed: expected ${targets.length} aligned item(s), ` +
      `received traces=${traces.length}, probePlans=${probePlans.length}, ` +
      `triggerSpecs=${triggerSpecs.length}`
    );
  }

  const instrumentation = instrumentationSession
    ? instrumentationSession.report()
    : null;
  if (instrumentation) {
    synchronizeProbePlansWithInstrumentation({
      plans: probePlans,
      entries: instrumentation.entries,
      scenarios,
      traces
    });
    triggerSpecs.splice(
      0,
      triggerSpecs.length,
      ...probePlans.map((plan, index) => toLegacyTriggerSpec(plan, traces[index]))
    );
  }
  const traceSuite = {
    version: 2,
    name: targetPlan?.name || "generated trace suite",
    determinism: determinism.runtime,
    scenarioVersion: 1,
    scenarios,
    probePlanVersion: PROBE_PLAN_VERSION,
    probePlans,
    triggerSpecVersion: 2,
    traces,
    triggerSpecs
  };
  if (instrumentation && instrumentation.entries.length !== traces.length) {
    throw new Error(
      `probe instrumentation completeness invariant failed: expected ${traces.length} ` +
      `entry(s), received ${instrumentation.entries.length}`
    );
  }
  return {
    traceSuite,
    determinism,
    rawTargetPlan,
    targetPruning,
    targetPlan,
    targetPlanning,
    targets,
    scenarios,
    probePlans,
    instrumentation,
    calls,
    warnings,
    sourceSummary,
    sourceBehaviorInventory,
    rawText: calls.map((call) => call.rawText).join("\n"),
    rawResponse: calls.map((call) => call.rawResponse)
  };
}

export async function replanTraceProbes({
  profile,
  sourceRoot,
  suite,
  instrumentationOutputRoot,
  instrumentationForce = false,
  instrumentationValidateBuild,
  autoBuild = true,
  path = "/index.html",
  traceNumbers,
  onCall,
  createCompletion = createChatCompletion,
  createInstrumentationSession = createLlmProbeInstrumentationSession
}) {
  if (!suite || typeof suite !== "object") {
    throw new Error("probe replanning requires an existing Trace Suite");
  }
  const allScenarios = Array.isArray(suite.scenarios) ? suite.scenarios : [];
  const allTraces = Array.isArray(suite.traces) ? suite.traces : [];
  if (allScenarios.length === 0 || allScenarios.length !== allTraces.length) {
    throw new Error(
      `probe replanning requires aligned non-empty scenarios and traces; received scenarios=${allScenarios.length}, traces=${allTraces.length}`
    );
  }
  const selectedIndices = Array.isArray(traceNumbers) && traceNumbers.length > 0
    ? [...new Set(traceNumbers)].map((number) => {
        if (!Number.isInteger(number) || number < 1 || number > allTraces.length) {
          throw new Error(
            `probe replanning trace number ${JSON.stringify(number)} is outside 1..${allTraces.length}`
          );
        }
        return number - 1;
      })
    : allTraces.map((_, index) => index);
  const scenarios = selectedIndices.map((index) => allScenarios[index]);
  const traces = selectedIndices.map((index) => allTraces[index]);
  if (!instrumentationOutputRoot) {
    throw new Error("probe replanning requires instrumentationOutputRoot");
  }

  const [triggerSystemPrompt, instrumentationSystemPrompt, sourceSnapshot] =
    await Promise.all([
      readFile(TRIGGER_SKILL_PATH, "utf8"),
      readFile(INSTRUMENTATION_SKILL_PATH, "utf8"),
      collectSourceSnapshot(sourceRoot, {
        maxBytes: profile.maxSourceBytes,
        maxFileBytes: profile.maxSourceFileBytes
      })
    ]);
  const formattedSource = formatSourceSnapshot(sourceSnapshot);
  const sourceSummary = {
    rootName: sourceSnapshot.rootName,
    includedFileCount: sourceSnapshot.includedFileCount,
    includedBytes: sourceSnapshot.includedBytes,
    omittedFileCount: sourceSnapshot.omittedFileCount
  };
  const calls = [];
  const warnings = [];
  const instrumentationSession = await createInstrumentationSession({
    profile,
    sourceRoot,
    outputRoot: instrumentationOutputRoot,
    force: instrumentationForce,
    autoBuild,
    path,
    systemPrompt: instrumentationSystemPrompt,
    validateBuild: instrumentationValidateBuild,
    onCall: async (call) => {
      calls.push(call);
      if (onCall) await onCall(call);
    }
  });

  const plans = [];
  const batches = chunk(
    traces.map((trace, index) => ({ scenario: scenarios[index], trace }))
  );
  for (const [batchIndex, batch] of batches.entries()) {
    const batchScenarios = batch.map((item) => item.scenario);
    const batchTraces = batch.map((item) => item.trace);
    console.log(
      `[replan-probes] planning batch ${batchIndex + 1}/${batches.length} with ${batch.length} trace(s)`
    );
    const userPrompt = [
      "Replan trigger probes for this existing scenario and replay-trace batch against the supplied candidate source.",
      "Classify every item with exactly one version 6 disposition: single_probe, requirement_missing, or composite_required.",
      "A probe proves only that the replay entered scenario.triggerState. It must never validate scenario.expectedOutcome.",
      "Prefer single_probe when one closed template can prove the complete trigger, including one side-effect-free boolean conjunction at one source scope.",
      "When the intended callback, branch, or expression text is repeated, keep the correct closed template and use the smallest unique enclosing registration, assignment, call, or statement as anchor.exactSource. A function_reached probe must fire inside the intended nested callback, not when the callback is registered.",
      "Do not return composite_required merely because a narrow inner callback is duplicated when unique enclosing source identifies the intended control.",
      "Return requirement_missing only when the candidate source conclusively omits the requirement.",
      "Return composite_required only when the requirement exists but the complete trigger cannot be proved by one source location and one of the seven closed templates. Report the limitation only; do not return component anchors or any composite plan.",
      "Do not return visual fallback. Do not generate or modify scenarios or replay traces.",
      "Do not return anchor.spanKind, capture, or a typed assertion; the harness derives them from each closed probeTemplate.",
      "Preserve targetId, traceName, purpose, and order exactly.",
      "",
      "SCENARIO BATCH:",
      JSON.stringify({ scenarios: batchScenarios }, null, 2),
      "",
      "EXISTING TRACE BATCH:",
      JSON.stringify({ traces: batchTraces }, null, 2),
      "",
      formattedSource
    ].join("\n");
    let messages = [
      { role: "system", content: triggerSystemPrompt },
      { role: "user", content: userPrompt }
    ];
    let acceptedPlans = null;
    let acceptedResponseText = null;
    let lastError = null;
    let lastOutput = null;
    let lastResponseText = null;
    for (let attemptIndex = 0; attemptIndex < PROBE_PLAN_MAX_ATTEMPTS; attemptIndex++) {
      const response = await createCompletion(
        profile,
        messages,
        attemptIndex === 0
          ? `Probe Replan Agent batch ${batchIndex + 1}`
          : `Probe Replan Agent batch ${batchIndex + 1} repair ${attemptIndex}`
      );
      const call = parseCall({
        stage: "probe-replan-batch",
        batchIndex,
        attemptIndex,
        input: {
          messages,
          scenarios: batchScenarios,
          traces: batchTraces,
          sourceSnapshot: sourceSummary
        },
        response,
        label: `Probe Replan Agent batch ${batchIndex + 1} attempt ${attemptIndex + 1} response`
      });
      lastOutput = call.output;
      lastResponseText = response.text;
      const normalized = call.parseError
        ? { plans: null, error: call.parseError }
        : normalizeProbePlanBatch(call.output, batchScenarios, batchTraces);
      if (!normalized.error) {
        normalized.error = await validateProbePlanAnchors(
          normalized.plans,
          sourceRoot
        );
        if (normalized.error) normalized.plans = null;
      }
      call.validationError = normalized.error;
      calls.push(call);
      if (onCall) await onCall(call);
      if (!normalized.error) {
        acceptedPlans = normalized.plans;
        acceptedResponseText = response.text;
        if (attemptIndex > 0) {
          warnings.push(
            `Probe Replan Agent batch ${batchIndex + 1} accepted after ${attemptIndex + 1} attempts`
          );
        }
        break;
      }
      lastError = normalized.error;
      console.warn(
        `[replan-probes] batch ${batchIndex + 1} attempt ${attemptIndex + 1} rejected: ${lastError}`
      );
      if (attemptIndex + 1 < PROBE_PLAN_MAX_ATTEMPTS) {
        messages = [
          ...messages,
          { role: "assistant", content: response.text },
          {
            role: "user",
            content: probeRepairPrompt({
              error: lastError,
              expectedCount: batchTraces.length
            })
          }
        ];
      }
    }
    if (!acceptedPlans) {
      const recovered = await recoverProbePlanBatchAfterRetries({
        value: lastOutput,
        scenarios: batchScenarios,
        traces: batchTraces,
        sourceRoot,
        attempts: PROBE_PLAN_MAX_ATTEMPTS
      });
      if (recovered.error) {
        throw new Error(
          `Probe Replan Agent batch ${batchIndex + 1} failed after ${PROBE_PLAN_MAX_ATTEMPTS} attempts: ` +
          `${lastError}; compatibility fallback rejected the batch: ${recovered.error}`
        );
      }
      acceptedPlans = recovered.plans;
      acceptedResponseText = lastResponseText;
      const fallbackTargets = recovered.fallbacks
        .map((fallback) => fallback.targetId)
        .join(", ");
      const warning =
        `Probe Replan Agent batch ${batchIndex + 1} exhausted ${PROBE_PLAN_MAX_ATTEMPTS} attempts; ` +
        `preserved valid plans and downgraded invalid single_probe plan(s) to composite_required: ` +
        fallbackTargets;
      warnings.push(warning);
      console.warn(`[replan-probes] ${warning}`);
    }
    console.log(
      `[replan-probes] instrumenting batch ${batchIndex + 1}/${batches.length}`
    );
    await instrumentationSession.instrumentBatch({
      batchIndex,
      plans: acceptedPlans,
      traces: batchTraces,
      scenarios: batchScenarios,
      probeMessages: messages,
      acceptedProbeResponseText: acceptedResponseText
    });
    plans.push(...acceptedPlans);
  }

  const instrumentation = instrumentationSession.report();
  synchronizeProbePlansWithInstrumentation({
    plans,
    entries: instrumentation.entries,
    scenarios,
    traces
  });
  const triggerSpecs = plans.map((plan, index) =>
    toLegacyTriggerSpec(plan, traces[index])
  );
  const traceSuite = {
    ...structuredClone(suite),
    scenarios,
    traces,
    probePlanVersion: PROBE_PLAN_VERSION,
    probePlans: plans,
    triggerSpecVersion: 2,
    triggerSpecs
  };
  if (instrumentation.entries.length !== traces.length) {
    throw new Error(
      `probe replanning instrumentation invariant failed: expected ${traces.length} entries, received ${instrumentation.entries.length}`
    );
  }
  return { traceSuite, instrumentation, calls, warnings, sourceSummary };
}

async function generateTargetPlanningContext({
  profile,
  sourceRoot,
  runtimeRoot,
  url,
  path,
  port,
  autoBuild,
  determinismArtifactDir,
  requirements = "",
  targetPlan: suppliedTargetPlan,
  onCall,
  establishDeterminism = establishDeterministicRuntime,
  scanSource = scanSourceBehaviorInventory,
  planTargets = generateComprehensiveTargetPlan,
  runDeterminism = true,
  logLabel = "targets"
}) {
  const normalizedTargetPlan = suppliedTargetPlan
    ? normalizeTargetPlan(suppliedTargetPlan)
    : null;
  const sourceSnapshot = await collectSourceSnapshot(sourceRoot, {
    maxBytes: profile.maxSourceBytes,
    maxFileBytes: profile.maxSourceFileBytes
  });
  const formattedSource = formatSourceSnapshot(sourceSnapshot);
  const sourceSummary = {
    rootName: sourceSnapshot.rootName,
    includedFileCount: sourceSnapshot.includedFileCount,
    includedBytes: sourceSnapshot.includedBytes,
    omittedFileCount: sourceSnapshot.omittedFileCount
  };
  const calls = [];
  const warnings = [];
  let determinism = null;
  let determinismSummary = null;
  if (runDeterminism) {
    const nextStage = normalizedTargetPlan ? "trace generation" : "target generation";
    console.log(`[${logLabel}] checking deterministic runtime before ${nextStage}`);
    determinism = await establishDeterminism({
      profile,
      sourceRoot,
      formattedSource,
      sourceSummary,
      runtimeRoot,
      url,
      path,
      port,
      autoBuild,
      artifactDir: determinismArtifactDir,
      onCall
    });
    determinismSummary = summarizeDeterminism(determinism.report);
    console.log(`[${logLabel}] deterministic runtime: ${determinism.report.status}`);
    if (determinism.report.status === "skipped-after-adapter") {
      warnings.push(
        `determinism stage skipped after one unsuccessful adapter attempt: ${determinism.report.error}`
      );
    }
  } else {
    console.log(`[${logLabel}] source-only discovery; skipping runtime determinism check`);
  }

  if (normalizedTargetPlan) {
    const targetPlan = normalizedTargetPlan;
    const targets = targetPlan.targets;
    console.log(
      `[${logLabel}] using ${targets.length} supplied target(s); skipping source scan and target planning`
    );
    return {
      determinism,
      determinismSummary,
      formattedSource,
      rawTargetPlan: targetPlan,
      targetPruning: {
        version: 1,
        mode: "provided-target-plan",
        status: "skipped",
        reason: "the supplied target plan is already the authoritative curated input"
      },
      targetPlan,
      targetPlanning: {
        version: 1,
        mode: "provided-target-plan",
        skippedStages: ["source-behavior-scan", "target-planning", "target-pruning"],
        finalTargetCount: targets.length
      },
      targets,
      calls,
      warnings,
      sourceSummary,
      sourceBehaviorInventory: null
    };
  }

  console.log(`[${logLabel}] scanning source behavior evidence across nine categories`);
  const sourceBehaviorInventory = scanSource(sourceSnapshot);
  console.log(
    `[${logLabel}] scanner found ${sourceBehaviorInventory.summary.candidateCount} evidence candidate(s)`
  );
  const targetPlanning = await planTargets({
    profile,
    requirements,
    sourceSummary,
    formattedSource,
    determinismSummary,
    inventory: sourceBehaviorInventory,
    onCall
  });
  calls.push(...targetPlanning.calls);
  warnings.push(...targetPlanning.warnings);
  const targetPlan = targetPlanning.targetPlan;
  const rawTargetPlan = targetPlanning.rawTargetPlan || targetPlan;
  const targetPruning = targetPlanning.targetPruning || {
    version: 1,
    mode: "planner-not-reported",
    status: "not-reported"
  };
  const targets = targetPlanning.targets;
  console.log(`[${logLabel}] target planner returned ${targets.length} target(s)`);

  return {
    determinism,
    determinismSummary,
    formattedSource,
    rawTargetPlan,
    targetPruning,
    targetPlan,
    targetPlanning: targetPlanning.report,
    targets,
    calls,
    warnings,
    sourceSummary,
    sourceBehaviorInventory
  };
}

function normalizeTargetPlan(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("supplied target plan must be a JSON object");
  }
  if (typeof value.name !== "string" || value.name.trim().length === 0) {
    throw new Error("supplied target plan must include a non-empty name");
  }
  if (!Array.isArray(value.targets) || value.targets.length === 0) {
    throw new Error("supplied target plan must include at least one target");
  }
  const normalizedTargets = normalizeTargetDefinitions(value.targets, {
    allowLegacy: true,
    assignIds: true,
    label: "supplied target plan.targets"
  });
  const targets = normalizedTargets.map((target) => target.value);
  return {
    ...value,
    ...(normalizedTargets.every((target) => target.kind === "structured")
      ? { version: 2 }
      : {}),
    name: value.name.trim(),
    targets
  };
}

function summarizeDeterminism(report) {
  const probe = report.repairedProbe || report.initialProbe;
  return {
    status: report.status,
    seedPolicy: "Each replay trace supplies a stable randomSeed; the harness seeds browser entropy from it.",
    fixedEpochMs: report.runtime.fixedEpochMs,
    virtualTime: true,
    injectedApis: report.runtime.injectedApis,
    probeDeterministic: probe?.deterministic === true,
    customAdapterInstalled: report.status === "passed-with-adapter"
  };
}

function parseCall({ stage, batchIndex, attemptIndex = 0, input, response, label }) {
  let output = null;
  let parseError = null;
  try {
    output = extractJsonObject(response.text, label);
  } catch (error) {
    parseError = error.message;
  }
  return {
    stage,
    batchIndex,
    attemptIndex,
    input,
    output,
    parseError,
    rawText: response.text,
    rawResponse: response.payload
  };
}

function traceList(value) {
  if (Array.isArray(value)) return value;
  return Array.isArray(value?.traces) ? value.traces : [];
}

function probePlanList(value) {
  if (Array.isArray(value)) return value;
  return Array.isArray(value?.probePlans) ? value.probePlans : [];
}

export async function loadSavedTraceBatch({ prefix, batchIndex, targetBatch }) {
  const batch = String(batchIndex + 1).padStart(2, "0");
  const traceOutput = await readJsonIfPresent(
    `${prefix}.trace-batch-${batch}.output.json`
  );
  if (traceOutput == null) return null;
  const normalizedTraceBatch = normalizeTraceBatch(traceList(traceOutput), targetBatch);
  if (normalizedTraceBatch.error) {
    console.warn(
      `[trace] saved Trace Agent batch ${batchIndex + 1} is incompatible and will be ` +
      `regenerated: ${normalizedTraceBatch.error}`
    );
    return null;
  }
  return { traces: normalizedTraceBatch.traces };
}

export async function loadSavedProbeBatch({
  prefix,
  batchIndex,
  targetBatch,
  traces,
  scenarios
}) {
  const batch = String(batchIndex + 1).padStart(2, "0");
  const traceError = traceBatchAlignmentError(traces, targetBatch);
  if (traceError) {
    throw new Error(
      `saved probe batch ${batchIndex + 1} has incompatible traces: ${traceError}`
    );
  }
  const directory = dirname(prefix);
  const prefixName = basename(prefix);
  const escapedPrefix = escapeRegExp(prefixName);
  const planPattern = new RegExp(
    `^${escapedPrefix}\\.probe-plan-batch-${batch}(?:-repair-(\\d+))?\\.output\\.json$`
  );
  const candidates = (await readdir(directory))
    .map((name) => {
      const match = name.match(planPattern);
      return match
        ? { name, attemptIndex: match[1] ? Number(match[1]) : 0 }
        : null;
    })
    .filter(Boolean)
    .sort((left, right) => right.attemptIndex - left.attemptIndex);

  for (const candidate of candidates) {
    const outputPath = join(directory, candidate.name);
    const output = await readJsonIfPresent(outputPath);
    const normalized = normalizeProbePlanBatch(output, scenarios, traces);
    if (normalized.error) continue;
    const artifactStem = outputPath.slice(0, -".output.json".length);
    const input = await readJsonIfPresent(`${artifactStem}.input.json`);
    const acceptedProbeResponseText = await readTextIfPresent(`${artifactStem}.raw.txt`);
    if (!Array.isArray(input?.messages) || acceptedProbeResponseText == null) {
      throw new Error(
        `saved Probe Plan Agent batch ${batchIndex + 1} is missing its input or raw-response artifact`
      );
    }
    return {
      scenarios,
      traces,
      probePlans: normalized.plans,
      probeMessages: input.messages,
      acceptedProbeResponseText,
      probeAttemptIndex: candidate.attemptIndex
    };
  }
  return null;
}

async function readJsonIfPresent(path) {
  const text = await readTextIfPresent(path);
  return text == null ? null : JSON.parse(text);
}

async function readTextIfPresent(path) {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeTraceBatch(traces, targets) {
  const detailed = normalizeTraceBatchDetailed(traces, targets);
  return detailed.error
    ? { traces: null, error: detailed.error }
    : { traces: detailed.traces, error: null };
}

export function normalizeTraceBatchDetailed(traces, targets) {
  const alignmentError = traceBatchAlignmentError(traces, targets);
  if (alignmentError) return failedTraceBatch(targets, alignmentError);
  const normalized = [];
  const failures = [];
  for (const [index, trace] of traces.entries()) {
    try {
      normalized.push(normalizeTraceObservation(trace, {
        required: true,
        appendWait: true
      }));
    } catch (error) {
      normalized.push(null);
      failures.push({
        index,
        targetId: targets[index]?.targetId || null,
        error: error.message
      });
    }
  }
  return {
    traces: normalized,
    failures,
    error: failures.length > 0
      ? failures.map((failure) =>
          `${failure.targetId || `trace ${failure.index + 1}`}: ${failure.error}`
        ).join("; ")
      : null
  };
}

function failedTraceBatch(targets, error) {
  return {
    traces: targets.map(() => null),
    failures: targets.map((target, index) => ({
      index,
      targetId: target?.targetId || null,
      error
    })),
    error
  };
}

function traceBatchRepairPrompt({ error, expectedCount }) {
  return [
    "Your previous Trace batch was rejected by the deterministic validator.",
    `VALIDATION ERROR: ${error}`,
    `Return the complete corrected object with exactly ${expectedCount} traces in the original requirement order.`,
    "Preserve every requirement targetId, trace coverage array, trigger-entry goal, purpose, action semantics, and deterministic seed.",
    `For every trace, both the complete event timeline and marker time plus timing.postTriggerObservationMs must be at or below ${MAX_TRACE_DURATION_MS}ms.`,
    "Shorten the source-grounded action plan itself where necessary; do not merely truncate a required outcome or change the requirement.",
    "Return traces only."
  ].join("\n");
}

function traceBatchWithSkippedFailures(result, targets, batchError) {
  const failures = new Map(
    (result.failures || []).map((failure) => [failure.index, failure.error])
  );
  return targets.map((target, index) => {
    const trace = result.traces?.[index];
    if (trace) return trace;
    return skippedTrace(target, failures.get(index) || batchError);
  });
}

function skippedTrace(target, error) {
  const reason =
    `Trace generation remained invalid after ${TRACE_BATCH_MAX_ATTEMPTS} attempts: ` +
    String(error || "unknown validation error");
  return normalizeTraceObservation({
    version: 1,
    name: `trace-generation-skipped-${target.targetId}`,
    purpose: target.condition || target.targetText,
    coverage: [target.targetId],
    timing: {
      fps: 60,
      maxDurationMs: 1,
      postTriggerObservationMs: 1
    },
    events: [
      { t: 0, type: "marker", label: TRIGGER_OBSERVATION_MARKER_LABEL },
      { t: 1, type: "wait" }
    ],
    traceGeneration: {
      status: "skipped",
      classification: "replay_trace_issue",
      attempts: TRACE_BATCH_MAX_ATTEMPTS,
      reason
    }
  }, {
    required: true,
    appendWait: true
  });
}

function isTraceGenerationSkipped(trace) {
  return trace?.traceGeneration?.status === "skipped";
}

function skippedTraceProbePlan(trace, scenario) {
  const reason = trace?.traceGeneration?.reason ||
    "Trace generation failed deterministic validation after one regeneration";
  return {
    targetId: scenario?.targetId || trace?.coverage?.[0] || null,
    traceName: trace?.name || null,
    purpose: trace?.purpose || null,
    status: "skip",
    probeTemplate: null,
    triggerBoundary: null,
    anchor: null,
    assertionParameters: null,
    sourceEvidence: [],
    implementationEvidence: [],
    reason,
    skipReason: reason,
    failureClassification: "replay_trace_issue",
    finalDecision: { requirementSatisfied: false },
    capture: null,
    assertion: null
  };
}

function injectSkippedTraceProbePlans(value, scenarios, traces) {
  if (!traces.some(isTraceGenerationSkipped)) return value;
  const plans = probePlanList(value);
  if (plans.length !== traces.length) return value;
  return {
    ...(value && typeof value === "object" && !Array.isArray(value) ? value : {}),
    version: PROBE_PLAN_VERSION,
    probePlans: plans.map((plan, index) =>
      isTraceGenerationSkipped(traces[index])
        ? skippedTraceProbePlan(traces[index], scenarios[index])
        : plan
    )
  };
}

function traceBatchAlignmentError(traces, targets) {
  if (traces.length !== targets.length) {
    return `returned ${traces.length} trace(s), expected ${targets.length}`;
  }
  for (const [index, trace] of traces.entries()) {
    if (!Array.isArray(trace?.coverage) ||
        trace.coverage.length !== 1 ||
        trace.coverage[0] !== targets[index].targetId) {
      return `trace ${index + 1} coverage must equal [${JSON.stringify(targets[index].targetId)}]`;
    }
  }
  return null;
}

function targetTriggerContext(target, trace) {
  const condition = target.condition || target.targetText;
  const expectedOutcome = target.expectedOutcome || target.targetText;
  const observationDuration = Number(trace?.timing?.postTriggerObservationMs);
  return {
    targetId: target.targetId,
    originalTarget: target.targetText,
    targetCondition: condition,
    activation: condition,
    triggerState: {
      description: condition,
      whyThisIsTheTrigger: "This is the exact condition supplied by the structured requirement."
    },
    expectedOutcome: {
      description: expectedOutcome,
      judge: "vlm"
    },
    observationPlan: {
      recommendedDurationMs: observationDuration,
      basis: "Chosen by the Trace Agent from the candidate source and expected outcome."
    },
    traceGoal: condition,
    mustNotValidateInTrace: expectedOutcome ? [expectedOutcome] : [],
    sourceEvidence: [],
    derivedFrom: "structured_requirement"
  };
}

function probeRepairPrompt({ error, expectedCount }) {
  return [
    "Your previous version 6 probe-plan batch was rejected by the deterministic validator.",
    `VALIDATION ERROR: ${error}`,
    `Return the complete corrected version 6 object with exactly ${expectedCount} probePlans in the original order.`,
    "Preserve every targetId, traceName, and purpose exactly, including plans that were already valid.",
    "Use exactly one status per item: single_probe, requirement_missing, or composite_required.",
    "single_probe uses exactly one of the seven closed templates at one source location.",
    "If validation reports a repeated narrow callback, branch, or expression, preserve the intended template and expand anchor.exactSource to the smallest unique enclosing registration, assignment, call, or statement containing that intended runtime span. The later instrumentation must still fire inside the nested callback or branch, not after registration.",
    "Do not downgrade to composite_required while such a unique enclosing anchor exists.",
    "requirement_missing requires conclusive absence evidence and finalDecision.requirementSatisfied=false. composite_required requires implementationEvidence and attemptedSingleProbeStrategies.",
    "Do not return visual fallback, component plans, ordered composition, correlation expressions, anchor.spanKind, capture, or a typed assertion.",
    "Return JSON only."
  ].join("\n");
}

export function normalizeProbePlanBatch(value, scenarios, traces) {
  if (value?.version !== PROBE_PLAN_VERSION) {
    return {
      plans: null,
      error: `returned version ${JSON.stringify(value?.version)}, expected ${PROBE_PLAN_VERSION}`
    };
  }
  const plans = probePlanList(value);
  if (plans.length !== traces.length) {
    return {
      plans: null,
      error: `returned ${plans.length} probe plan(s), expected ${traces.length}`
    };
  }
  const normalizedPlans = [];
  for (const [index, plan] of plans.entries()) {
    if (plan?.targetId !== scenarios[index].targetId) {
      return {
        plans: null,
        error: `probe plan ${index + 1} targetId does not match ${scenarios[index].targetId}`
      };
    }
    if (plan?.traceName !== traces[index].name) {
      return {
        plans: null,
        error: `probe plan ${index + 1} traceName does not match ${traces[index].name}`
      };
    }
    if (plan?.purpose !== traces[index].purpose) {
      return {
        plans: null,
        error: `probe plan ${index + 1} purpose does not match its trace`
      };
    }
    if (isTraceGenerationSkipped(traces[index])) {
      normalizedPlans.push(skippedTraceProbePlan(traces[index], scenarios[index]));
      continue;
    }
    const normalized = normalizeProbePlan(plan);
    if (normalized.error) {
      return {
        plans: null,
        error: `probe plan ${index + 1} ${normalized.error}`
      };
    }
    normalizedPlans.push(normalized.plan);
  }
  return { plans: normalizedPlans, error: null };
}

export async function recoverProbePlanBatchAfterRetries({
  value,
  scenarios,
  traces,
  sourceRoot,
  attempts = PROBE_PLAN_MAX_ATTEMPTS
}) {
  if (value?.version !== PROBE_PLAN_VERSION) {
    return {
      plans: null,
      fallbacks: [],
      error: `returned version ${JSON.stringify(value?.version)}, expected ${PROBE_PLAN_VERSION}`
    };
  }
  const rawPlans = probePlanList(value);
  if (rawPlans.length !== traces.length) {
    return {
      plans: null,
      fallbacks: [],
      error: `returned ${rawPlans.length} probe plan(s), expected ${traces.length}`
    };
  }

  const plans = [];
  const fallbacks = [];
  for (const [index, rawPlan] of rawPlans.entries()) {
    const identityError = probePlanIdentityError(
      rawPlan,
      scenarios[index],
      traces[index],
      index
    );
    if (identityError) {
      return { plans: null, fallbacks: [], error: identityError };
    }
    if (isTraceGenerationSkipped(traces[index])) {
      plans.push(skippedTraceProbePlan(traces[index], scenarios[index]));
      continue;
    }

    const normalized = normalizeProbePlan(rawPlan);
    let validationError = normalized.error;
    if (!validationError && isSourceProbeStatus(normalized.plan.status)) {
      validationError = await validateProbePlanAnchors(
        [normalized.plan],
        sourceRoot
      );
    }
    if (!validationError) {
      plans.push(normalized.plan);
      continue;
    }
    if (rawPlan?.status !== "single_probe") {
      return {
        plans: null,
        fallbacks: [],
        error: `probe plan ${index + 1} ${validationError}`
      };
    }

    const fallback = singleProbeCompatibilityFallback({
      plan: rawPlan,
      scenario: scenarios[index],
      trace: traces[index],
      attempts,
      validationError,
      stage: "probe_plan_validation"
    });
    plans.push(fallback);
    fallbacks.push({
      index,
      targetId: fallback.targetId,
      from: "single_probe",
      to: "composite_required",
      reason: validationError
    });
  }
  return { plans, fallbacks, error: null };
}

export async function validateProbePlanAnchors(plans, sourceRoot) {
  const root = resolve(sourceRoot);
  const sourceCache = new Map();
  for (const [planIndex, plan] of plans.entries()) {
    const candidates = isSourceProbeStatus(plan.status)
      ? [{ label: "single probe", anchor: plan.anchor }]
      : [];
    for (const candidate of candidates) {
      const sourceFile = candidate.anchor?.sourceFile;
      const exactSource = candidate.anchor?.exactSource;
      const sourcePath = resolve(root, String(sourceFile || ""));
      const relativePath = relative(root, sourcePath);
      if (!sourceFile || isAbsolute(sourceFile) || relativePath === ".." ||
          relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
        return `probe plan ${planIndex + 1} ${candidate.label} has unsafe sourceFile ${JSON.stringify(sourceFile)}`;
      }
      let source = sourceCache.get(sourcePath);
      if (source == null) {
        try {
          source = await readFile(sourcePath, "utf8");
        } catch (error) {
          return `probe plan ${planIndex + 1} ${candidate.label} sourceFile ${JSON.stringify(sourceFile)} cannot be read: ${error.message}`;
        }
        sourceCache.set(sourcePath, source);
      }
      const occurrences = countExactOccurrences(source, exactSource);
      if (occurrences !== 1) {
        return `probe plan ${planIndex + 1} ${candidate.label} anchor.exactSource occurs ${occurrences} time(s) in ${sourceFile}; expected exactly 1 verbatim occurrence. If this is a repeated nested callback, branch, or expression, keep the intended probeTemplate and expand anchor.exactSource to the smallest unique enclosing registration, assignment, call, or statement; do not downgrade an implemented trigger to composite_required`;
      }
    }
  }
  return null;
}

function probePlanIdentityError(plan, scenario, trace, index) {
  if (plan?.targetId !== scenario.targetId) {
    return `probe plan ${index + 1} targetId does not match ${scenario.targetId}`;
  }
  if (plan?.traceName !== trace.name) {
    return `probe plan ${index + 1} traceName does not match ${trace.name}`;
  }
  if (plan?.purpose !== trace.purpose) {
    return `probe plan ${index + 1} purpose does not match its trace`;
  }
  return null;
}

function singleProbeCompatibilityFallback({
  plan,
  scenario,
  trace,
  attempts,
  validationError,
  stage
}) {
  const anchorEvidence = {
    sourceFile: nonEmptyString(plan?.anchor?.sourceFile)
      ? plan.anchor.sourceFile
      : "probe-plan-output",
    symbol: nonEmptyString(plan?.anchor?.symbol)
      ? plan.anchor.symbol
      : trace.name,
    evidence: nonEmptyString(plan?.anchor?.exactSource)
      ? plan.anchor.exactSource
      : "The Probe Plan Agent classified the implemented trigger as single_probe before deterministic validation failed."
  };
  const implementationEvidence = validEvidenceList(plan?.implementationEvidence)
    ? structuredClone(plan.implementationEvidence)
    : validEvidenceList(plan?.sourceEvidence)
      ? structuredClone(plan.sourceEvidence)
      : [anchorEvidence];
  const template = nonEmptyString(plan?.probeTemplate)
    ? plan.probeTemplate
    : "an unspecified single-probe template";
  const sourceLocation = nonEmptyString(plan?.anchor?.sourceFile)
    ? `${plan.anchor.sourceFile}#${plan.anchor.symbol || trace.name}`
    : trace.name;
  const reason =
    `single_probe could not be validated after ${attempts} attempts; ` +
    `preserving the implemented requirement as composite_required for dynamic verification`;
  return normalizeNonSourcePlan({
    targetId: scenario.targetId,
    traceName: trace.name,
    purpose: trace.purpose,
    status: "composite_required",
    probeTemplate: null,
    triggerBoundary: null,
    anchor: null,
    assertionParameters: null,
    sourceEvidence: Array.isArray(plan?.sourceEvidence)
      ? structuredClone(plan.sourceEvidence)
      : [],
    implementationEvidence,
    attemptedSingleProbeStrategies: [
      `Probe Plan Agent selected ${template} at ${sourceLocation}`,
      `Deterministic single-probe validation remained invalid after ${attempts} attempts: ${validationError}`
    ],
    reason,
    probePlanFallback: {
      from: "single_probe",
      to: "composite_required",
      stage,
      attempts,
      reason: validationError
    }
  });
}

function synchronizeProbePlansWithInstrumentation({
  plans,
  entries,
  scenarios,
  traces
}) {
  if (!Array.isArray(entries) || entries.length !== plans.length) return;
  for (const [index, entry] of entries.entries()) {
    const plan = plans[index];
    if (plan?.status !== "single_probe" || entry?.status !== "composite_required") {
      continue;
    }
    const instrumentationFallback = entry.instrumentationFallback || {};
    plans[index] = singleProbeCompatibilityFallback({
      plan,
      scenario: scenarios[index],
      trace: traces[index],
      attempts: Number(instrumentationFallback.attempts || PROBE_PLAN_MAX_ATTEMPTS),
      validationError:
        instrumentationFallback.reason ||
        entry.reason ||
        "probe instrumentation did not produce a valid edit",
      stage: "probe_instrumentation"
    });
  }
}

function countExactOccurrences(source, value) {
  if (typeof value !== "string" || value.length === 0) return 0;
  let count = 0;
  let offset = 0;
  while (offset <= source.length - value.length) {
    const index = source.indexOf(value, offset);
    if (index < 0) break;
    count++;
    offset = index + value.length;
  }
  return count;
}

function normalizeProbePlan(plan) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    return { plan: null, error: "must be a JSON object" };
  }
  if (plan.status === "composite_required") {
    return normalizeCompositeRequiredPlan(plan);
  }
  if (plan.status === "requirement_missing") {
    return normalizeRequirementMissingPlan(plan);
  }
  if (!isSourceProbeStatus(plan.status)) {
    return {
      plan: null,
      error: "status must be single_probe, requirement_missing, or composite_required"
    };
  }
  const disposition = "single_probe";
  const template = PROBE_TEMPLATES[plan.probeTemplate];
  if (!template) {
    return {
      plan: null,
      error: `has unsupported probeTemplate ${JSON.stringify(plan.probeTemplate)}`
    };
  }
  if (plan.anchor?.spanKind != null) {
    return {
      plan: null,
      error: "must omit anchor.spanKind because the harness derives it from probeTemplate"
    };
  }
  if (plan.capture != null) {
    return {
      plan: null,
      error: "must omit capture because the harness derives it from probeTemplate"
    };
  }
  if (plan.assertion != null) {
    return {
      plan: null,
      error: "must omit typed assertion because the harness derives it from probeTemplate"
    };
  }
  if (
    typeof plan.anchor?.sourceFile !== "string" ||
    typeof plan.anchor?.symbol !== "string" ||
    typeof plan.anchor?.exactSource !== "string" ||
    plan.anchor.exactSource.length === 0
  ) {
    return {
      plan: null,
      error: "must contain anchor.sourceFile, anchor.symbol, and anchor.exactSource"
    };
  }
  if (
    template.mode === "wrap_expression" &&
    plan.anchor.exactSource.trimEnd().endsWith(";")
  ) {
    return {
      plan: null,
      error: "expression_result anchor.exactSource must not include a trailing semicolon"
    };
  }
  const assertion = normalizeTemplateAssertion(
    plan.probeTemplate,
    template,
    plan.assertionParameters
  );
  if (assertion.error) {
    return { plan: null, error: assertion.error };
  }
  const {
    assertionParameters: _assertionParameters,
    capture: _capture,
    assertion: _assertion,
    ...basePlan
  } = plan;
  return {
    plan: {
      ...basePlan,
      status: disposition,
      anchor: {
        ...plan.anchor,
        spanKind: template.spanKind
      },
      capture: {
        mode: template.mode
      },
      assertion: assertion.value
    },
    error: null
  };
}

function normalizeCompositeRequiredPlan(plan) {
  const commonError = nonSourcePlanError(plan);
  if (commonError) return { plan: null, error: commonError };
  if (!validEvidenceList(plan.implementationEvidence)) {
    return {
      plan: null,
      error: "composite_required requires non-empty implementationEvidence"
    };
  }
  if (!nonEmptyStringList(plan.attemptedSingleProbeStrategies) ||
      plan.attemptedSingleProbeStrategies.length < 2) {
    return {
      plan: null,
      error: "composite_required requires at least two attemptedSingleProbeStrategies"
    };
  }
  if (plan.visualProbe != null || plan.finalDecision != null) {
    return {
      plan: null,
      error: "composite_required must not contain visualProbe or finalDecision"
    };
  }
  return { plan: normalizeNonSourcePlan(plan), error: null };
}

function normalizeRequirementMissingPlan(plan) {
  const commonError = nonSourcePlanError(plan);
  if (commonError) return { plan: null, error: commonError };
  if (!validEvidenceList(plan.implementationEvidence)) {
    return {
      plan: null,
      error: "requirement_missing requires non-empty implementationEvidence proving absence"
    };
  }
  if (plan.finalDecision?.requirementSatisfied !== false) {
    return {
      plan: null,
      error: "requirement_missing requires finalDecision.requirementSatisfied=false"
    };
  }
  if (plan.visualProbe != null) {
    return { plan: null, error: "requirement_missing must not contain visualProbe" };
  }
  return { plan: normalizeNonSourcePlan(plan), error: null };
}

function nonSourcePlanError(plan) {
  if (plan.probeTemplate != null) {
    return `${plan.status} requires probeTemplate to be null`;
  }
  if (
    plan.anchor != null ||
    plan.capture != null ||
    plan.assertion != null ||
    plan.assertionParameters != null ||
    plan.triggerBoundary != null ||
    plan.components != null ||
    plan.composition != null
  ) {
    return `${plan.status} must not contain a trigger anchor, capture, assertion, or triggerBoundary`;
  }
  if (!nonEmptyString(plan.reason)) {
    return `${plan.status} requires a concise reason`;
  }
  return null;
}

function normalizeNonSourcePlan(plan) {
  const {
    assertionParameters: _assertionParameters,
    capture: _capture,
    assertion: _assertion,
    ...basePlan
  } = plan;
  return {
    ...basePlan,
    probeTemplate: null,
    triggerBoundary: null,
    anchor: null,
    capture: null,
    assertion: null
  };
}

function validEvidenceList(value) {
  return Array.isArray(value) && value.length > 0 && value.every((item) =>
    item &&
    typeof item === "object" &&
    !Array.isArray(item) &&
    nonEmptyString(item.sourceFile) &&
    nonEmptyString(item.symbol) &&
    nonEmptyString(item.evidence)
  );
}

function nonEmptyStringList(value) {
  return Array.isArray(value) && value.length > 0 && value.every(nonEmptyString);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isSourceProbeStatus(status) {
  return status === "single_probe";
}

function normalizeTemplateAssertion(templateName, template, parameters) {
  if (template.assertionType === "reached") {
    if (parameters != null) {
      return {
        value: null,
        error: `${templateName} requires assertionParameters to be null`
      };
    }
    return {
      value: {
        type: "reached",
        minimumCount: 1
      },
      error: null
    };
  }
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
    return {
      value: null,
      error: `${templateName} requires an assertionParameters object`
    };
  }
  const hasExpected = Object.prototype.hasOwnProperty.call(parameters, "expected");
  if (template.assertionType === "expression_result") {
    if (!VALUE_OPERATORS.has(parameters.operator)) {
      return {
        value: null,
        error: `${templateName} requires operator ===, !==, >, >=, <, or <=`
      };
    }
    if (!hasExpected) {
      return { value: null, error: `${templateName} requires expected` };
    }
    return {
      value: {
        type: "expression_result",
        operator: parameters.operator,
        expected: parameters.expected
      },
      error: null
    };
  }
  if (typeof parameters.expression !== "string" || parameters.expression.length === 0) {
    return {
      value: null,
      error: `${templateName} requires a non-empty side-effect-free expression`
    };
  }
  if (template.assertionType === "state_value") {
    if (!VALUE_OPERATORS.has(parameters.operator)) {
      return {
        value: null,
        error: `${templateName} requires operator ===, !==, >, >=, <, or <=`
      };
    }
    if (!hasExpected) {
      return { value: null, error: `${templateName} requires expected` };
    }
    return {
      value: {
        type: "state_value",
        expression: parameters.expression,
        operator: parameters.operator,
        expected: parameters.expected
      },
      error: null
    };
  }
  if (!TRANSITION_OPERATORS.has(parameters.operator)) {
    return {
      value: null,
      error: `${templateName} has unsupported transition operator ${JSON.stringify(parameters.operator)}`
    };
  }
  const isValueComparison = VALUE_OPERATORS.has(parameters.operator);
  if (isValueComparison && !hasExpected) {
    return { value: null, error: `${templateName} requires expected for ${parameters.operator}` };
  }
  if (!isValueComparison && hasExpected) {
    return {
      value: null,
      error: `${templateName} must omit expected for ${parameters.operator}`
    };
  }
  return {
    value: {
      type: "state_transition",
      expression: parameters.expression,
      operator: parameters.operator,
      ...(hasExpected ? { expected: parameters.expected } : {})
    },
    error: null
  };
}

function toLegacyTriggerSpec(plan, trace) {
  if (!isSourceProbeStatus(plan?.status) || !plan.capture || !plan.anchor) {
    return {
      traceName: trace.name,
      purpose: trace.purpose,
      status: plan?.status || "not_found",
      triggerBoundary: null,
      anchor: null,
      probeAssertion: null,
      sourceEvidence: plan?.sourceEvidence || [],
      implementationEvidence: plan?.implementationEvidence || [],
      visualProbe: plan?.visualProbe || null,
      skipReason: plan?.skipReason || null,
      finalDecision: plan?.finalDecision || null,
      reason: plan?.reason || "probe plan does not use a source probe",
      targetId: plan?.targetId || trace.coverage?.[0] || null,
      capture: plan?.capture || null
    };
  }
  const mode = plan.capture.mode;
  return {
    traceName: trace.name,
    purpose: trace.purpose,
    status: "source_grounded",
    probeDisposition: "single_probe",
    triggerBoundary: plan.triggerBoundary,
    anchor: {
      ...plan.anchor,
      nodeType: legacyNodeType(plan.anchor.spanKind),
      observationPoint: legacyObservationPoint(mode)
    },
    probeAssertion: plan.assertion,
    sourceEvidence: plan.sourceEvidence || [],
    targetId: plan.targetId,
    capture: plan.capture
  };
}

function legacyNodeType(spanKind) {
  if (spanKind === "function") return "function";
  if (spanKind === "branch") return "branch";
  if (spanKind === "expression") return "expression";
  if (spanKind === "initializer") return "assignment";
  return "statement";
}

function legacyObservationPoint(mode) {
  const points = {
    function_entry: "entry",
    branch_entry: "branch_entry",
    before_statement: "before_statement",
    after_statement: "after_statement",
    wrap_expression: "after_expression",
    around_statement: "before_statement",
    initializer_value: "after_statement"
  };
  return points[mode] || "before_statement";
}

export function chunk(items, size = TRACE_BATCH_SIZE) {
  const batches = [];
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size));
  }
  return batches;
}
