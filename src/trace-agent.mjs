import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createChatCompletion } from "./api-client.mjs";
import { extractJsonObject } from "./contracts.mjs";
import { collectSourceSnapshot, formatSourceSnapshot } from "./source-context.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT_PATH = join(HERE, "..", "prompts", "trace-agent.system.md");
const TARGET_SYSTEM_PROMPT_PATH = join(HERE, "..", "prompts", "trace-target-agent.system.md");
const TRACE_BATCH_SIZE = 5;

export async function generateTrace({ profile, sourceRoot, onCall }) {
  const [systemPrompt, targetSystemPrompt] = await Promise.all([
    readFile(SYSTEM_PROMPT_PATH, "utf8"),
    readFile(TARGET_SYSTEM_PROMPT_PATH, "utf8")
  ]);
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

  const targetUserPrompt = [
    "Identify a comprehensive set of no more than 20 independent validation targets supported by this HTML game source snapshot.",
    "Return targets only; do not generate replay actions yet.",
    "",
    formattedSource
  ].join("\n");
  const targetMessages = [
    { role: "system", content: targetSystemPrompt },
    { role: "user", content: targetUserPrompt }
  ];
  const targetResponse = await createChatCompletion(
    profile,
    targetMessages,
    "Trace Target Planner"
  );
  const targetCall = parseCall({
    stage: "targets",
    input: { messages: targetMessages, sourceSnapshot: sourceSummary },
    response: targetResponse,
    label: "Trace Target Planner response"
  });
  calls.push(targetCall);
  if (onCall) await onCall(targetCall);
  if (targetCall.parseError) warnings.push(targetCall.parseError);

  const targetPlan = targetCall.output;
  const targets = targetList(targetPlan);
  console.log(`[trace] target planner returned ${targets.length} target(s)`);

  const traces = [];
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
    traces.push(...traceList(batchCall.output));
  }

  const traceSuite = {
    version: 2,
    name: targetPlan?.name || "generated trace suite",
    traces
  };
  return {
    traceSuite,
    targetPlan,
    targets,
    calls,
    warnings,
    sourceSummary,
    rawText: calls.map((call) => call.rawText).join("\n"),
    rawResponse: calls.map((call) => call.rawResponse)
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

function targetList(value) {
  if (Array.isArray(value)) return value;
  return Array.isArray(value?.targets) ? value.targets : [];
}

function traceList(value) {
  if (Array.isArray(value)) return value;
  return Array.isArray(value?.traces) ? value.traces : [];
}

export function chunk(items, size = TRACE_BATCH_SIZE) {
  const batches = [];
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size));
  }
  return batches;
}
