import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createChatCompletion } from "./api-client.mjs";
import { extractJsonObject } from "./contracts.mjs";
import {
  TARGET_PLAN_VERSION,
  assignTargetIds,
  normalizeTargetDefinition,
  targetConditionKey
} from "./target-contract.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT_PATH = join(HERE, "..", "prompts", "target-pruning-agent.system.md");
const DEFAULT_OUTPUT_ATTEMPTS = 3;

export const TARGET_DROP_REASON_CODES = Object.freeze([
  "platform_environment_edge",
  "implementation_safety_invariant",
  "non_observable_negative",
  "peripheral_persistence_detail",
  "micro_presentation_detail",
  "generic_cleanup_behavior",
  "source_scanner_noise",
  "benchmark_unsupported_noncore",
  "peripheral_noncore_system",
  "redundant_input_alias",
  "redundant_equivalent_variant",
  "low_value_edge_case",
  "fine_grained_feedback_phase"
]);

const DROP_REASON_CODES = new Set(TARGET_DROP_REASON_CODES);
const DROP_DECISIONS = new Set(["approve_drop", "restore"]);
const MERGE_DECISIONS = new Set(["approve_merge", "reject"]);
const SIMPLIFY_DECISIONS = new Set(["approve_simplification", "reject"]);

export async function pruneTargetPlan({
  profile,
  rawTargetPlan,
  formattedSource,
  requirements = "",
  onCall,
  createCompletion = createChatCompletion,
  systemPrompt,
  maxOutputAttempts = DEFAULT_OUTPUT_ATTEMPTS
}) {
  const normalizedRawPlan = normalizeRawTargetPlan(rawTargetPlan);
  const rawTargets = createRawTargetItems(normalizedRawPlan.targets);
  const pruningPrompt =
    systemPrompt == null ? await readFile(SYSTEM_PROMPT_PATH, "utf8") : systemPrompt;
  const messages = [
    { role: "system", content: pruningPrompt },
    {
      role: "user",
      content: buildProposalPrompt({
        rawTargetPlan: normalizedRawPlan,
        rawTargets,
        formattedSource,
        requirements
      })
    }
  ];
  const calls = [];
  const proposalResult = await requestValidatedOutput({
    profile,
    createCompletion,
    messages,
    stage: "target-pruning",
    label: "Target Pruning Proposal",
    input: {
      rawTargetPlan: normalizedRawPlan,
      rawTargets,
      sourceIncluded: true,
      requirementsIncluded: Boolean(String(requirements).trim())
    },
    validate: (value) => validatePruningProposal(value, rawTargets),
    correctionSchema: proposalSchemaReminder(),
    maxOutputAttempts,
    calls,
    onCall
  });
  const proposal = proposalResult.output;

  messages.push({
    role: "user",
    content: buildAuditPrompt({ proposal, rawTargets })
  });
  const auditResult = await requestValidatedOutput({
    profile,
    createCompletion,
    messages,
    stage: "target-pruning-audit",
    label: "Target Pruning Independent Audit",
    input: { proposal, rawTargets },
    validate: (value) => validatePruningAudit(value, proposal, rawTargets),
    correctionSchema: auditSchemaReminder(proposal),
    maxOutputAttempts,
    calls,
    onCall
  });
  const audit = auditResult.output;
  const rebuilt = rebuildTargetPlan({
    rawTargetPlan: normalizedRawPlan,
    rawTargets,
    proposal,
    audit
  });

  const approvedDropIds = new Set(
    audit.dropDecisions
      .filter((item) => item.decision === "approve_drop")
      .map((item) => item.targetId)
  );
  const approvedMergeIds = new Set(
    audit.mergeDecisions
      .filter((item) => item.decision === "approve_merge")
      .map((item) => item.mergeId)
  );
  const approvedSimplificationIds = new Set(
    audit.simplificationDecisions
      .filter((item) => item.decision === "approve_simplification")
      .map((item) => item.simplificationId)
  );
  const approvedSplitIds = new Set(
    audit.splitDecisions.map((item) => item.targetId)
  );
  const targetById = new Map(rawTargets.map((item) => [item.targetId, item.target]));
  const mergeById = new Map(
    proposal.sameTriggerMergeCandidates.map((item) => [item.mergeId, item])
  );
  const simplificationById = new Map(
    proposal.simplificationCandidates.map((item) => [item.simplificationId, item])
  );
  const targetPruning = {
    version: 2,
    mode: "minimum-sufficient-scope-and-atomicity-audit",
    policy: {
      scopeRule: "every raw target must be explicitly retained or proposed for deletion",
      objective: "minimum sufficient core-gameplay coverage",
      oneTracePerTarget: true,
      targetContract: "one condition plus its direct expected outcome",
      mergeRule: "exact-same-condition-only",
      splitRule: "every independently replayable condition becomes its own target",
      reachabilityDifficultyIsNotADeletionReason: true,
      allowedDropReasonCodes: [...TARGET_DROP_REASON_CODES]
    },
    rawTargets,
    coreScope: proposal.coreScope,
    proposal: {
      keepTargetIds: proposal.keepTargetIds,
      dropCandidates: proposal.dropCandidates,
      simplificationCandidates: proposal.simplificationCandidates,
      sameTriggerMergeCandidates: proposal.sameTriggerMergeCandidates
    },
    audit,
    approvedDrops: proposal.dropCandidates
      .filter((item) => approvedDropIds.has(item.targetId))
      .map((item) => ({ ...item, target: targetById.get(item.targetId) })),
    restoredDrops: proposal.dropCandidates
      .filter((item) => !approvedDropIds.has(item.targetId))
      .map((item) => ({ ...item, target: targetById.get(item.targetId) })),
    approvedMerges: audit.mergeDecisions
      .filter((item) => item.decision === "approve_merge")
      .map((decision) => ({ ...mergeById.get(decision.mergeId), auditReason: decision.reason })),
    rejectedMerges: audit.mergeDecisions
      .filter((item) => item.decision === "reject")
      .map((decision) => ({ ...mergeById.get(decision.mergeId), auditReason: decision.reason })),
    approvedSimplifications: audit.simplificationDecisions
      .filter((item) => item.decision === "approve_simplification")
      .map((decision) => ({
        ...simplificationById.get(decision.simplificationId),
        auditReason: decision.reason
      })),
    rejectedSimplifications: audit.simplificationDecisions
      .filter((item) => item.decision === "reject")
      .map((decision) => ({
        ...simplificationById.get(decision.simplificationId),
        auditReason: decision.reason
      })),
    approvedSplits: audit.splitDecisions.map((item) => ({
      ...item,
      target: targetById.get(item.targetId)
    })),
    summary: {
      rawTargetCount: rawTargets.length,
      proposedDropCount: proposal.dropCandidates.length,
      approvedDropCount: approvedDropIds.size,
      restoredDropCount: proposal.dropCandidates.length - approvedDropIds.size,
      proposedMergeCount: proposal.sameTriggerMergeCandidates.length,
      approvedMergeCount: approvedMergeIds.size,
      rejectedMergeCount:
        proposal.sameTriggerMergeCandidates.length - approvedMergeIds.size,
      proposedSimplificationCount: proposal.simplificationCandidates.length,
      approvedSimplificationCount: approvedSimplificationIds.size,
      rejectedSimplificationCount:
        proposal.simplificationCandidates.length - approvedSimplificationIds.size,
      atomicTargetCount: audit.atomicTargetIds.length,
      splitTargetCount: approvedSplitIds.size,
      splitReplacementCount: audit.splitDecisions.reduce(
        (sum, item) => sum + item.replacements.length,
        0
      ),
      finalTargetCount: rebuilt.targets.length
    }
  };

  return {
    rawTargetPlan: normalizedRawPlan,
    targetPlan: rebuilt,
    targets: rebuilt.targets,
    targetPruning,
    calls,
    warnings: []
  };
}

