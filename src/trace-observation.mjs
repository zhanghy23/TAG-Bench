export const MAX_TRACE_DURATION_MS = 60000;
export const TRIGGER_OBSERVATION_MARKER_LABEL =
  "trigger state observation window";

export function normalizeTraceObservation(trace, {
  fallbackDurationMs,
  required = true,
  appendWait = true
} = {}) {
  if (!trace || typeof trace !== "object" || Array.isArray(trace)) {
    throw new Error("trace must be an object");
  }
  if (!Array.isArray(trace.events)) {
    throw new Error("trace.events must be an array");
  }
  const configuredDuration = trace.timing?.postTriggerObservationMs ??
    fallbackDurationMs;
  const durationMs = normalizeObservationDuration(configuredDuration, {
    required
  });
  if (durationMs == null) return structuredClone(trace);

  const normalized = structuredClone(trace);
  normalized.timing = {
    ...(normalized.timing || {}),
    postTriggerObservationMs: durationMs
  };
  const observation = traceObservation(normalized, { required: true });
  const currentEndMs = traceTimelineEndMs(normalized, {
    includeObservation: false
  });
  if (appendWait && currentEndMs < observation.endTimeMs) {
    normalized.events.push({
      t: observation.endTimeMs,
      type: "wait"
    });
  }
  const replayEndMs = traceTimelineEndMs(normalized);
  const declaredMaximum = Number(normalized.timing.maxDurationMs || 0);
  if (declaredMaximum < 0 || !Number.isFinite(declaredMaximum)) {
    throw new Error("trace timing.maxDurationMs must be a finite non-negative number");
  }
  const maxDurationMs = Math.ceil(Math.max(declaredMaximum, replayEndMs));
  if (maxDurationMs > MAX_TRACE_DURATION_MS) {
    throw new Error(
      `trace including its observation window exceeds ${MAX_TRACE_DURATION_MS}ms`
    );
  }
  normalized.timing.maxDurationMs = maxDurationMs;
  return normalized;
}

export function traceObservation(trace, { required = false } = {}) {
  const durationMs = normalizeObservationDuration(
    trace?.timing?.postTriggerObservationMs,
    { required }
  );
  if (durationMs == null) return null;
  const events = Array.isArray(trace?.events) ? trace.events : [];
  const markers = events.filter(
    (event) =>
      event?.type === "marker" &&
      event?.label === TRIGGER_OBSERVATION_MARKER_LABEL
  );
  if (markers.length !== 1) {
    throw new Error(
      `trace with postTriggerObservationMs must contain exactly one ` +
      `${JSON.stringify(TRIGGER_OBSERVATION_MARKER_LABEL)} marker`
    );
  }
  const markerTimeMs = eventTimeMs(markers[0], trace, "trigger observation marker");
  const endTimeMs = markerTimeMs + durationMs;
  if (endTimeMs > MAX_TRACE_DURATION_MS) {
    throw new Error(
      `trigger observation ends at ${endTimeMs}ms, beyond ${MAX_TRACE_DURATION_MS}ms`
    );
  }
  return {
    durationMs,
    markerTimeMs,
    endTimeMs
  };
}

export function traceTimelineEndMs(trace, { includeObservation = true } = {}) {
  const events = (Array.isArray(trace?.events) ? trace.events : [])
    .map((event, index) => ({
      ...event,
      _index: index,
      _timeMs: eventTimeMs(event, trace, `trace event ${index}`)
    }))
    .sort((left, right) => left._timeMs - right._timeMs || left._index - right._index);
  let elapsedMs = 0;
  for (const event of events) {
    elapsedMs = Math.max(elapsedMs, event._timeMs);
    elapsedMs += eventDispatchDurationMs(event);
  }
  if (includeObservation) {
    const observation = traceObservation(trace);
    if (observation) elapsedMs = Math.max(elapsedMs, observation.endTimeMs);
  }
  return elapsedMs;
}

export function traceReplayDurationMs(trace) {
  const startDelayMs = finiteNonNegativeNumber(trace?.target?.startDelayMs, 0);
  return startDelayMs + traceTimelineEndMs(trace);
}

function normalizeObservationDuration(value, { required }) {
  if (value == null || value === "") {
    if (required) throw new Error("trace timing.postTriggerObservationMs is required");
    return null;
  }
  const durationMs = Number(value);
  if (!Number.isInteger(durationMs) || durationMs <= 0 ||
      durationMs > MAX_TRACE_DURATION_MS) {
    throw new Error(
      `trace timing.postTriggerObservationMs must be an integer in ` +
      `1..${MAX_TRACE_DURATION_MS}`
    );
  }
  return durationMs;
}

function eventTimeMs(event, trace, label) {
  const fps = positiveNumber(trace?.timing?.fps, 60);
  const time = event?.t != null
    ? Number(event.t)
    : Number(event?.frame) * 1000 / fps;
  if (!Number.isFinite(time) || time < 0) {
    throw new Error(`${label} has an invalid time`);
  }
  return time;
}

function eventDispatchDurationMs(event) {
  if (event.type === "pointer.move") {
    return finiteNonNegativeNumber(event.durationMs, 0);
  }
  if (event.type === "pointer.click" || event.type === "key.press") {
    return finiteNonNegativeNumber(event.durationMs, 35);
  }
  return 0;
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function finiteNonNegativeNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}
