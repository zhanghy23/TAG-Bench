import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createChatCompletion } from "./api-client.mjs";
import { extractJsonObject } from "./contracts.mjs";
import { pruneTargetPlan } from "./target-pruner.mjs";
import {
  TARGET_PLAN_VERSION,
  normalizeTargetDefinition,
  targetSemanticKey
} from "./target-contract.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT_PATH = join(HERE, "..", "prompts", "trace-target-agent.system.md");

export async function generateComprehensiveTargetPlan({
  profile,
  requirements = "",
  sourceSummary,
  formattedSource = "",
  determinismSummary,
  inventory,
  onCall,
  createCompletion = createChatCompletion,
  systemPrompt,
  pruningSystemPrompt,
  pruneTargets = pruneTargetPlan
}) {
  const plannerPrompt =
    systemPrompt == null ? await readFile(SYSTEM_PROMPT_PATH, "utf8") : systemPrompt;
  const messages = [
    { role: "system", content: plannerPrompt },
    {
      role: "user",
      content: [
        "Begin a multi-round target-discovery session.",
        "Keep a cumulative memory of targets, but do not return replay actions or trigger anchors.",
        "",
        "SOURCE SNAPSHOT SUMMARY:",
        JSON.stringify(sourceSummary, null, 2),
        ...(determinismSummary
          ? ["", "DETERMINISTIC RUNTIME:", JSON.stringify(determinismSummary, null, 2)]
          : []),
        "",
        "SCANNER ROLE:",
        inventory.scannerRole
      ].join("\n")
    }
  ];
  const calls = [];
  const warnings = [];
  const accumulatedTargets = [];
  const targetKeys = new Set();
  const hasRequirements = Boolean(String(requirements).trim());
  let proposedName = "";

  if (hasRequirements) {
    const call = await askPlanner({
      profile,
      createCompletion,
      messages,
      stage: "target-requirements",
      label: "Requirement Target Extraction",
      userContent: [
        "ROUND TYPE: REQUIREMENT EXTRACTION",
        "Extract every distinct, externally observable validation target explicitly supported by the original game-generation requirements.",
        "Every expectedOutcome must be directly visible in rendered gameplay video; omit hidden state, code-only effects, storage/log/data changes, and audio-only effects.",
        "Write concrete visible evidence, never vague degree/comparison language. If a quantity is essential, state its visible baseline, observation interval, threshold, and tolerance; otherwise omit it.",
        "Do not infer source-only mechanics in this round. Do not impose a target-count limit.",
        'Return exactly {"targets":[{"condition":"one atomic trigger opportunity","expectedOutcome":"the direct result to judge"}]}.',
        "",
        "ORIGINAL GAME-GENERATION REQUIREMENTS:",
        String(requirements).trim()
      ].join("\n"),
      input: { requirements: String(requirements).trim() },
      onCall
    });
    calls.push(call);
    if (call.parseError) warnings.push(call.parseError);
    addTargets(accumulatedTargets, targetKeys, targetList(call.output));
    if (typeof call.output?.name === "string") proposedName = call.output.name.trim();
  }

  const emptyCategories = [];
  for (const category of inventory.categories) {
    if (category.candidates.length === 0) emptyCategories.push(category.id);
    const call = await askPlanner({
      profile,
      createCompletion,
      messages,
      stage: "target-category",
      categoryId: category.id,
      label: `Target Category ${category.id}`,
      userContent: [
        "ROUND TYPE: SOURCE CATEGORY",
        `CATEGORY: ${category.title} (${category.id})`,
        `OBJECTIVE: ${category.objective}`,
        "",
        "The scanner candidates below are high-recall evidence bundles, not targets, classifications, or final trigger anchors.",
        "Review the complete inventory for this category in this single round.",
        "Infer every distinct externally observable behavior supported by the surrounding source.",
        "Return only targets whose expectedOutcome is directly visible in rendered gameplay video; never use implementation-only or audio-only effects.",
        "Expected outcomes must be concrete visible states or transitions, not vague comparisons. Quantities require an explicit visible baseline, interval, threshold, and tolerance.",
        "Return every NEW target for this category, including zero if all behavior is already covered or the inventory is empty.",
        "Do not impose a target-count limit and do not return candidate IDs as targets.",
        'Return exactly {"targets":[{"condition":"one atomic trigger opportunity","expectedOutcome":"the direct result to judge"}]}.',
        "",
        "CURRENT TARGET MEMORY:",
        JSON.stringify(accumulatedTargets, null, 2),
        "",
        "COMPLETE SOURCE EVIDENCE INVENTORY:",
        JSON.stringify(category.candidates, null, 2)
      ].join("\n"),
      input: {
        category: {
          id: category.id,
          title: category.title,
          objective: category.objective
        },
        candidates: category.candidates,
        currentTargets: [...accumulatedTargets]
      },
      memoryContent: [
        `COMPLETED SOURCE CATEGORY: ${category.id}`,
        `Reviewed ${category.candidates.length} complete scanner evidence bundle(s).`
      ].join("\n"),
      onCall
    });
    calls.push(call);
    if (call.parseError) warnings.push(call.parseError);
    addTargets(accumulatedTargets, targetKeys, targetList(call.output));
  }

  const consolidationCall = await askPlanner({
    profile,
    createCompletion,
    messages,
    stage: "target-consolidation",
    label: "Final Target Audit and Consolidation",
    userContent: [
      "ROUND TYPE: FINAL GLOBAL AUDIT AND CONSOLIDATION",
      hasRequirements
        ? "First audit the cumulative targets against the original requirements and all nine completed source categories."
        : "First audit the cumulative targets against all nine completed source categories.",
      "Add any material externally observable behavior that is still missing directly to the final list.",
      "Produce the final structured Target Plan v2 object.",
      "Semantically deduplicate equivalent targets.",
      "Split a target if it contains multiple independently triggerable behaviors.",
      "Merge direct visible effects only when they share the same trigger condition.",
      "Audit every expectedOutcome for direct visibility in rendered gameplay video. Remove targets with only hidden, implementation-only, data/storage/log, or audio-only effects.",
      "Audit every expectedOutcome for concrete visual wording. Remove vague comparisons, or ground an essential quantity with a visible baseline, interval, threshold, and tolerance.",
      hasRequirements
        ? "Preserve every materially distinct requirement-derived or source-derived behavior."
        : "Preserve every materially distinct source-derived behavior.",
      "Do not impose a target-count limit.",
      "Also write one concise overall game description for a game-generation model.",
      "The description must explain the game type, player objective, core gameplay loop, primary interaction style, theme, and progression structure.",
      "Keep the description high-level and cohesive. Do not enumerate the detailed targets, mention source files or benchmark machinery, or invent unsupported mechanics.",
      'Return exactly {"version":2,"name":"short stable suite name","description":"cohesive overall game description","targets":[{"condition":"one atomic trigger opportunity","expectedOutcome":"the direct result to judge"}]}.',
      "",
      "TARGETS TO CONSOLIDATE:",
      JSON.stringify(accumulatedTargets, null, 2),
      "",
      "SCANNER COVERAGE SUMMARY:",
      JSON.stringify(inventory.summary, null, 2),
      "",
      "CATEGORIES WITH AN EMPTY SOURCE INVENTORY:",
      JSON.stringify(emptyCategories)
    ].join("\n"),
    input: {
      targets: [...accumulatedTargets],
      scannerSummary: inventory.summary,
      emptyCategories
    },
    onCall
  });
  calls.push(consolidationCall);
  if (consolidationCall.parseError) warnings.push(consolidationCall.parseError);

  const consolidatedTargets = normalizedTargets(targetList(consolidationCall.output));
  const rawTargets =
    consolidatedTargets.length > 0 ? consolidatedTargets : [...accumulatedTargets];
  if (consolidatedTargets.length === 0) {
    warnings.push("Final consolidation returned no valid targets; using accumulated targets");
  }
  if (rawTargets.length === 0) {
    throw new Error("target planning produced no valid targets");
  }

  const finalName =
    cleanName(consolidationCall.output?.name) ||
    cleanName(proposedName) ||
    `${sourceSummary.rootName || "game"} comprehensive trace suite`;
  const description = cleanDescription(consolidationCall.output?.description);
  if (!description) {
    warnings.push("Final consolidation returned no overall game description");
  }

  const rawTargetPlan = {
    version: TARGET_PLAN_VERSION,
    name: finalName,
    description,
    targets: rawTargets
  };
  const pruning = await pruneTargets({
    profile,
    rawTargetPlan,
    formattedSource,
    requirements,
    onCall,
    createCompletion,
    systemPrompt: pruningSystemPrompt
  });
  calls.push(...pruning.calls);
  warnings.push(...pruning.warnings);
  const targetPlan = pruning.targetPlan;
  const finalTargets = pruning.targets;

  return {
    rawTargetPlan,
    targetPruning: pruning.targetPruning,
    targetPlan,
    targets: finalTargets,
    accumulatedTargets,
    calls,
    warnings,
    report: {
      version: 2,
      requirementRoundRun: hasRequirements,
      categoryCount: inventory.categories.length,
      categoryCallCount: inventory.categories.length,
      emptyCategories,
      scannerSummary: inventory.summary,
      preConsolidationTargetCount: accumulatedTargets.length,
      rawTargetCount: rawTargets.length,
      finalTargetCount: finalTargets.length,
      descriptionGenerated: Boolean(description),
      pruning: pruning.targetPruning.summary
    }
  };
}