export function validatePruningProposal(value, rawTargets) {
  assertObject(value, "target pruning proposal");
  if (value.version !== 2) throw new Error("target pruning proposal version must be 2");
  const rawIds = new Set(rawTargets.map((item) => item.targetId));
  const rawById = new Map(rawTargets.map((item) => [item.targetId, item.target]));
  const coreScopeValue = value.coreScope;
  assertObject(coreScopeValue, "target pruning proposal coreScope");
  const coreScope = {
    coreLoop: normalizeStringArray(coreScopeValue.coreLoop, "coreScope.coreLoop"),
    coreContent: normalizeStringArray(coreScopeValue.coreContent, "coreScope.coreContent"),
    majorStates: normalizeStringArray(coreScopeValue.majorStates, "coreScope.majorStates")
  };

  if (!Array.isArray(value.dropCandidates)) {
    throw new Error("target pruning proposal dropCandidates must be an array");
  }
  const dropIds = new Set();
  const dropCandidates = value.dropCandidates.map((item, index) => {
    assertObject(item, `dropCandidates[${index}]`);
    const targetId = requiredString(item.targetId, `dropCandidates[${index}].targetId`);
    if (!rawIds.has(targetId)) {
      throw new Error(`dropCandidates[${index}] references unknown targetId ${targetId}`);
    }
    if (dropIds.has(targetId)) {
      throw new Error(`dropCandidates contains duplicate targetId ${targetId}`);
    }
    dropIds.add(targetId);
    const reasonCode = requiredString(
      item.reasonCode,
      `dropCandidates[${index}].reasonCode`
    );
    if (!DROP_REASON_CODES.has(reasonCode)) {
      throw new Error(`dropCandidates[${index}] uses unsupported reasonCode ${reasonCode}`);
    }
    return {
      targetId,
      reasonCode,
      reason: requiredString(item.reason, `dropCandidates[${index}].reason`)
    };
  });

  if (!Array.isArray(value.keepTargetIds)) {
    throw new Error("target pruning proposal keepTargetIds must be an array");
  }
  const keepTargetIds = value.keepTargetIds.map((item, index) => {
    const targetId = requiredString(item, `keepTargetIds[${index}]`);
    if (!rawIds.has(targetId)) {
      throw new Error(`keepTargetIds[${index}] references unknown targetId ${targetId}`);
    }
    if (dropIds.has(targetId)) {
      throw new Error(`${targetId} cannot be both retained and proposed for deletion`);
    }
    return targetId;
  });
  const keepIds = new Set(keepTargetIds);
  if (keepIds.size !== keepTargetIds.length) {
    throw new Error("keepTargetIds contains duplicate targetId values");
  }
  const scopedIds = new Set([...keepIds, ...dropIds]);
  const missingScopeIds = [...rawIds].filter((targetId) => !scopedIds.has(targetId));
  if (scopedIds.size !== rawIds.size || missingScopeIds.length > 0) {
    throw new Error(
      `proposal must explicitly retain or propose deletion for every raw target; missing ${missingScopeIds.join(", ") || "none"}`
    );
  }

  if (!Array.isArray(value.sameTriggerMergeCandidates)) {
    throw new Error("target pruning proposal sameTriggerMergeCandidates must be an array");
  }
  const mergedTargetIds = new Set();
  const sameTriggerMergeCandidates = value.sameTriggerMergeCandidates.map((item, index) => {
    assertObject(item, `sameTriggerMergeCandidates[${index}]`);
    if (!Array.isArray(item.targetIds) || item.targetIds.length < 2) {
      throw new Error(`sameTriggerMergeCandidates[${index}].targetIds must contain at least 2 ids`);
    }
    const localIds = new Set();
    const targetIds = item.targetIds.map((value, targetIndex) => {
      const targetId = requiredString(
        value,
        `sameTriggerMergeCandidates[${index}].targetIds[${targetIndex}]`
      );
      if (!rawIds.has(targetId)) {
        throw new Error(
          `sameTriggerMergeCandidates[${index}] references unknown targetId ${targetId}`
        );
      }
      if (localIds.has(targetId)) {
        throw new Error(`sameTriggerMergeCandidates[${index}] repeats ${targetId}`);
      }
      if (dropIds.has(targetId)) {
        throw new Error(`${targetId} cannot be both a drop candidate and a merge member`);
      }
      if (!keepIds.has(targetId)) {
        throw new Error(`${targetId} must be retained before it can be merged`);
      }
      if (mergedTargetIds.has(targetId)) {
        throw new Error(`${targetId} cannot appear in multiple merge candidates`);
      }
      localIds.add(targetId);
      mergedTargetIds.add(targetId);
      return targetId;
    });
    const sharedCondition = requiredString(
      item.sharedCondition,
      `sameTriggerMergeCandidates[${index}].sharedCondition`
    );
    const finalTarget = normalizeTargetDefinition(item.finalTarget, {
      label: `sameTriggerMergeCandidates[${index}].finalTarget`,
      allowLegacy: false
    }).value;
    const memberConditionKeys = new Set(
      targetIds.map((targetId) => targetConditionKey(rawById.get(targetId)))
    );
    if (memberConditionKeys.size !== 1) {
      throw new Error(
        `sameTriggerMergeCandidates[${index}] members do not have exactly the same condition`
      );
    }
    if (targetConditionKey(finalTarget) !== [...memberConditionKeys][0]) {
      throw new Error(
        `sameTriggerMergeCandidates[${index}].finalTarget must preserve the exact shared condition`
      );
    }
    if (targetConditionKey(finalTarget) !== targetConditionKey({
      condition: sharedCondition,
      expectedOutcome: finalTarget.expectedOutcome
    })) {
      throw new Error(
        `sameTriggerMergeCandidates[${index}].sharedCondition must equal finalTarget.condition`
      );
    }
    return {
      mergeId: `merge-${String(index + 1).padStart(3, "0")}`,
      targetIds,
      sharedCondition,
      finalTarget,
      reason: requiredString(item.reason, `sameTriggerMergeCandidates[${index}].reason`)
    };
  });

  if (!Array.isArray(value.simplificationCandidates)) {
    throw new Error("target pruning proposal simplificationCandidates must be an array");
  }
  const simplifiedTargetIds = new Set();
  const simplificationCandidates = value.simplificationCandidates.map((item, index) => {
    assertObject(item, `simplificationCandidates[${index}]`);
    const targetId = requiredString(
      item.targetId,
      `simplificationCandidates[${index}].targetId`
    );
    if (!rawIds.has(targetId)) {
      throw new Error(`simplificationCandidates[${index}] references unknown targetId ${targetId}`);
    }
    if (!keepIds.has(targetId)) {
      throw new Error(`${targetId} must be retained before it can be simplified`);
    }
    if (mergedTargetIds.has(targetId)) {
      throw new Error(`${targetId} cannot be both a merge member and a simplification candidate`);
    }
    if (simplifiedTargetIds.has(targetId)) {
      throw new Error(`simplificationCandidates repeats ${targetId}`);
    }
    simplifiedTargetIds.add(targetId);
    const finalTarget = normalizeTargetDefinition(item.finalTarget, {
      label: `simplificationCandidates[${index}].finalTarget`,
      allowLegacy: false
    }).value;
    if (targetConditionKey(finalTarget) !== targetConditionKey(rawById.get(targetId))) {
      throw new Error(
        `simplificationCandidates[${index}].finalTarget must preserve the exact condition`
      );
    }
    if (
      finalTarget.expectedOutcome.toLocaleLowerCase() ===
      rawById.get(targetId).expectedOutcome.toLocaleLowerCase()
    ) {
      throw new Error(
        `simplificationCandidates[${index}].finalTarget must actually simplify expectedOutcome`
      );
    }
    return {
      simplificationId: `simplify-${String(index + 1).padStart(3, "0")}`,
      targetId,
      finalTarget,
      removedDetail: requiredString(
        item.removedDetail,
        `simplificationCandidates[${index}].removedDetail`
      ),
      reason: requiredString(item.reason, `simplificationCandidates[${index}].reason`)
    };
  });

  return {
    version: 2,
    coreScope,
    keepTargetIds,
    dropCandidates,
    simplificationCandidates,
    sameTriggerMergeCandidates
  };
}

