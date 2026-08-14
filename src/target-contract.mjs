export const TARGET_PLAN_VERSION = 2;

export function normalizeTargetDefinition(value, {
  label = "target",
  targetId = null,
  allowLegacy = true
} = {}) {
  if (typeof value === "string") {
    if (!allowLegacy) throw new Error(`${label} must use the structured target contract`);
    const targetText = requiredText(value, label);
    return {
      kind: "legacy",
      targetId: optionalTargetId(targetId),
      targetText,
      condition: null,
      expectedOutcome: null,
      value: targetText
    };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a target object`);
  }
  const normalizedTargetId = optionalTargetId(value.targetId || targetId);
  const condition = requiredText(value.condition, `${label}.condition`);
  const expectedOutcome = requiredText(
    value.expectedOutcome,
    `${label}.expectedOutcome`
  );
  const targetText = formatTargetText({ condition, expectedOutcome });
  return {
    kind: "structured",
    targetId: normalizedTargetId,
    targetText,
    condition,
    expectedOutcome,
    value: {
      ...(normalizedTargetId ? { targetId: normalizedTargetId } : {}),
      condition,
      expectedOutcome
    }
  };
}

export function normalizeTargetDefinitions(values, {
  allowLegacy = true,
  assignIds = false,
  idPrefix = "target",
  label = "targets"
} = {}) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`${label} must be a non-empty array`);
  }
  const width = Math.max(3, String(values.length).length);
  const ids = new Set();
  return values.map((value, index) => {
    const fallbackId = assignIds
      ? `${idPrefix}-${String(index + 1).padStart(width, "0")}`
      : null;
    const normalized = normalizeTargetDefinition(value, {
      label: `${label}[${index}]`,
      targetId: fallbackId,
      allowLegacy
    });
    if (normalized.targetId) {
      if (ids.has(normalized.targetId)) {
        throw new Error(`${label} contains duplicate targetId ${normalized.targetId}`);
      }
      ids.add(normalized.targetId);
    }
    return normalized;
  });
}

export function assignTargetIds(values, { idPrefix = "target" } = {}) {
  const normalized = normalizeTargetDefinitions(values, {
    allowLegacy: false,
    assignIds: false
  });
  const width = Math.max(3, String(normalized.length).length);
  return normalized.map((target, index) => ({
    targetId: `${idPrefix}-${String(index + 1).padStart(width, "0")}`,
    condition: target.condition,
    expectedOutcome: target.expectedOutcome
  }));
}

export function formatTargetText(value) {
  if (typeof value === "string") return requiredText(value, "target");
  const condition = requiredText(value?.condition, "target.condition");
  const expectedOutcome = requiredText(
    value?.expectedOutcome,
    "target.expectedOutcome"
  );
  return `Condition: ${condition} Expected outcome: ${expectedOutcome}`;
}

export function targetSemanticKey(value) {
  const normalized = normalizeTargetDefinition(value, { allowLegacy: true });
  return normalized.kind === "legacy"
    ? `legacy:${semanticText(normalized.targetText)}`
    : `structured:${semanticText(normalized.condition)}=>${semanticText(normalized.expectedOutcome)}`;
}

export function targetConditionKey(value) {
  const normalized = normalizeTargetDefinition(value, { allowLegacy: true });
  return normalized.kind === "legacy"
    ? `legacy:${semanticText(normalized.targetText)}`
    : semanticText(normalized.condition);
}

function requiredText(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim().replace(/\s+/g, " ");
}

function optionalTargetId(value) {
  if (value == null || value === "") return null;
  return requiredText(value, "targetId");
}

function semanticText(value) {
  return value.toLocaleLowerCase().replace(/\s+/g, " ").trim();
}
