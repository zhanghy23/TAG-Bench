import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createChatCompletion } from "./api-client.mjs";
import { extractJsonObject } from "./contracts.mjs";
import {
  collectSourceSnapshot,
  formatSourceSnapshot
} from "./source-context.mjs";
import { instrumentTriggerSpecs } from "./trigger-instrumenter.mjs";
import { normalizeTargetDefinition } from "./target-contract.mjs";

const DEFAULT_MAX_ROUNDS = 2;

export async function resolveTriggerFailures({
  profile,
  targetPlan,
  suite,
  instrumentation,
  sourceRoot,
  outputRoot,
  maxRounds = DEFAULT_MAX_ROUNDS,
  onCall,
  createCompletion = createChatCompletion,
  instrument = instrumentTriggerSpecs,
  systemPrompt
}) {
  assertInputs({ targetPlan, suite, instrumentation, sourceRoot, outputRoot });
  const roundsLimit = boundedInteger(maxRounds, 1, 5, DEFAULT_MAX_ROUNDS);
  const workingTargetPlan = structuredClone(targetPlan);
  const workingSuite = structuredClone(suite);
  let currentInstrumentation = structuredClone(instrumentation);
  const originalTraceNumbers = new Map(
    suite.traces.map((trace, index) => [trace.name, index + 1])
  );
  const removedNames = new Set();
  const classifiedNames = new Set();
  const calls = [];
  const report = {
    version: 1,
    status: "running",
    sourceRoot: resolve(sourceRoot),
    outputRoot: resolve(outputRoot),
    maxRounds: roundsLimit,
    originalTargetCount: targetPlan.targets.length,
    originalTraceCount: suite.traces.length,
    removed: [],
    classified: [],
    repairs: [],
    rounds: []
  };
  for (const entry of currentInstrumentation.entries) {
    if (entry.status !== "visual_fallback" && entry.status !== "skip") continue;
    classifiedNames.add(entry.traceName);
    report.classified.push({
      originalTraceNumber: originalTraceNumbers.get(entry.traceName) || null,
      traceName: entry.traceName,
      purpose: entry.purpose,
      status: entry.status,
      requirementSatisfied: entry.status === "skip" ? false : null,
      reason: entry.reason || null
    });
  }
  let prompt = systemPrompt;
  let formattedSource = null;
  let reinstrumented = false;

  const ensureRepairContext = async () => {
    if (!prompt) {
      prompt = await readFile(
        new URL("../skills/trigger-resolution/SKILL.md", import.meta.url),
        "utf8"
      );
    }
    if (!formattedSource) {
      const sourceSnapshot = await collectSourceSnapshot(sourceRoot, {
        maxBytes: profile.maxSourceBytes,
        maxFileBytes: profile.maxSourceFileBytes
      });
      formattedSource = formatSourceSnapshot(sourceSnapshot);
    }
  };

  for (let round = 1; round <= roundsLimit; round++) {
    const skipped = currentInstrumentation.entries.filter(
      (entry) =>
        entry.status === "skipped" &&
        !removedNames.has(entry.traceName) &&
        !classifiedNames.has(entry.traceName)
    );
    const ambiguous = currentInstrumentation.entries.filter(
      (entry) => entry.status === "ambiguous" && !removedNames.has(entry.traceName)
    );
    if (skipped.length === 0 && ambiguous.length === 0) break;

    const roundReport = {
      round,
      beforeSummary: currentInstrumentation.summary,
      removed: [],
      classified: [],
      repairs: [],
      afterSummary: null
    };

    for (const entry of skipped) {
      const planIndex = workingSuite.traces.findIndex(
        (trace) => trace.name === entry.traceName
      );
      const disposition = workingSuite.probePlans?.[planIndex]?.status;
      if (disposition === "visual_fallback" || disposition === "skip") {
        classifiedNames.add(entry.traceName);
        const record = {
          originalTraceNumber: originalTraceNumbers.get(entry.traceName) || null,
          traceName: entry.traceName,
          purpose: entry.purpose,
          status: disposition,
          requirementSatisfied: disposition === "skip" ? false : null,
          reason: workingSuite.probePlans?.[planIndex]?.reason || entry.reason || null
        };
        report.classified.push(record);
        roundReport.classified.push(record);
        continue;
      }
      const removed = removeTrace({
        targetPlan: workingTargetPlan,
        suite: workingSuite,
        traceName: entry.traceName
      });
      if (!removed) continue;
      removedNames.add(entry.traceName);
      const record = {
        originalTraceNumber: originalTraceNumbers.get(entry.traceName) || null,
        traceName: entry.traceName,
        purpose: entry.purpose,
        reason: entry.reason || "trigger spec was skipped"
      };
      report.removed.push(record);
      roundReport.removed.push(record);
    }

    if (ambiguous.length > 0) await ensureRepairContext();
    for (const entry of ambiguous) {
      const index = workingSuite.traces.findIndex(
        (trace) => trace.name === entry.traceName
      );
      if (index < 0) continue;
      const trace = workingSuite.traces[index];
      const currentSpec = workingSuite.triggerSpecs[index];
      const scenario = workingSuite.scenarios?.[index] || null;
      const attempt = {
        round,
        originalTraceNumber: originalTraceNumbers.get(trace.name) || null,
        traceName: trace.name,
        status: "running",
        locatorReason: entry.reason
      };
      try {
        const repaired = await repairAmbiguousSpec({
          profile,
          systemPrompt: prompt,
          formattedSource,
          scenario,
          trace,
          currentSpec,
          instrumentationEntry: entry,
          round,
          createCompletion,
          onCall,
          calls
        });
        workingSuite.triggerSpecs[index] = repaired;
        if (Array.isArray(workingSuite.probePlans)) {
          workingSuite.probePlans[index] = updateProbePlanFromLegacy(
            workingSuite.probePlans[index],
            repaired
          );
        }
        attempt.status = repaired.status === "source_grounded"
          ? "repaired"
          : "not_found";
        attempt.anchor = repaired.anchor || null;
        attempt.reason = repaired.reason || null;
      } catch (error) {
        attempt.status = "error";
        attempt.error = error.message;
      }
      report.repairs.push(attempt);
      roundReport.repairs.push(attempt);
    }

    currentInstrumentation = await instrument({
      sourceRoot,
      outputRoot,
      triggerSpecs: workingSuite.triggerSpecs,
      force: true
    });
    reinstrumented = true;
    roundReport.afterSummary = currentInstrumentation.summary;
    report.rounds.push(roundReport);
  }

  const trailingSkipped = currentInstrumentation.entries.filter(
    (entry) =>
      entry.status === "skipped" &&
      !removedNames.has(entry.traceName) &&
      !classifiedNames.has(entry.traceName)
  );
  if (trailingSkipped.length > 0) {
    for (const entry of trailingSkipped) {
      const removed = removeTrace({
        targetPlan: workingTargetPlan,
        suite: workingSuite,
        traceName: entry.traceName
      });
      if (!removed) continue;
      removedNames.add(entry.traceName);
      report.removed.push({
        originalTraceNumber: originalTraceNumbers.get(entry.traceName) || null,
        traceName: entry.traceName,
        purpose: entry.purpose,
        reason: entry.reason || "trigger spec was skipped"
      });
    }
    currentInstrumentation = await instrument({
      sourceRoot,
      outputRoot,
      triggerSpecs: workingSuite.triggerSpecs,
      force: true
    });
    reinstrumented = true;
  }

  if (!reinstrumented) {
    currentInstrumentation = await instrument({
      sourceRoot,
      outputRoot,
      triggerSpecs: workingSuite.triggerSpecs,
      force: true
    });
  }

  const unresolved = currentInstrumentation.entries.filter(
    (entry) =>
      entry.status !== "instrumented" &&
      !classifiedNames.has(entry.traceName)
  );
  report.status = unresolved.length === 0 ? "completed" : "unresolved";
  report.finalTargetCount = workingTargetPlan.targets.length;
  report.finalTraceCount = workingSuite.traces.length;
  report.finalSummary = currentInstrumentation.summary;
  report.unresolved = unresolved.map((entry) => ({
    traceName: entry.traceName,
    purpose: entry.purpose,
    status: entry.status,
    reason: entry.reason
  }));

  return {
    targetPlan: workingTargetPlan,
    traceSuite: workingSuite,
    instrumentation: currentInstrumentation,
    report,
    calls
  };
}