export function validatePruningAudit(value, proposal, rawTargets) {
  assertObject(value, "target pruning audit");
  if (value.version !== 2) throw new Error("target pruning audit version must be 2");
  const expectedDropIds = new Set(proposal.dropCandidates.map((item) => item.targetId));
  const expectedMergeIds = new Set(
    proposal.sameTriggerMergeCandidates.map((item) => item.mergeId)
  );
  const expectedSimplificationIds = new Set(
    proposal.simplificationCandidates.map((item) => item.simplificationId)
  );
  const dropDecisions = validateDecisionArray({
    values: value.dropDecisions,
    field: "dropDecisions",
    idField: "targetId",
    expectedIds: expectedDropIds,
    allowedDecisions: DROP_DECISIONS
  });
  const mergeDecisions = validateDecisionArray({
    values: value.mergeDecisions,
    field: "mergeDecisions",
    idField: "mergeId",
    expectedIds: expectedMergeIds,
    allowedDecisions: MERGE_DECISIONS
  });
  const simplificationDecisions = validateDecisionArray({
    values: value.simplificationDecisions,
    field: "simplificationDecisions",
    idField: "simplificationId",
    expectedIds: expectedSimplificationIds,
    allowedDecisions: SIMPLIFY_DECISIONS
  });
  if (!Array.isArray(value.atomicTargetIds)) {
    throw new Error("target pruning audit atomicTargetIds must be an array");
  }
  const rawIds = new Set(rawTargets.map((item) => item.targetId));
  const atomicTargetIds = value.atomicTargetIds.map((item, index) => {
    const targetId = requiredString(item, `atomicTargetIds[${index}]`);
    if (!rawIds.has(targetId)) {
      throw new Error(`atomicTargetIds[${index}] references unknown targetId ${targetId}`);
    }
    return targetId;
  });
  if (new Set(atomicTargetIds).size !== atomicTargetIds.length) {
    throw new Error("atomicTargetIds contains duplicate targetId values");
  }
  if (!Array.isArray(value.splitDecisions)) {
    throw new Error("target pruning audit splitDecisions must be an array");
  }
  const splitIds = new Set();
  const splitDecisions = value.splitDecisions.map((item, index) => {
    assertObject(item, `splitDecisions[${index}]`);
    const targetId = requiredString(item.targetId, `splitDecisions[${index}].targetId`);
    if (!rawIds.has(targetId)) {
      throw new Error(`splitDecisions[${index}] references unknown targetId ${targetId}`);
    }
    if (splitIds.has(targetId)) {
      throw new Error(`splitDecisions contains duplicate targetId ${targetId}`);
    }
    splitIds.add(targetId);
    if (!Array.isArray(item.replacements) || item.replacements.length < 2) {
      throw new Error(`splitDecisions[${index}].replacements must contain at least 2 targets`);
    }
    const replacements = item.replacements.map((replacement, replacementIndex) =>
      normalizeTargetDefinition(replacement, {
        label: `splitDecisions[${index}].replacements[${replacementIndex}]`,
        allowLegacy: false
      }).value
    );
    const conditionKeys = replacements.map((replacement) =>
      targetConditionKey(replacement)
    );
    if (new Set(conditionKeys).size !== conditionKeys.length) {
      throw new Error(
        `splitDecisions[${index}] replacements must use distinct replay conditions`
      );
    }
    return {
      targetId,
      reason: requiredString(item.reason, `splitDecisions[${index}].reason`),
      replacements
    };
  });
  const classifiedIds = new Set([...atomicTargetIds, ...splitIds]);
  if (classifiedIds.size !== rawIds.size || [...rawIds].some((id) => !classifiedIds.has(id))) {
    const missing = [...rawIds].filter((id) => !classifiedIds.has(id));
    throw new Error(
      `atomicity audit must classify every raw target exactly once; missing ${missing.join(", ") || "none"}`
    );
  }
  const overlap = atomicTargetIds.filter((id) => splitIds.has(id));
  if (overlap.length > 0) {
    throw new Error(`atomicity audit classifies ${overlap.join(", ")} as both atomic and split`);
  }
  const approvedDropIds = new Set(
    dropDecisions
      .filter((item) => item.decision === "approve_drop")
      .map((item) => item.targetId)
  );
  const approvedMergeIds = new Set(
    mergeDecisions
      .filter((item) => item.decision === "approve_merge")
      .map((item) => item.mergeId)
  );
  const approvedMergeMemberIds = new Set(
    proposal.sameTriggerMergeCandidates
      .filter((item) => approvedMergeIds.has(item.mergeId))
      .flatMap((item) => item.targetIds)
  );
  const approvedSimplificationTargetIds = new Set(
    proposal.simplificationCandidates
      .filter((item) => simplificationDecisions.some(
        (decision) =>
          decision.simplificationId === item.simplificationId &&
          decision.decision === "approve_simplification"
      ))
      .map((item) => item.targetId)
  );
  const conflictingSplits = [...splitIds].filter(
    (id) =>
      approvedDropIds.has(id) ||
      approvedMergeMemberIds.has(id) ||
      approvedSimplificationTargetIds.has(id)
  );
  if (conflictingSplits.length > 0) {
    throw new Error(
      `split decisions conflict with approved drop, merge, or simplification operations: ${conflictingSplits.join(", ")}`
    );
  }
  return {
    version: 2,
    dropDecisions,
    mergeDecisions,
    simplificationDecisions,
    atomicTargetIds,
    splitDecisions
  };
}

