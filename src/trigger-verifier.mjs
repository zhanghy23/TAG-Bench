import { isDeepStrictEqual } from "node:util";
import { resolve } from "node:path";
import {
  DEFAULT_DETERMINISM_SEED,
  DEFAULT_FIXED_EPOCH_MS,
  installDeterministicRuntime
} from "./deterministic-runtime.mjs";
import { prepareGameRoot } from "./game-preparer.mjs";
import {
  createTraceTimeline,
  focusElement,
  getRandomSeed,
  installReplayPointer,
  replayEvents,
  validateTrace
} from "./replayer.mjs";
import { closeStaticServer, startStaticServer } from "./static-server.mjs";
import {
  installTriggerProbeRuntime,
  readTriggerProbeSnapshot
} from "./trigger-probe-runtime.mjs";

export async function verifyTriggerSuite({
  suite,
  instrumentation,
  root,
  url,
  path = "/index.html",
  port = 0,
  autoBuild = true,
  headed = false,
  outputDir = process.cwd(),
  traceNumbers,
  captureTriggerScreenshots = false,
  playwright
}) {
  if (!Array.isArray(suite?.traces)) throw new Error("trace suite must contain traces");
  if (!Array.isArray(suite?.triggerSpecs)) {
    throw new Error("trace suite must contain triggerSpecs");
  }
  if (!Array.isArray(instrumentation?.entries)) {
    throw new Error("instrumentation report must contain entries");
  }
  const selectedTraces = selectTraceEntries(suite.traces, traceNumbers);
  const probeDefinitions = buildProbeDefinitions({ suite, instrumentation });

  let server;
  let runtimeRoot = root || instrumentation.instrumentedRoot;
  let targetUrl = url;
  if (!targetUrl) {
    if (!runtimeRoot) throw new Error("instrumented runtime root is required");
    const prepared = await prepareGameRoot({
      root: runtimeRoot,
      path,
      autoBuild
    });
    runtimeRoot = prepared.runtimeRoot;
    server = await startStaticServer(runtimeRoot, Number(port || 0));
    const urlPath = path.startsWith("/") ? path : `/${path}`;
    targetUrl = `${server.origin}${urlPath}`;
  }

  const browserApi = playwright || await import("playwright");
  const results = [];
  try {
    for (const { index, trace } of selectedTraces) {
      const browser = await browserApi.chromium.launch({
        headless: !headed,
        args: ["--autoplay-policy=no-user-gesture-required"]
      });
      try {
        const spec = suite.triggerSpecs[index];
        const instrumented = instrumentation.entries[index];
        const probePlan = suite.probePlans?.[index] || null;
        const visualFallback =
          probePlan?.status === "visual_fallback" ||
          instrumented?.status === "visual_fallback";
        const result = await verifyOneTrace({
          browser,
          trace: suite.determinism && !trace.determinism
            ? { ...trace, determinism: suite.determinism }
            : trace,
          spec,
          instrumented,
          probePlan,
          index,
          url: targetUrl,
          outputDir: resolve(outputDir),
          probeDefinitions,
          captureTriggerScreenshots:
            Boolean(captureTriggerScreenshots && visualFallback)
        });
        results.push(result);
        const probeProgress = result.probeSummary
          ? `; all probes ${result.probeSummary.passed}/${result.probeSummary.total} passed, ` +
            `${result.probeSummary.observed} observed`
          : "";
        console.log(
          `[verify-triggers] ${String(index + 1).padStart(2, "0")}/${suite.traces.length} ` +
          `${result.status} ${trace.name}: ${result.reason}${probeProgress}`
        );
      } finally {
        await browser.close();
      }
    }
  } finally {
    await closeStaticServer(server?.server);
  }

  const passedProbeIds = [
    ...new Set(results.flatMap((result) => result.passedProbeIds || []))
  ];
  const expectedProbeIds = probeDefinitions.map(
    (definition) => definition.probeId
  );
  const passedProbeIdSet = new Set(passedProbeIds);
  return {
    version: 1,
    suiteName: suite.name,
    selectedTraceNumbers: selectedTraces.map(({ index }) => index + 1),
    runtimeRoot: runtimeRoot ? resolve(runtimeRoot) : null,
    url: targetUrl,
    summary: summarize(results),
    probeCoverageSummary: {
      total: expectedProbeIds.length,
      passed: passedProbeIds.length,
      failed: expectedProbeIds.length - passedProbeIds.length
    },
    passedProbeIds,
    failedProbeIds: expectedProbeIds.filter(
      (probeId) => !passedProbeIdSet.has(probeId)
    ),
    results
  };
}