async function repairAmbiguousSpec({
  profile,
  systemPrompt,
  formattedSource,
  scenario,
  trace,
  currentSpec,
  instrumentationEntry,
  round,
  createCompletion,
  onCall,
  calls
}) {
  const userPrompt = [
    "Repair exactly one mechanically ambiguous trigger specification.",
    "Preserve traceName and purpose exactly. Replace the rejected anchor with one verbatim",
    "contiguous source span that is unique in its declared sourceFile and symbol.",
    "Return not_found only when the supplied source has no reliable unique trigger anchor.",
    "",
    "REPLAY TRACE:",
    JSON.stringify(trace, null, 2),
    "",
    ...(scenario
      ? [
          "TARGET SCENARIO:",
          JSON.stringify(scenario, null, 2),
          ""
        ]
      : []),
    "REJECTED TRIGGER SPEC:",
    JSON.stringify(currentSpec, null, 2),
    "",
    "MECHANICAL LOCATOR DIAGNOSTIC:",
    JSON.stringify(instrumentationEntry, null, 2),
    "",
    formattedSource
  ].join("\n");
  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt }
  ];
  const response = await createCompletion(
    profile,
    messages,
    `Trigger Resolution ${trace.name} round ${round}`
  );
  let output = null;
  let parseError = null;
  try {
    output = extractJsonObject(
      response.text,
      `Trigger Resolution ${trace.name} round ${round}`
    );
  } catch (error) {
    parseError = error.message;
  }
  const call = {
    stage: "trigger-resolution",
    roundIndex: round - 1,
    traceName: trace.name,
    input: {
      messages,
      scenario,
      trace,
      currentSpec,
      instrumentationEntry
    },
    output,
    parseError,
    rawText: response.text,
    rawResponse: response.payload
  };
  calls.push(call);
  if (onCall) await onCall(call);
  if (parseError) throw new Error(parseError);
  return validateRepairedSpec(output, trace);
}