export function rebuildTargetPlan({ rawTargetPlan, rawTargets, proposal, audit }) {
  const approvedDropIds = new Set(
    audit.dropDecisions
      .filter((item) => item.decision === "approve_drop")
      .map((item) => item.targetId)
  );
  const approvedMergeIds = new Set(
    audit.mergeDecisions
      .filter((item) => item.decision === "approve_merge")
      .map((item) => item.mergeId)
  );
  const approvedSimplificationIds = new Set(
    audit.simplificationDecisions
      .filter((item) => item.decision === "approve_simplification")
      .map((item) => item.simplificationId)
  );
  const approvedMerges = proposal.sameTriggerMergeCandidates.filter((item) =>
    approvedMergeIds.has(item.mergeId)
  );
  const splitByTargetId = new Map(
    audit.splitDecisions.map((item) => [item.targetId, item])
  );
  const simplificationByTargetId = new Map(
    proposal.simplificationCandidates
      .filter((item) => approvedSimplificationIds.has(item.simplificationId))
      .map((item) => [item.targetId, item.finalTarget])
  );
  const mergeByTargetId = new Map();
  const firstMergeMember = new Map();
  const rawIndexById = new Map(rawTargets.map((item, index) => [item.targetId, index]));
  for (const merge of approvedMerges) {
    const firstTargetId = [...merge.targetIds].sort(
      (left, right) => rawIndexById.get(left) - rawIndexById.get(right)
    )[0];
    firstMergeMember.set(merge.mergeId, firstTargetId);
    for (const targetId of merge.targetIds) mergeByTargetId.set(targetId, merge);
  }

  const targets = [];
  for (const item of rawTargets) {
    if (approvedDropIds.has(item.targetId)) continue;
    const merge = mergeByTargetId.get(item.targetId);
    if (!merge) {
      const split = splitByTargetId.get(item.targetId);
      if (split) targets.push(...split.replacements);
      else targets.push(simplificationByTargetId.get(item.targetId) || item.target);
      continue;
    }
    if (firstMergeMember.get(merge.mergeId) === item.targetId) {
      targets.push(merge.finalTarget);
    }
  }
  if (targets.length === 0) throw new Error("target pruning removed every target");
  return {
    version: TARGET_PLAN_VERSION,
    name: rawTargetPlan.name,
    description: rawTargetPlan.description,
    targets: assignTargetIds(targets)
  };
}