export async function verifyOneTrace({
  browser,
  trace,
  spec,
  instrumented,
  probePlan,
  index,
  url,
  outputDir,
  probeDefinitions,
  captureTriggerScreenshots = false
}) {
  const visualFallback =
    probePlan?.status === "visual_fallback" ||
    instrumented?.status === "visual_fallback";
  const targetId =
    probePlan?.targetId ||
    spec?.targetId ||
    trace?.coverage?.[0] ||
    null;
  const base = {
    index,
    traceName: trace?.name,
    purpose: trace?.purpose,
    probeId: visualFallback
      ? visualProbeIdFor(targetId)
      : instrumented?.probeId || null,
    assertion: visualFallback ? null : spec?.probeAssertion || null,
    verificationMode: visualFallback
      ? "visual_fallback"
      : instrumented?.verificationMode || spec?.probeDisposition || "single_probe"
  };
  if (!spec || spec.traceName !== trace.name) {
    return { ...base, status: "failed", reason: "trigger spec does not match trace" };
  }
  if (!instrumented || instrumented.traceName !== trace.name) {
    return { ...base, status: "failed", reason: "instrumentation entry does not match trace" };
  }
  if (!visualFallback && instrumented.status !== "instrumented") {
    return {
      ...base,
      status: "failed",
      reason: `probe was not instrumented: ${instrumented.reason || instrumented.status}`
    };
  }

  try {
    validateTrace(trace);
  } catch (error) {
    return { ...base, status: "failed", reason: `invalid trace: ${error.message}` };
  }

  const viewport = trace.viewport || {};
  const context = await browser.newContext({
    viewport: {
      width: Number(viewport.width || 1280),
      height: Number(viewport.height || 720)
    },
    deviceScaleFactor: Number(viewport.deviceScaleFactor || 1)
  });
  const runtimeErrors = [];
  let page;
  try {
    page = await context.newPage();
    page.on("pageerror", (error) => runtimeErrors.push(error.message));
    const randomSeed = getRandomSeed(trace) ??
      trace.determinism?.probeSeed ??
      DEFAULT_DETERMINISM_SEED;
    const fixedEpochMs = Number(
      trace.determinism?.fixedEpochMs ?? DEFAULT_FIXED_EPOCH_MS
    );
    await installDeterministicRuntime({
      context,
      page,
      seed: randomSeed,
      fixedEpochMs,
      adapterInitScript: trace.determinism?.adapterInitScript
    });
    await installTriggerProbeRuntime(context, {
      targetProbeId: visualFallback ? null : instrumented.probeId,
      assertion: visualFallback ? null : spec.probeAssertion,
      assertionsByProbeId: Object.fromEntries(
        (probeDefinitions || []).map((definition) => [
          definition.probeId,
          definition.assertion
        ])
      )
    });
    await page.goto(url, { waitUntil: trace.target?.waitUntil || "load" });

    if (trace.target?.readySelector) {
      await page.waitForSelector(trace.target.readySelector, {
        state: "visible",
        timeout: Number(trace.target.readyTimeoutMs || 15000)
      });
    }
    if (trace.target?.focusSelector) {
      await focusElement(page, trace.target.focusSelector);
    }
    if (captureTriggerScreenshots) {
      await installReplayPointer(page);
    }
    if (trace.target?.startDelayMs) {
      const startupTimeline = createTraceTimeline(page, trace);
      await startupTimeline.advanceBy(Number(trace.target.startDelayMs));
    }
    const triggerCapture = captureTriggerScreenshots
      ? traceWithTriggerScreenshots(trace, outputDir)
      : { trace, imagePaths: [] };
    await replayEvents(page, triggerCapture.trace, {
      timeline: createTraceTimeline(page, trace),
      outputDir,
      strict: true
    });

    const snapshot = await readTriggerProbeSnapshot(page);
    const record = visualFallback
      ? null
      : snapshot.records[instrumented.probeId] || null;
    const probeResults = evaluateProbeSnapshot(
      probeDefinitions || [{
        probeId: instrumented.probeId,
        traceIndex: index,
        traceNumber: index + 1,
        traceName: trace.name,
        purpose: trace.purpose,
        assertion: spec.probeAssertion
      }],
      snapshot.records
    );
    const ownProbe = visualFallback
      ? null
      : probeResults.find(
          (result) => result.probeId === instrumented.probeId
        );
    const evaluation = visualFallback
      ? {
          passed: false,
          reason: "visual trigger requires multimodal judgment"
        }
      : ownProbe?.evaluation ||
        evaluateProbeAssertion(spec.probeAssertion, record);
    const passedProbeIds = probeResults
      .filter((result) => result.status === "passed")
      .map((result) => result.probeId);
    const failedProbeIds = probeResults
      .filter((result) => result.status === "failed")
      .map((result) => result.probeId);
    return {
      ...base,
      status: visualFallback
        ? "failed"
        : evaluation.passed ? "passed" : "failed",
      reason: evaluation.reason,
      evaluation,
      record,
      observedProbeIds: Object.keys(snapshot.records),
      passedProbeIds,
      failedProbeIds,
      probeSummary: {
        total: probeResults.length,
        observed: probeResults.filter((result) => result.observed).length,
        passed: passedProbeIds.length,
        failed: failedProbeIds.length
      },
      probeResults,
      probeRecords: snapshot.records,
      triggerScreenshotPaths: triggerCapture.imagePaths,
      runtimeErrors
    };
  } catch (error) {
    return {
      ...base,
      status: "failed",
      reason: `replay error: ${error.message}`,
      runtimeErrors
    };
  } finally {
    await context.close();
  }
}

