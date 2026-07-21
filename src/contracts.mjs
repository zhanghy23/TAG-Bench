const POINTER_TYPES = new Set([
  "pointer.move",
  "pointer.down",
  "pointer.up",
  "pointer.click"
]);
const KEY_TYPES = new Set(["key.down", "key.up", "key.press"]);
const OTHER_TYPES = new Set(["wheel", "wait", "marker"]);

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

export function validateTrace(trace) {
  if (!trace || typeof trace !== "object" || Array.isArray(trace)) {
    throw new Error("trace must be an object");
  }
  if (trace.version !== 1) throw new Error("trace.version must be 1");
  if (typeof trace.name !== "string" || !trace.name.trim()) throw new Error("trace.name is required");
  if (!Array.isArray(trace.events)) throw new Error("trace.events must be an array");
  if (!trace.viewport || !positive(trace.viewport.width) || !positive(trace.viewport.height)) {
    throw new Error("trace.viewport requires positive width and height");
  }
  const maxDuration = Number(trace.timing?.maxDurationMs || Infinity);
  const fps = Number(trace.timing?.fps || 60);
  let previousTime = -Infinity;
  const heldKeys = new Set();

  trace.events.forEach((event, index) => {
    if (!event || typeof event !== "object") throw new Error(`event ${index} must be an object`);
    const time = event.t != null ? Number(event.t) : Number(event.frame) * 1000 / fps;
    if (!Number.isFinite(time) || time < 0) throw new Error(`event ${index} has invalid time`);
    if (time < previousTime) throw new Error(`event ${index} is not sorted by time`);
    if (time > maxDuration) throw new Error(`event ${index} exceeds maxDurationMs`);
    previousTime = time;

    if (POINTER_TYPES.has(event.type)) {
      if (!Number.isFinite(Number(event.x)) || !Number.isFinite(Number(event.y))) {
        throw new Error(`event ${index} requires numeric x/y`);
      }
      validateCoordinateBounds(trace, event, index);
    } else if (KEY_TYPES.has(event.type)) {
      if (!event.key) throw new Error(`event ${index} requires key`);
      const key = String(event.key);
      if (event.type === "key.down") heldKeys.add(key);
      if (event.type === "key.up") {
        if (!heldKeys.has(key)) throw new Error(`event ${index} releases key ${key} before key.down`);
        heldKeys.delete(key);
      }
    } else if (!OTHER_TYPES.has(event.type)) {
      throw new Error(`event ${index} has unsupported type ${JSON.stringify(event.type)}`);
    }
  });
  if (heldKeys.size) throw new Error(`trace ends with held keys: ${[...heldKeys].join(", ")}`);
  return trace;
}

export function validateTraceSuite(suite) {
  if (!suite || typeof suite !== "object" || Array.isArray(suite)) {
    throw new Error("trace suite must be an object");
  }
  if (suite.version !== 2) throw new Error("trace suite.version must be 2");
  if (typeof suite.name !== "string" || !suite.name.trim()) {
    throw new Error("trace suite.name is required");
  }
  if (!Array.isArray(suite.traces) || suite.traces.length < 2 || suite.traces.length > 6) {
    throw new Error("trace suite.traces must contain 2..6 traces");
  }

  const names = new Set();
  let totalDurationMs = 0;
  for (const [index, trace] of suite.traces.entries()) {
    try {
      validateTrace(trace);
    } catch (error) {
      throw new Error(`trace suite item ${index}: ${error.message}`);
    }
    if (names.has(trace.name)) {
      throw new Error(`trace suite contains duplicate trace name ${JSON.stringify(trace.name)}`);
    }
    names.add(trace.name);
    if (typeof trace.purpose !== "string" || !trace.purpose.trim()) {
      throw new Error(`trace suite item ${index} requires purpose`);
    }
    if (!Array.isArray(trace.coverage) || !trace.coverage.length ||
        trace.coverage.some((item) => typeof item !== "string" || !item.trim())) {
      throw new Error(`trace suite item ${index} requires non-empty string coverage`);
    }
    if (!trace.events.length) {
      throw new Error(`trace suite item ${index} requires at least one event`);
    }
    const maxDurationMs = Number(trace.timing?.maxDurationMs);
    if (!Number.isFinite(maxDurationMs) || maxDurationMs <= 0 || maxDurationMs > 20000) {
      throw new Error(`trace suite item ${index} maxDurationMs must be in 1..20000`);
    }
    totalDurationMs += maxDurationMs;
  }
  if (totalDurationMs > 60000) {
    throw new Error(`trace suite total maxDurationMs ${totalDurationMs} exceeds 60000`);
  }
  return suite;
}

function validateCoordinateBounds(trace, event, index) {
  const coordinate = trace.coordinates || { space: "viewport" };
  const width = Number(coordinate.width || trace.viewport.width);
  const height = Number(coordinate.height || trace.viewport.height);
  const x = Number(event.x);
  const y = Number(event.y);
  if (Number.isFinite(width) && (x < 0 || x > width)) {
    throw new Error(`event ${index} x=${x} is outside 0..${width}`);
  }
  if (Number.isFinite(height) && (y < 0 || y > height)) {
    throw new Error(`event ${index} y=${y} is outside 0..${height}`);
  }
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

function positive(value) {
  return Number.isFinite(Number(value)) && Number(value) > 0;
}
