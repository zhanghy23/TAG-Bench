import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { basename, dirname, join } from "node:path";
import { createChatCompletion } from "./api-client.mjs";
import { extractJsonObject } from "./contracts.mjs";
import { establishDeterministicRuntime } from "./determinism-stage.mjs";
import { collectSourceSnapshot, formatSourceSnapshot } from "./source-context.mjs";
import { scanSourceBehaviorInventory } from "./source-behavior-scanner.mjs";
import { generateComprehensiveTargetPlan } from "./target-planner.mjs";
import {
  createLlmProbeInstrumentationSession
} from "./llm-probe-instrumenter.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SCENARIO_PROMPT_PATH = join(
  HERE,
  "..",
  "prompts",
  "trace-scenario-agent.system.md"
);
const SYSTEM_PROMPT_PATH = join(HERE, "..", "prompts", "trace-agent.system.md");
const TRIGGER_SKILL_PATH = join(HERE, "..", "skills", "trigger-spec", "SKILL.md");
const INSTRUMENTATION_SKILL_PATH = join(
  HERE,
  "..",
  "skills",
  "probe-instrumentation",
  "SKILL.md"
);
const TRACE_BATCH_SIZE = 5;
const PROBE_PLAN_VERSION = 4;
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
  const [
    scenarioSystemPrompt,
    systemPrompt,
    triggerSystemPrompt,
    instrumentationSystemPrompt
  ] = await Promise.all([
    readFile(SCENARIO_PROMPT_PATH, "utf8"),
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
    targetPlan,
    targetPlanning,
    targets
  } = targetContext;
  const calls = [...targetContext.calls];
  const warnings = [...targetContext.warnings];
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

  const scenarios = [];
  const traces = [];
  const probePlans = [];
  const triggerSpecs = [];
  const targetItems = targets.map((targetText, index) => ({
    targetId: `target-${String(index + 1).padStart(3, "0")}`,
    targetText
  }));
  const batches = chunk(targetItems, TRACE_BATCH_SIZE);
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
        `[trace] resuming batch ${batchIndex + 1}/${batches.length} from saved scenario, trace, and probe-plan artifacts`
      );
      if (instrumentationSession) {
        const restored = await instrumentationSession.restoreBatch({
          batchIndex,
          plans: savedBatch.probePlans,
          traces: savedBatch.traces,
          scenarios: savedBatch.scenarios
        });
        if (restored.restored) {
          console.log(
            `[trace] restored completed probe instrumentation for batch ${batchIndex + 1}/${batches.length}`
          );
        } else {
          console.log(
            `[trace] batch ${batchIndex + 1}/${batches.length} has ${restored.missingProbeIds.length} missing probe marker(s); retrying instrumentation only`
          );
          await instrumentationSession.instrumentBatch({
            batchIndex,
            plans: savedBatch.probePlans,
            traces: savedBatch.traces,
            scenarios: savedBatch.scenarios,
            probeMessages: savedBatch.probeMessages,
            acceptedProbeResponseText: savedBatch.acceptedProbeResponseText
          });
        }
      }
      scenarios.push(...savedBatch.scenarios);
      traces.push(...savedBatch.traces);
      probePlans.push(...savedBatch.probePlans);
      triggerSpecs.push(
        ...savedBatch.probePlans.map((plan, index) =>
          toLegacyTriggerSpec(plan, savedBatch.traces[index])
        )
      );
      continue;
    }
    console.log(
      `[trace] decomposing batch ${batchIndex + 1}/${batches.length} with ${targetBatch.length} target(s)`
    );
    const scenarioUserPrompt = [
      "Decompose every validation target in this batch into activation, triggerState, and expectedOutcome.",
      "The trigger state must be the earliest state a replay needs to enter. The expected outcome is judged later by the VLM and must not be required for trace or probe success.",
      "Use the supplied target order and preserve every targetId and targetText exactly.",
      "",
      "VALIDATION TARGET BATCH:",
      JSON.stringify({ targets: targetBatch }, null, 2),
      "",
      "DETERMINISTIC RUNTIME:",
      JSON.stringify(determinismSummary, null, 2),
      "",
      formattedSource
    ].join("\n");
    const scenarioMessages = [
      { role: "system", content: scenarioSystemPrompt },
      { role: "user", content: scenarioUserPrompt }
    ];
    const scenarioResponse = await createChatCompletion(
      profile,
      scenarioMessages,
      `Scenario Agent batch ${batchIndex + 1}`
    );
    const scenarioCall = parseCall({
      stage: "scenario-batch",
      batchIndex,
      input: {
        messages: scenarioMessages,
        targets: targetBatch,
        sourceSnapshot: sourceSummary
      },
      response: scenarioResponse,
      label: `Scenario Agent batch ${batchIndex + 1} response`
    });
    calls.push(scenarioCall);
    if (onCall) await onCall(scenarioCall);
    if (scenarioCall.parseError) {
      throw new Error(
        `Scenario Agent batch ${batchIndex + 1} failed: ${scenarioCall.parseError}`
      );
    }
    const batchScenarios = scenarioList(scenarioCall.output);
    const scenarioAlignmentError = scenarioBatchAlignmentError(
      batchScenarios,
      targetBatch
    );
    if (scenarioAlignmentError) {
      throw new Error(
        `Scenario Agent batch ${batchIndex + 1} failed: ${scenarioAlignmentError}`
      );
    }
    console.log(
      `[trace] generating replay traces for batch ${batchIndex + 1}/${batches.length}`
    );
    const traceUserPrompt = [
      "Using the scenario decompositions you just produced, generate exactly one independent replay trace per scenario.",
      "Each trace succeeds when it reaches scenario.triggerState. Do not require, test, or encode scenario.expectedOutcome.",
      "Use scenario.traceGoal, stop after its short observation window, and put the exact scenario.targetId in trace.coverage.",
      "Return traces in the same order. Generate replay traces only.",
      "",
      "SCENARIO BATCH:",
      JSON.stringify({ scenarios: batchScenarios }, null, 2)
    ].join("\n");
    const traceMessages = [
      { role: "system", content: systemPrompt },
      ...scenarioMessages.slice(1),
      { role: "assistant", content: scenarioResponse.text },
      { role: "user", content: traceUserPrompt }
    ];
    const traceResponse = await createChatCompletion(
      profile,
      traceMessages,
      `Trace Agent batch ${batchIndex + 1}`
    );
    const traceCall = parseCall({
      stage: "trace-batch",
      batchIndex,
      input: {
        messages: traceMessages,
        targets: targetBatch,
        scenarios: batchScenarios,
        sourceSnapshot: sourceSummary
      },
      response: traceResponse,
      label: `Trace Agent batch ${batchIndex + 1} response`
    });
    calls.push(traceCall);
    if (onCall) await onCall(traceCall);
    if (traceCall.parseError) {
      throw new Error(
        `Trace Agent batch ${batchIndex + 1} failed: ${traceCall.parseError}`
      );
    }
    const batchTraces = traceList(traceCall.output);
    const traceAlignmentError = traceBatchAlignmentError(
      batchTraces,
      batchScenarios
    );
    if (traceAlignmentError) {
      throw new Error(
        `Trace Agent batch ${batchIndex + 1} failed: ${traceAlignmentError}`
      );
    }
    console.log(
      `[trace] generating probe plans for batch ${batchIndex + 1}/${batches.length}`
    );
    const probeUserPrompt = [
      "Using the scenario analysis, generated traces, and source already present in this conversation, generate one version 4 source-grounded probe plan per trace.",
      "A probe must prove only that the trace entered scenario.triggerState. Never assert scenario.expectedOutcome.",
      "For each source-grounded plan, choose exactly one closed probeTemplate from the system instructions and return one unique verbatim anchor.",
      "Do not return anchor.spanKind, capture, or a typed assertion; the harness derives them from probeTemplate.",
      "Use the scenario and trace order. Generate probe plans only; do not instrument, execute, judge, or repair.",
      "",
      "SCENARIO BATCH:",
      JSON.stringify({ scenarios: batchScenarios }, null, 2),
      "",
      "GENERATED TRACE BATCH:",
      JSON.stringify({ traces: batchTraces }, null, 2)
    ].join("\n");
    let probeMessages = [
      { role: "system", content: triggerSystemPrompt },
      ...scenarioMessages.slice(1),
      { role: "assistant", content: scenarioResponse.text },
      { role: "user", content: traceUserPrompt },
      { role: "assistant", content: traceResponse.text },
      { role: "user", content: probeUserPrompt }
    ];
    let batchProbePlans = null;
    let acceptedProbeResponseText = null;
    let lastProbeError = null;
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
      const normalized = probeCall.parseError
        ? { plans: null, error: probeCall.parseError }
        : normalizeProbePlanBatch(
            probeCall.output,
            batchScenarios,
            batchTraces
          );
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
      throw new Error(
        `Probe Plan Agent batch ${batchIndex + 1} failed after ${PROBE_PLAN_MAX_ATTEMPTS} attempts: ${lastProbeError}`
      );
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
    scenarios.push(...batchScenarios);
    traces.push(...batchTraces);
    probePlans.push(...batchProbePlans);
    triggerSpecs.push(
      ...batchProbePlans.map((plan, index) =>
        toLegacyTriggerSpec(plan, batchTraces[index])
      )
    );
  }

  if (
    scenarios.length !== targets.length ||
    traces.length !== targets.length ||
    probePlans.length !== targets.length ||
    triggerSpecs.length !== targets.length
  ) {
    throw new Error(
      `trace generation completeness invariant failed: expected ${targets.length} aligned item(s), received scenarios=${scenarios.length}, traces=${traces.length}, probePlans=${probePlans.length}, triggerSpecs=${triggerSpecs.length}`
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
  const instrumentation = instrumentationSession
    ? instrumentationSession.report()
    : null;
  if (instrumentation && instrumentation.entries.length !== traces.length) {
    throw new Error(
      `probe instrumentation completeness invariant failed: expected ${traces.length} ` +
      `entry(s), received ${instrumentation.entries.length}`
    );
  }
  return {
    traceSuite,
    determinism,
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
      targetPlan,
      targetPlanning: {
        version: 1,
        mode: "provided-target-plan",
        skippedStages: ["source-behavior-scan", "target-planning"],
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
    determinismSummary,
    inventory: sourceBehaviorInventory,
    onCall
  });
  calls.push(...targetPlanning.calls);
  warnings.push(...targetPlanning.warnings);
  const targetPlan = targetPlanning.targetPlan;
  const targets = targetPlanning.targets;
  console.log(`[${logLabel}] target planner returned ${targets.length} target(s)`);

  return {
    determinism,
    determinismSummary,
    formattedSource,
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
  const targets = value.targets.map((target, index) => {
    if (typeof target !== "string" || target.trim().length === 0) {
      throw new Error(`supplied target plan target ${index + 1} must be a non-empty string`);
    }
    return target.trim();
  });
  return {
    ...value,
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

function scenarioList(value) {
  if (Array.isArray(value)) return value;
  return Array.isArray(value?.scenarios) ? value.scenarios : [];
}

function probePlanList(value) {
  if (Array.isArray(value)) return value;
  return Array.isArray(value?.probePlans) ? value.probePlans : [];
}

export async function loadSavedTraceBatch({ prefix, batchIndex, targetBatch }) {
  const batch = String(batchIndex + 1).padStart(2, "0");
  const scenarioOutput = await readJsonIfPresent(
    `${prefix}.scenario-batch-${batch}.output.json`
  );
  if (scenarioOutput == null) return null;
  const scenarios = scenarioList(scenarioOutput);
  const scenarioError = scenarioBatchAlignmentError(scenarios, targetBatch);
  if (scenarioError) {
    throw new Error(
      `saved Scenario Agent batch ${batchIndex + 1} is incompatible: ${scenarioError}`
    );
  }

  const traceOutput = await readJsonIfPresent(
    `${prefix}.trace-batch-${batch}.output.json`
  );
  if (traceOutput == null) return null;
  const traces = traceList(traceOutput);
  const traceError = traceBatchAlignmentError(traces, scenarios);
  if (traceError) {
    throw new Error(
      `saved Trace Agent batch ${batchIndex + 1} is incompatible: ${traceError}`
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

function scenarioBatchAlignmentError(scenarios, targets) {
  if (scenarios.length !== targets.length) {
    return `returned ${scenarios.length} scenario(s), expected ${targets.length}`;
  }
  for (const [index, scenario] of scenarios.entries()) {
    if (scenario?.targetId !== targets[index].targetId) {
      return `scenario ${index + 1} targetId does not match ${targets[index].targetId}`;
    }
    if (scenario?.originalTarget !== targets[index].targetText) {
      return `scenario ${index + 1} originalTarget does not match its target text`;
    }
  }
  return null;
}

function traceBatchAlignmentError(traces, scenarios) {
  if (traces.length !== scenarios.length) {
    return `returned ${traces.length} trace(s), expected ${scenarios.length}`;
  }
  for (const [index, trace] of traces.entries()) {
    if (!Array.isArray(trace?.coverage) ||
        !trace.coverage.includes(scenarios[index].targetId)) {
      return `trace ${index + 1} coverage does not contain ${scenarios[index].targetId}`;
    }
  }
  return null;
}

function probeRepairPrompt({ error, expectedCount }) {
  return [
    "Your previous version 4 probe-plan batch was rejected by the deterministic validator.",
    `VALIDATION ERROR: ${error}`,
    `Return the complete corrected version 4 object with exactly ${expectedCount} probePlans in the original order.`,
    "Preserve every targetId, traceName, and purpose exactly, including plans that were already valid.",
    "Choose only a listed closed probeTemplate. Do not return anchor.spanKind, capture, or a typed assertion; the harness derives them.",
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

function normalizeProbePlan(plan) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    return { plan: null, error: "must be a JSON object" };
  }
  if (plan.status === "not_found") {
    if (plan.probeTemplate !== "not_found") {
      return { plan: null, error: "not_found status requires probeTemplate \"not_found\"" };
    }
    if (
      plan.anchor != null ||
      plan.capture != null ||
      plan.assertion != null ||
      plan.assertionParameters != null
    ) {
      return {
        plan: null,
        error: "not_found plan must not contain anchor, capture, assertion, or assertionParameters"
      };
    }
    const {
      assertionParameters: _assertionParameters,
      ...basePlan
    } = plan;
    return {
      plan: {
        ...basePlan,
        anchor: null,
        capture: null,
        assertion: null
      },
      error: null
    };
  }
  if (plan.status !== "source_grounded") {
    return { plan: null, error: "status must be source_grounded or not_found" };
  }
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
  if (plan?.status !== "source_grounded" || !plan.anchor || !plan.capture) {
    return {
      traceName: trace.name,
      purpose: trace.purpose,
      status: "not_found",
      triggerBoundary: null,
      anchor: null,
      probeAssertion: null,
      sourceEvidence: plan?.sourceEvidence || [],
      reason: plan?.reason || "probe plan is not source_grounded",
      targetId: plan?.targetId || trace.coverage?.[0] || null,
      capture: plan?.capture || null
    };
  }
  const mode = plan.capture.mode;
  return {
    traceName: trace.name,
    purpose: trace.purpose,
    status: "source_grounded",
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