function traceWithTriggerScreenshots(trace, outputDir) {
  const events = structuredClone(trace.events || []);
  const markerIndex = events.findIndex(
    (event) =>
      event?.type === "marker" &&
      event?.label === "trigger state observation window"
  );
  if (markerIndex < 0) {
    throw new Error("visual trigger trace is missing its observation marker");
  }
  const marker = events[markerIndex];
  const markerTime = eventTimeMs(marker, trace);
  let actionIndex = -1;
  for (let index = markerIndex - 1; index >= 0; index--) {
    if (!["wait", "marker", "screenshot"].includes(events[index]?.type)) {
      actionIndex = index;
      break;
    }
  }
  const stem = `${String(trace.name || "trace")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "trace"}-visual-trigger`;
  const beforePath = resolve(outputDir, `${stem}-before.png`);
  const afterPath = resolve(outputDir, `${stem}-after.png`);
  if (actionIndex >= 0) {
    events.splice(actionIndex, 0, {
      t: eventTimeMs(events[actionIndex], trace),
      type: "screenshot",
      path: beforePath
    });
  }
  const shiftedMarkerIndex = events.findIndex(
    (event) => event === marker ||
      (event?.type === "marker" &&
       event?.label === "trigger state observation window")
  );
  events.splice(shiftedMarkerIndex + 1, 0, {
    t: markerTime,
    type: "screenshot",
    path: afterPath
  });
  return {
    trace: { ...trace, events },
    imagePaths: actionIndex >= 0 ? [beforePath, afterPath] : [afterPath]
  };
}