function buildProposalPrompt({ rawTargetPlan, rawTargets, formattedSource, requirements }) {
  return [
    "ROUND TYPE: MINIMUM-SUFFICIENT CORE COVERAGE PROPOSAL",
    "The raw targets below came from a completed high-recall discovery pass.",
    "Explicitly classify every raw target as retained or proposed for deletion; omission is invalid.",
    "Retain a target only when it adds distinct coverage of game identity, core interaction, core rules, major content, major states, progression, terminal behavior, or important player-facing feedback.",
    "Propose deletion for peripheral workflows, persistence details, duplicate input aliases, equivalent mirrored variants, low-value edge cases, and fine-grained presentation phases that add no distinct core coverage.",
    "Use simplificationCandidates when a retained condition is important but its expectedOutcome contains optional sounds, cosmetic phases, formatting, persistence, or other removable detail.",
    "Every final expectedOutcome must be directly visible in rendered gameplay video. Simplify mixed outcomes to their visible result and propose deletion when only hidden state, code execution, storage/log/data mutation, or audio remains.",
    "Every final expectedOutcome must use concrete visible evidence rather than vague degree/comparison language. Rewrite any essential quantity with an explicit visible baseline, observation interval, threshold, and tolerance; otherwise propose deletion.",
    "Never delete a core behavior because it is difficult, random, late, long, or checkpoint-dependent.",
    "Never merge targets with different inputs, directions, modes, thresholds, states, timing, entities, or random conditions.",
    proposalSchemaReminder(),
    "",
    "GAME NAME AND DESCRIPTION:",
    JSON.stringify({ name: rawTargetPlan.name, description: rawTargetPlan.description }, null, 2),
    ...(String(requirements).trim()
      ? ["", "ORIGINAL REQUIREMENTS:", String(requirements).trim()]
      : []),
    "",
    "RAW TARGETS WITH STABLE IDS:",
    JSON.stringify(rawTargets, null, 2),
    "",
    "FULL SOURCE SNAPSHOT:",
    String(formattedSource || "")
  ].join("\n");
}