async function askPlanner({
  profile,
  createCompletion,
  messages,
  stage,
  categoryId,
  label,
  userContent,
  input,
  memoryContent,
  onCall
}) {
  const requestMessages = [
    ...messages.map((message) => ({ ...message })),
    { role: "user", content: userContent }
  ];
  const response = await createCompletion(profile, requestMessages, label);
  const call = parsePlannerCall({
    stage,
    categoryId,
    input: { ...input, messages: requestMessages },
    response,
    label: `${label} response`
  });
  messages.push({ role: "user", content: memoryContent || userContent });
  messages.push({ role: "assistant", content: response.text });
  if (onCall) await onCall(call);
  return call;
}

function parsePlannerCall({
  stage,
  categoryId,
  input,
  response,
  label
}) {
  let output = null;
  let parseError = null;
  try {
    output = extractJsonObject(response.text, label);
  } catch (error) {
    parseError = error.message;
  }
  return {
    stage,
    categoryId,
    input,
    output,
    parseError,
    rawText: response.text,
    rawResponse: response.payload
  };
}

function addTargets(output, keys, values) {
  for (const target of normalizedTargets(values)) {
    const key = targetSemanticKey(target);
    if (keys.has(key)) continue;
    keys.add(key);
    output.push(target);
  }
}

function normalizedTargets(values) {
  if (!Array.isArray(values)) return [];
  return values.map((value, index) =>
    normalizeTargetDefinition(value, {
      label: `planner target ${index + 1}`,
      allowLegacy: false
    }).value
  );
}

function targetList(value) {
  if (Array.isArray(value)) return value;
  return Array.isArray(value?.targets) ? value.targets : [];
}

function cleanName(value) {
  return typeof value === "string" ? value.trim() : "";
}

function cleanDescription(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}