function eventTimeMs(event, trace) {
  if (event?.t != null) return Number(event.t);
  return Number(event?.frame) * 1000 / Number(trace?.timing?.fps || 60);
}

function visualProbeIdFor(targetId) {
  return targetId ? `visual:${targetId}` : null;
}

export function evaluateProbeSnapshot(probeDefinitions, records = {}) {
  return probeDefinitions.map((definition) => {
    const record = records[definition.probeId] || null;
    const evaluation = evaluateProbeAssertion(definition.assertion, record);
    return {
      probeId: definition.probeId,
      traceIndex: definition.traceIndex,
      traceNumber: definition.traceNumber,
      traceName: definition.traceName,
      purpose: definition.purpose,
      assertion: definition.assertion,
      observed: Boolean(record),
      status: evaluation.passed ? "passed" : "failed",
      evaluation
    };
  });
}

export function evaluateProbeAssertion(assertion, record) {
  if (!assertion?.type) {
    return { passed: false, reason: "probe assertion is missing" };
  }
  if (!record) {
    return { passed: false, reason: "probe was not reached" };
  }

  if (assertion.type === "reached") {
    const minimumCount = Number(assertion.minimumCount || 1);
    const passed = record.count >= minimumCount;
    return {
      passed,
      reason: passed
        ? `probe reached ${record.count} time(s)`
        : `probe reached ${record.count} time(s), expected at least ${minimumCount}`,
      actualCount: record.count,
      minimumCount
    };
  }

  if (assertion.type === "expression_result" || assertion.type === "state_value") {
    const expectedKind = assertion.type === "expression_result"
      ? "expression_result"
      : "state";
    const observations = (record.observations || []).filter(
      (item) =>
        item.kind === expectedKind &&
        (assertion.type !== "state_value" || item.phase === "value")
    );
    const online = matchingOnlineEvaluation(assertion, record);
    const matched = online
      ? online.matchedObservation
      : observations.find((item) =>
          compare(item.value, assertion.operator, assertion.expected)
        );
    const passed = online ? online.passed : Boolean(matched);
    const evaluatedCount = online ? online.evaluatedCount : observations.length;
    return {
      passed,
      reason: passed
        ? `observed value ${formatValue(matched.value)} satisfying ${assertion.operator} ${formatValue(assertion.expected)}`
        : `${evaluatedCount} observation(s), none satisfied ${assertion.operator} ${formatValue(assertion.expected)}`,
      matchedObservation: matched || null,
      evaluatedCount,
      observedValues: observations.map((item) => item.value),
      observationsTruncated: Boolean(record.observationsTruncated)
    };
  }

  if (assertion.type === "state_transition") {
    const observations = (record.observations || []).filter((item) => item.kind === "state");
    const transitions = [];
    for (let index = 0; index < observations.length - 1; index++) {
      const before = observations[index];
      const after = observations[index + 1];
      if (before.phase === "before" && after.phase === "after") {
        transitions.push({ before: before.value, after: after.value });
      }
    }
    const online = matchingOnlineEvaluation(assertion, record);
    const matched = online
      ? online.matchedTransition
      : transitions.find((transition) =>
          compareTransition(transition, assertion)
        );
    const passed = online ? online.passed : Boolean(matched);
    const evaluatedCount = online ? online.evaluatedCount : transitions.length;
    return {
      passed,
      reason: passed
        ? `observed state transition ${formatValue(matched.before)} -> ${formatValue(matched.after)}`
        : `${evaluatedCount} transition(s), none satisfied ${assertion.operator}`,
      matchedTransition: matched || null,
      evaluatedCount,
      transitions,
      observationsTruncated: Boolean(record.observationsTruncated)
    };
  }

  return {
    passed: false,
    reason: `unsupported probe assertion type ${JSON.stringify(assertion.type)}`
  };
}

function matchingOnlineEvaluation(assertion, record) {
  const evaluation = record?.assertionEvaluation;
  return evaluation?.type === assertion.type ? evaluation : null;
}