function buildAuditPrompt({ proposal, rawTargets }) {
  return [
    "ROUND TYPE: INDEPENDENT PRUNING AUDIT",
    "Act as an independent reviewer of a minimum-sufficient benchmark specification. Re-check every deletion, simplification, and merge against the full source.",
    "Restore a deletion only when omission would erase distinct coverage of a core mechanic, major content item, major state, progression rule, terminal behavior, or defining feedback.",
    "Do not restore a target merely because it is observable or source-supported; peripheral and redundant source behavior should remain pruned.",
    "Reject any merge unless all members have demonstrably identical conditions; related feature area is not enough.",
    "Reject a simplification if it changes the condition or removes a result that defines core behavior; otherwise approve removal of optional detail.",
    "Reject every retained, merged, simplified, or replacement target whose expectedOutcome cannot be judged directly from rendered gameplay video.",
    "Reject vague degree/comparison wording. Require an explicit visible baseline, observation interval, threshold, and tolerance for any essential quantitative outcome.",
    "Then classify every raw target exactly once as atomic or split. Split whenever one target needs distinct replay actions or states.",
    "Approved drops, approved simplifications, and approved merge members must be listed as atomic, not split.",
    "Return exactly one decision for every candidate and a complete atomicity classification.",
    auditSchemaReminder(proposal),
    "",
    "PROGRAM-NORMALIZED PROPOSAL (mergeIds are authoritative):",
    JSON.stringify(proposal, null, 2),
    "",
    "RAW TARGET LOOKUP:",
    JSON.stringify(rawTargets, null, 2)
  ].join("\n");
}

