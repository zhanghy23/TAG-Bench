export function extractJsonObject(text, label = "model response") {
  const trimmed = String(text || "").trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      try {
        return JSON.parse(fenced[1].trim());
      } catch {
        // Continue to balanced-object extraction.
      }
    }
    const objectText = firstBalancedObject(trimmed);
    if (objectText) {
      try {
        return JSON.parse(objectText);
      } catch {
        // Fall through to the concise error below.
      }
    }
  }
  throw new Error(`${label} does not contain one valid JSON object`);
}

function firstBalancedObject(text) {
  let start = -1;
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (char === "}" && depth > 0) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

export function validateJudgeResult(result, rubric) {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("judge result must be an object");
  }
  if (result.version !== 1) throw new Error("judge result.version must be 1");
  if (!new Set(["pass", "partial", "fail", "invalid"]).has(result.verdict)) {
    throw new Error("judge result has invalid verdict");
  }
  if (!Number.isFinite(Number(result.overallScore)) || result.overallScore < 0 || result.overallScore > 100) {
    throw new Error("judge overallScore must be in 0..100");
  }
  if (!Array.isArray(result.dimensions)) throw new Error("judge dimensions must be an array");

  const expected = new Map((rubric.dimensions || []).map((dimension) => [dimension.id, dimension]));
  const seen = new Set();
  for (const dimension of result.dimensions) {
    const rule = expected.get(dimension.id);
    if (!rule) throw new Error(`judge returned unknown dimension ${dimension.id}`);
    if (seen.has(dimension.id)) throw new Error(`judge returned duplicate dimension ${dimension.id}`);
    const score = Number(dimension.score);
    if (!Number.isFinite(score) || score < rule.min || score > rule.max) {
      throw new Error(`judge score for ${dimension.id} is outside ${rule.min}..${rule.max}`);
    }
    if (typeof dimension.evidence !== "string") {
      throw new Error(`judge evidence for ${dimension.id} must be a string`);
    }
    if (!Array.isArray(dimension.issues)) {
      throw new Error(`judge issues for ${dimension.id} must be an array`);
    }
    seen.add(dimension.id);
  }
  for (const id of expected.keys()) {
    if (!seen.has(id)) throw new Error(`judge omitted dimension ${id}`);
  }
  const totalWeight = [...expected.values()].reduce((sum, rule) => sum + Number(rule.weight || 0), 0);
  if (totalWeight <= 0) throw new Error("rubric dimension weights must sum to a positive number");
  const calculated = result.dimensions.reduce((sum, dimension) => {
    const rule = expected.get(dimension.id);
    const normalized = (Number(dimension.score) - Number(rule.min)) /
      (Number(rule.max) - Number(rule.min));
    return sum + normalized * Number(rule.weight || 0);
  }, 0) / totalWeight * 100;
  if (Math.abs(calculated - Number(result.overallScore)) > 0.11) {
    throw new Error(
      `judge overallScore=${result.overallScore} is inconsistent with weighted score=${calculated.toFixed(1)}`
    );
  }
  const confidence = Number(result.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new Error("judge confidence must be in 0..1");
  }
  for (const field of ["timelineEvidence", "blockingIssues", "insufficientEvidence"]) {
    if (!Array.isArray(result[field])) throw new Error(`judge ${field} must be an array`);
  }
  for (const [index, evidence] of result.timelineEvidence.entries()) {
    const start = Number(evidence?.startMs);
    const end = Number(evidence?.endMs);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) {
      throw new Error(`judge timelineEvidence ${index} has invalid time range`);
    }
    if (typeof evidence.observation !== "string" || !evidence.observation.trim()) {
      throw new Error(`judge timelineEvidence ${index} needs an observation`);
    }
  }
  if (typeof result.summary !== "string" || !result.summary.trim()) {
    throw new Error("judge summary is required");
  }
  return result;
}
