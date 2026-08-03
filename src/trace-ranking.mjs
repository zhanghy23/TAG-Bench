const PASSIVE_EVENT_TYPES = new Set(["wait", "marker", "screenshot"]);

export const TRACE_EVENT_DIFFICULTY_WEIGHTS = Object.freeze({
  "pointer.move": 1,
  "pointer.down": 2,
  "pointer.up": 2,
  "pointer.click": 3,
  wheel: 2,
  "key.down": 2,
  "key.up": 2,
  "key.press": 3
});

export const TRACE_RANKING_WEIGHTS = Object.freeze({
  stateDepth: 4,
  interactionTypeDiversity: 2,
  unknownInteraction: 2
});

export function rankTraceSuite(suite) {
  validateSuiteAlignment(suite);
  const ranking = suite.traces
    .map((trace, originalIndex) => analyzeTraceDifficulty(trace, originalIndex))
    .sort(compareRankedTraces)
    .map((entry, index) => ({
      rank: index + 1,
      ...entry
    }));

  return {
    version: 1,
    suiteName: suite.name || null,
    strategy: "difficulty-desc,replay-duration-desc,original-index-asc",
    scoring: {
      eventDifficultyWeights: { ...TRACE_EVENT_DIFFICULTY_WEIGHTS },
      stateDepthWeight: TRACE_RANKING_WEIGHTS.stateDepth,
      interactionTypeDiversityWeight:
        TRACE_RANKING_WEIGHTS.interactionTypeDiversity,
      unknownInteractionWeight: TRACE_RANKING_WEIGHTS.unknownInteraction,
      formula:
        "actionComplexity + stateDepth*4 + distinctInteractionTypes*2"
    },
    summary: {
      total: ranking.length,
      hardestTrace: ranking[0]?.traceName || null,
      maximumDifficultyScore: ranking[0]?.difficultyScore || 0,
      longestReplayDurationMs: ranking.reduce(
        (maximum, item) => Math.max(maximum, item.replayDurationMs),
        0
      )
    },
    ranking
  };
}

export function analyzeTraceDifficulty(trace, originalIndex = 0) {
  validateTraceForRanking(trace, originalIndex);
  const fps = positiveNumber(trace.timing?.fps, 60);
  const events = trace.events
    .map((event, eventIndex) => normalizeEvent(event, eventIndex, fps))
    .sort((left, right) => left.t - right.t || left.originalEventIndex - right.originalEventIndex);
  const interactionEvents = events.filter(
    (event) => !PASSIVE_EVENT_TYPES.has(event.type)
  );
  const interactionTypes = new Set(interactionEvents.map((event) => event.type));
  const milestoneCount = events.filter((event) => event.type === "marker").length;
  const stateDepth = interactionEvents.length > 0 ? milestoneCount + 1 : 0;
  const actionComplexity = interactionEvents.reduce(
    (sum, event) =>
      sum +
      (TRACE_EVENT_DIFFICULTY_WEIGHTS[event.type] ??
        TRACE_RANKING_WEIGHTS.unknownInteraction),
    0
  );
  const replayDurationMs = calculateReplayDurationMs(trace, events);
  const difficultyScore =
    actionComplexity +
    stateDepth * TRACE_RANKING_WEIGHTS.stateDepth +
    interactionTypes.size * TRACE_RANKING_WEIGHTS.interactionTypeDiversity;

  return {
    originalIndex,
    originalTraceNumber: originalIndex + 1,
    traceName: trace.name,
    purpose: trace.purpose || "",
    difficultyScore,
    replayDurationMs,
    metrics: {
      eventCount: events.length,
      interactionCount: interactionEvents.length,
      actionComplexity,
      milestoneCount,
      stateDepth,
      distinctInteractionTypes: interactionTypes.size,
      interactionTypes: [...interactionTypes].sort(),
      startDelayMs: nonNegativeNumber(trace.target?.startDelayMs, 0),
      declaredMaxDurationMs: nonNegativeNumber(trace.timing?.maxDurationMs, 0)
    }
  };
}

function compareRankedTraces(left, right) {
  return (
    right.difficultyScore - left.difficultyScore ||
    right.replayDurationMs - left.replayDurationMs ||
    left.originalIndex - right.originalIndex
  );
}

function calculateReplayDurationMs(trace, events) {
  let elapsedMs = 0;
  for (const event of events) {
    elapsedMs = Math.max(elapsedMs, event.t);
    elapsedMs += eventDispatchDurationMs(event);
  }
  return nonNegativeNumber(trace.target?.startDelayMs, 0) + elapsedMs;
}

function eventDispatchDurationMs(event) {
  if (event.type === "pointer.move") {
    return nonNegativeNumber(event.durationMs, 0);
  }
  if (event.type === "pointer.click" || event.type === "key.press") {
    return nonNegativeNumber(event.durationMs, 35);
  }
  return 0;
}

function normalizeEvent(event, originalEventIndex, fps) {
  if (!event || typeof event !== "object") {
    throw new Error(`trace event ${originalEventIndex} must be an object`);
  }
  if (typeof event.type !== "string" || !event.type) {
    throw new Error(`trace event ${originalEventIndex} type is required`);
  }
  const time = event.t != null
    ? Number(event.t)
    : Number(event.frame) * 1000 / fps;
  if (!Number.isFinite(time) || time < 0) {
    throw new Error(`trace event ${originalEventIndex} has invalid time`);
  }
  return {
    ...event,
    t: time,
    originalEventIndex
  };
}

function validateSuiteAlignment(suite) {
  if (!Array.isArray(suite?.traces)) {
    throw new Error("trace suite must contain traces");
  }
  if (
    Array.isArray(suite.triggerSpecs) &&
    suite.triggerSpecs.length !== suite.traces.length
  ) {
    throw new Error("trace suite traces and triggerSpecs must have equal lengths");
  }
  for (const [index, trace] of suite.traces.entries()) {
    validateTraceForRanking(trace, index);
    const spec = suite.triggerSpecs?.[index];
    if (spec && spec.traceName !== trace.name) {
      throw new Error(`trigger spec ${index + 1} does not match trace ${trace.name}`);
    }
  }
}

function validateTraceForRanking(trace, index) {
  if (!trace || typeof trace !== "object") {
    throw new Error(`trace ${index + 1} must be an object`);
  }
  if (typeof trace.name !== "string" || !trace.name) {
    throw new Error(`trace ${index + 1} name is required`);
  }
  if (!Array.isArray(trace.events)) {
    throw new Error(`trace ${trace.name} must contain events`);
  }
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function nonNegativeNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}