function proposalSchemaReminder() {
  return [
    "Return exactly:",
    '{"version":2,"coreScope":{"coreLoop":["..."],"coreContent":["..."],"majorStates":["..."]},"keepTargetIds":["raw-001"],"dropCandidates":[{"targetId":"raw-002","reasonCode":"allowed_code","reason":"..."}],"simplificationCandidates":[{"targetId":"raw-003","finalTarget":{"condition":"exact original condition","expectedOutcome":"core result with optional details removed"},"removedDetail":"optional detail removed","reason":"..."}],"sameTriggerMergeCandidates":[{"targetIds":["raw-004","raw-005"],"sharedCondition":"exact condition copied from both targets","finalTarget":{"condition":"same exact condition","expectedOutcome":"all direct co-occurring core results"},"reason":"..."}]}.'
  ].join("\n");
}

function auditSchemaReminder(proposal) {
  return [
    "Return exactly:",
    '{"version":2,"dropDecisions":[{"targetId":"raw-002","decision":"approve_drop","reason":"..."}],"mergeDecisions":[{"mergeId":"merge-001","decision":"approve_merge","reason":"..."}],"simplificationDecisions":[{"simplificationId":"simplify-001","decision":"approve_simplification","reason":"..."}],"atomicTargetIds":["raw-001"],"splitDecisions":[{"targetId":"raw-004","reason":"contains independently replayable conditions","replacements":[{"condition":"first atomic condition","expectedOutcome":"its direct result"},{"condition":"second atomic condition","expectedOutcome":"its direct result"}]}]}.',
    "Allowed drop decisions: approve_drop, restore. Allowed merge decisions: approve_merge, reject.",
    "Allowed simplification decisions: approve_simplification, reject.",
    "atomicTargetIds and splitDecisions must classify every raw target exactly once.",
    "Every split requires at least two replacements with distinct conditions.",
    `Required drop ids: ${JSON.stringify(proposal.dropCandidates.map((item) => item.targetId))}`,
    `Required merge ids: ${JSON.stringify(
      proposal.sameTriggerMergeCandidates.map((item) => item.mergeId)
    )}`,
    `Required simplification ids: ${JSON.stringify(
      proposal.simplificationCandidates.map((item) => item.simplificationId)
    )}`
  ].join("\n");
}