function validateRepairedSpec(output, trace) {
  const specs = Array.isArray(output?.triggerSpecs)
    ? output.triggerSpecs
    : Array.isArray(output)
      ? output
      : [];
  if (specs.length !== 1) {
    throw new Error("Trigger Resolution must return exactly one trigger specification");
  }
  const spec = specs[0];
  if (spec?.traceName !== trace.name || spec?.purpose !== trace.purpose) {
    throw new Error("repaired trigger specification changed traceName or purpose");
  }
  if (spec.status === "source_grounded") {
    if (!spec.anchor?.sourceFile || !spec.anchor?.exactSource || !spec.probeAssertion?.type) {
      throw new Error("source-grounded repaired trigger is missing anchor or probe assertion");
    }
    return spec;
  }
  if (spec.status === "not_found") {
    return {
      ...spec,
      triggerBoundary: null,
      anchor: null,
      probeAssertion: null,
      sourceEvidence: Array.isArray(spec.sourceEvidence) ? spec.sourceEvidence : []
    };
  }
  throw new Error(`unsupported repaired trigger status: ${spec?.status || "missing"}`);
}

function removeTrace({ targetPlan, suite, traceName }) {
  const index = suite.traces.findIndex((trace) => trace.name === traceName);
  if (index < 0) return false;
  suite.traces.splice(index, 1);
  suite.triggerSpecs.splice(index, 1);
  if (Array.isArray(suite.scenarios)) suite.scenarios.splice(index, 1);
  if (Array.isArray(suite.probePlans)) suite.probePlans.splice(index, 1);
  targetPlan.targets.splice(index, 1);
  return true;
}

