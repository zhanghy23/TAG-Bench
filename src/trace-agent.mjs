import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createChatCompletion } from "./api-client.mjs";
import { extractJsonObject } from "./contracts.mjs";
import { establishDeterministicRuntime } from "./determinism-stage.mjs";
import { collectSourceSnapshot, formatSourceSnapshot } from "./source-context.mjs";
import { scanSourceBehaviorInventory } from "./source-behavior-scanner.mjs";
import { generateComprehensiveTargetPlan } from "./target-planner.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT_PATH = join(HERE, "..", "prompts", "trace-agent.system.md");
const TRIGGER_SKILL_PATH = join(HERE, "..", "skills", "trigger-spec", "SKILL.md");
const TRACE_BATCH_SIZE = 5;

export async function generateTargets(options) {
  const {
    formattedSource: _formattedSource,
    determinismSummary: _determinismSummary,
    ...output
  } = await generateTargetPlanningContext({
    ...options,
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
  onCall,
  establishDeterminism = establishDeterministicRuntime,
  scanSource = scanSourceBehaviorInventory,
  planTargets = generateComprehensiveTargetPlan
}) {
  const [systemPrompt, triggerSystemPrompt] = await Promise.all([
    readFile(SYSTEM_PROMPT_PATH, "utf8"),
    readFile(TRIGGER_SKILL_PATH, "utf8")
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

  const traces = [];
  const triggerSpecs = [];
  const batches = chunk(targets, TRACE_BATCH_SIZE);
  for (const [batchIndex, targetBatch] of batches.entries()) {
    console.log(
      `[trace] generating batch ${batchIndex + 1}/${batches.length} with ${targetBatch.length} target(s)`
    );
    const batchUserPrompt = [
      "Generate one independent replay trace for each validation target in this batch.",
      "Use the targets in the supplied order and do not add targets.",
      "",
      "VALIDATION TARGET BATCH:",
      JSON.stringify({ targets: targetBatch }, null, 2),
      "",
      "DETERMINISTIC RUNTIME:",
      JSON.stringify(determinismSummary, null, 2),
      "",
      formattedSource
    ].join("\n");
    const batchMessages = [
      { role: "system", content: systemPrompt },
      { role: "user", content: batchUserPrompt }
    ];
    const batchResponse = await createChatCompletion(
      profile,
      batchMessages,
      `Trace Agent batch ${batchIndex + 1}`
    );
    const batchCall = parseCall({
      stage: "trace-batch",
      batchIndex,
      input: { messages: batchMessages, targets: targetBatch, sourceSnapshot: sourceSummary },
      response: batchResponse,
      label: `Trace Agent batch ${batchIndex + 1} response`
    });
    calls.push(batchCall);
    if (onCall) await onCall(batchCall);
    if (batchCall.parseError) {
      warnings.push(batchCall.parseError);
      continue;
    }
    const batchTraces = traceList(batchCall.output);
    traces.push(...batchTraces);
    if (batchTraces.length === 0) {
      warnings.push(`Trace Agent batch ${batchIndex + 1} returned no traces`);
      continue;
    }

    console.log(
      `[trace] generating trigger conditions for batch ${batchIndex + 1}/${batches.length}`
    );
    const triggerUserPrompt = [
      "Generate one version 2 source-grounded trigger specification for each supplied replay trace.",
      "For every source-grounded trace, return exactly one semantic trigger boundary, one verbatim contiguous source anchor that is unique within its sourceFile and symbol, and one structured probe assertion.",
      "The anchor is the only probe location. Do not combine source fragments, return alternative anchors, derive source text, or include downstream effects in the trigger.",
      "Use the traces in their supplied order. Generate specifications only; do not validate, instrument, execute, judge, or repair them.",
      "",
      "VALIDATION TARGET BATCH:",
      JSON.stringify({ targets: targetBatch }, null, 2),
      "",
      "GENERATED TRACE BATCH:",
      JSON.stringify({ traces: batchTraces }, null, 2),
      "",
      "DETERMINISTIC RUNTIME:",
      JSON.stringify(determinismSummary, null, 2),
      "",
      formattedSource
    ].join("\n");
    const triggerMessages = [
      { role: "system", content: triggerSystemPrompt },
      { role: "user", content: triggerUserPrompt }
    ];
    const triggerResponse = await createChatCompletion(
      profile,
      triggerMessages,
      `Trigger Agent batch ${batchIndex + 1}`
    );
    const triggerCall = parseCall({
      stage: "trigger-batch",
      batchIndex,
      input: {
        messages: triggerMessages,
        targets: targetBatch,
        traces: batchTraces,
        sourceSnapshot: sourceSummary
      },
      response: triggerResponse,
      label: `Trigger Agent batch ${batchIndex + 1} response`
    });
    calls.push(triggerCall);
    if (onCall) await onCall(triggerCall);
    if (triggerCall.parseError) {
      warnings.push(triggerCall.parseError);
      continue;
    }
    triggerSpecs.push(...triggerSpecList(triggerCall.output));
  }

  const traceSuite = {
    version: 2,
    name: targetPlan?.name || "generated trace suite",
    determinism: determinism.runtime,
    triggerSpecVersion: 2,
    traces,
    triggerSpecs
  };
  return {
    traceSuite,
    determinism,
    targetPlan,
    targetPlanning,
    targets,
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
  onCall,
  establishDeterminism = establishDeterministicRuntime,
  scanSource = scanSourceBehaviorInventory,
  planTargets = generateComprehensiveTargetPlan,
  logLabel = "targets"
}) {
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
  console.log(`[${logLabel}] checking deterministic runtime before target generation`);
  const determinism = await establishDeterminism({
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
  const determinismSummary = summarizeDeterminism(determinism.report);
  console.log(`[${logLabel}] deterministic runtime: ${determinism.report.status}`);
  if (determinism.report.status === "skipped-after-adapter") {
    warnings.push(
      `determinism stage skipped after one unsuccessful adapter attempt: ${determinism.report.error}`
    );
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

function parseCall({ stage, batchIndex, input, response, label }) {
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

function triggerSpecList(value) {
  if (Array.isArray(value)) return value;
  return Array.isArray(value?.triggerSpecs) ? value.triggerSpecs : [];
}

export function chunk(items, size = TRACE_BATCH_SIZE) {
  const batches = [];
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size));
  }
  return batches;
}