async function requestValidatedOutput({
  profile,
  createCompletion,
  messages,
  stage,
  label,
  input,
  validate,
  correctionSchema,
  maxOutputAttempts,
  calls,
  onCall
}) {
  const attempts = clampAttempts(maxOutputAttempts);
  for (let attemptIndex = 0; attemptIndex < attempts; attemptIndex++) {
    const requestMessages = messages.map((message) => ({ ...message }));
    const response = await createCompletion(profile, requestMessages, label);
    let parsed = null;
    let output = null;
    let parseError = null;
    try {
      parsed = extractJsonObject(response.text, `${label} response`);
      output = validate(parsed);
    } catch (error) {
      parseError = error.message;
    }
    const call = {
      stage,
      attemptIndex,
      input: { ...input, messages: requestMessages },
      output: output || parsed,
      parseError,
      rawText: response.text,
      rawResponse: response.payload
    };
    calls.push(call);
    if (onCall) await onCall(call);
    messages.push({ role: "assistant", content: response.text });
    if (!parseError) return { output, call };
    if (attemptIndex + 1 >= attempts) {
      throw new Error(`${label} failed validation after ${attempts} attempt(s): ${parseError}`);
    }
    messages.push({
      role: "user",
      content: [
        "Your previous JSON response was rejected by the harness validator.",
        `VALIDATION ERROR: ${parseError}`,
        "Correct only the JSON contract. Preserve the minimum-sufficient coverage policy.",
        correctionSchema
      ].join("\n")
    });
  }
  throw new Error(`${label} did not return a valid response`);
}

function validateDecisionArray({
  values,
  field,
  idField,
  expectedIds,
  allowedDecisions
}) {
  if (!Array.isArray(values)) throw new Error(`target pruning audit ${field} must be an array`);
  const seen = new Set();
  const normalized = values.map((item, index) => {
    assertObject(item, `${field}[${index}]`);
    const id = requiredString(item[idField], `${field}[${index}].${idField}`);
    if (!expectedIds.has(id)) throw new Error(`${field}[${index}] references unknown ${idField} ${id}`);
    if (seen.has(id)) throw new Error(`${field} contains duplicate ${idField} ${id}`);
    seen.add(id);
    const decision = requiredString(item.decision, `${field}[${index}].decision`);
    if (!allowedDecisions.has(decision)) {
      throw new Error(`${field}[${index}] uses unsupported decision ${decision}`);
    }
    return {
      [idField]: id,
      decision,
      reason: requiredString(item.reason, `${field}[${index}].reason`)
    };
  });
  const missing = [...expectedIds].filter((id) => !seen.has(id));
  if (missing.length > 0) {
    throw new Error(`${field} is missing decision(s) for ${missing.join(", ")}`);
  }
  return normalized;
}

function normalizeRawTargetPlan(value) {
  assertObject(value, "raw target plan");
  const name = requiredString(value.name, "raw target plan name");
  const description = optionalString(value.description);
  if (!Array.isArray(value.targets) || value.targets.length === 0) {
    throw new Error("raw target plan targets must be a non-empty array");
  }
  return {
    version: TARGET_PLAN_VERSION,
    name,
    description,
    targets: value.targets.map((target, index) =>
      normalizeTargetDefinition(target, {
        label: `raw target plan targets[${index}]`,
        allowLegacy: false
      }).value
    )
  };
}

function createRawTargetItems(targets) {
  const width = Math.max(3, String(targets.length).length);
  return targets.map((target, index) => ({
    targetId: `raw-${String(index + 1).padStart(width, "0")}`,
    target
  }));
}

function normalizeStringArray(value, field) {
  if (!Array.isArray(value)) throw new Error(`${field} must be an array`);
  return value.map((item, index) => requiredString(item, `${field}[${index}]`));
}

function assertObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
}

function requiredString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim().replace(/\s+/g, " ");
}

function optionalString(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

function clampAttempts(value) {
  const number = Number(value);
  if (!Number.isInteger(number)) return DEFAULT_OUTPUT_ATTEMPTS;
  return Math.min(10, Math.max(1, number));
}