function assertInputs({ targetPlan, suite, instrumentation, sourceRoot, outputRoot }) {
  if (!Array.isArray(targetPlan?.targets)) {
    throw new Error("Trigger Resolution requires a target plan");
  }
  if (!Array.isArray(suite?.traces) || !Array.isArray(suite?.triggerSpecs)) {
    throw new Error("Trigger Resolution requires a Trace Suite with triggerSpecs");
  }
  if (!Array.isArray(instrumentation?.entries)) {
    throw new Error("Trigger Resolution requires an instrumentation report");
  }
  if (!sourceRoot || !outputRoot) {
    throw new Error("Trigger Resolution requires sourceRoot and outputRoot");
  }
  if (
    targetPlan.targets.length !== suite.traces.length ||
    suite.traces.length !== suite.triggerSpecs.length ||
    (Array.isArray(suite.scenarios) && suite.scenarios.length !== suite.traces.length) ||
    (Array.isArray(suite.probePlans) && suite.probePlans.length !== suite.traces.length)
  ) {
    throw new Error(
      "targets, scenarios, traces, probePlans, and triggerSpecs must have aligned lengths"
    );
  }
  const names = new Set();
  for (const [index, trace] of suite.traces.entries()) {
    if (!trace?.name || names.has(trace.name)) {
      throw new Error(`trace ${index + 1} has a missing or duplicate name`);
    }
    names.add(trace.name);
    const scenario = suite.scenarios?.[index];
    const target = normalizeTargetDefinition(targetPlan.targets[index], {
      label: `target ${index + 1}`,
      allowLegacy: true
    });
    if (scenario) {
      if (scenario.originalTarget !== target.targetText) {
        throw new Error(`target ${index + 1} does not match scenario originalTarget`);
      }
      if (
        target.kind === "structured" &&
        (
          scenario.targetCondition !== target.condition ||
          scenario.expectedOutcome?.description !== target.expectedOutcome
        )
      ) {
        throw new Error(`target ${index + 1} structured fields do not match its scenario`);
      }
      if (!trace.coverage?.includes(scenario.targetId)) {
        throw new Error(`trace ${index + 1} does not cover scenario targetId`);
      }
    } else if (trace.purpose !== target.targetText) {
      throw new Error(`legacy target ${index + 1} does not match trace purpose`);
    }
    if (suite.triggerSpecs[index]?.traceName !== trace.name) {
      throw new Error(`trigger specification ${index + 1} does not match trace name`);
    }
    if (
      suite.probePlans?.[index] &&
      (
        suite.probePlans[index].traceName !== trace.name ||
        suite.probePlans[index].targetId !== scenario?.targetId
      )
    ) {
      throw new Error(`probe plan ${index + 1} does not match trace or scenario`);
    }
  }
}

function updateProbePlanFromLegacy(currentPlan, spec) {
  if (spec.status !== "source_grounded") {
    return {
      ...currentPlan,
      status: "not_found",
      triggerBoundary: null,
      anchor: null,
      capture: null,
      assertion: null,
      sourceEvidence: spec.sourceEvidence || [],
      reason: spec.reason || "trigger resolution returned not_found"
    };
  }
  const capture = spec.capture || currentPlan?.capture || {
    mode: modernCaptureMode(spec.anchor?.observationPoint, spec.probeAssertion?.type)
  };
  return {
    ...currentPlan,
    traceName: spec.traceName,
    purpose: spec.purpose,
    status: "source_grounded",
    triggerBoundary: spec.triggerBoundary,
    anchor: {
      sourceFile: spec.anchor.sourceFile,
      symbol: spec.anchor.symbol,
      exactSource: spec.anchor.exactSource,
      spanKind: currentPlan?.anchor?.spanKind ||
        modernSpanKind(spec.anchor.nodeType, capture.mode)
    },
    capture,
    assertion: spec.probeAssertion,
    sourceEvidence: spec.sourceEvidence || []
  };
}

function modernCaptureMode(observationPoint, assertionType) {
  if (assertionType === "state_transition") return "around_statement";
  if (observationPoint === "entry") return "function_entry";
  if (observationPoint === "branch_entry") return "branch_entry";
  if (observationPoint === "after_expression") return "wrap_expression";
  if (observationPoint === "after_statement") return "after_statement";
  return "before_statement";
}

function modernSpanKind(nodeType, captureMode) {
  if (captureMode === "function_entry" || nodeType === "function") return "function";
  if (captureMode === "branch_entry" || nodeType === "branch") return "branch";
  if (captureMode === "wrap_expression" ||
      nodeType === "expression" ||
      nodeType === "call_expression") {
    return "expression";
  }
  if (captureMode === "initializer_value") return "initializer";
  return "statement";
}

function boundedInteger(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}