function compare(actual, operator, expected) {
  switch (operator) {
    case "===":
      return isDeepStrictEqual(actual, expected);
    case "!==":
      return !isDeepStrictEqual(actual, expected);
    case ">":
      return actual > expected;
    case ">=":
      return actual >= expected;
    case "<":
      return actual < expected;
    case "<=":
      return actual <= expected;
    default:
      return false;
  }
}

function compareTransition(transition, assertion) {
  switch (assertion.operator) {
    case "changed":
      return !isDeepStrictEqual(transition.before, transition.after);
    case "increased":
      return transition.after > transition.before;
    case "decreased":
      return transition.after < transition.before;
    default:
      return compare(transition.after, assertion.operator, assertion.expected);
  }
}

function formatValue(value) {
  return JSON.stringify(value);
}

function summarize(results) {
  const summary = { total: results.length, passed: 0, failed: 0 };
  for (const result of results) summary[result.status] += 1;
  return summary;
}

function selectTraceEntries(traces, traceNumbers) {
  if (traceNumbers == null) {
    return traces.map((trace, index) => ({ index, trace }));
  }
  if (!Array.isArray(traceNumbers) || traceNumbers.length === 0) {
    throw new Error("traceNumbers must contain at least one one-based trace number");
  }
  const seen = new Set();
  return traceNumbers.map((traceNumber) => {
    if (
      !Number.isInteger(traceNumber) ||
      traceNumber < 1 ||
      traceNumber > traces.length
    ) {
      throw new Error(
        `trace number ${JSON.stringify(traceNumber)} is outside 1-${traces.length}`
      );
    }
    if (seen.has(traceNumber)) {
      throw new Error(`trace number ${traceNumber} was requested more than once`);
    }
    seen.add(traceNumber);
    return { index: traceNumber - 1, trace: traces[traceNumber - 1] };
  });
}

export function buildProbeDefinitions({ suite, instrumentation }) {
  if (Array.isArray(suite.evaluationCatalog)) {
    const definitions = [];
    const probeIds = new Set();
    for (const [index, item] of suite.evaluationCatalog.entries()) {
      if (item?.verificationMode === "visual_fallback") continue;
      if (!item?.probeId || !item?.assertion) {
        throw new Error(
          "evaluation catalog item " + (index + 1) +
          " requires probeId and assertion"
        );
      }
      if (probeIds.has(item.probeId)) {
        throw new Error(
          "duplicate evaluation probe id " + JSON.stringify(item.probeId)
        );
      }
      probeIds.add(item.probeId);
      definitions.push({
        probeId: item.probeId,
        traceIndex: Number(item.originalTraceNumber || index + 1) - 1,
        traceNumber: Number(item.originalTraceNumber || index + 1),
        traceName: item.originalTraceName || null,
        purpose: item.purpose || "",
        assertion: item.assertion,
        verificationMode: item.verificationMode || "single_probe"
      });
    }
    return definitions;
  }
  const definitions = [];
  const probeIds = new Set();
  for (const [index, trace] of suite.traces.entries()) {
    const spec = suite.triggerSpecs[index];
    const entry = instrumentation.entries[index];
    if (
      !spec ||
      spec.traceName !== trace.name ||
      !spec.probeAssertion ||
      !entry ||
      entry.traceName !== trace.name ||
      entry.status !== "instrumented" ||
      !entry.probeId
    ) {
      continue;
    }
    if (probeIds.has(entry.probeId)) {
      throw new Error(`duplicate instrumented probe id ${JSON.stringify(entry.probeId)}`);
    }
    probeIds.add(entry.probeId);
    definitions.push({
      probeId: entry.probeId,
      traceIndex: index,
      traceNumber: index + 1,
      traceName: trace.name,
      purpose: trace.purpose,
      assertion: spec.probeAssertion,
      verificationMode:
        entry.verificationMode || spec.probeDisposition || "single_probe"
    });
  }
  return definitions;
}
