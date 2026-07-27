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
  playwright
}) {
  if (!Array.isArray(suite?.traces)) throw new Error("trace suite must contain traces");
  if (!Array.isArray(suite?.triggerSpecs)) {
    throw new Error("trace suite must contain triggerSpecs");
  }
  if (!Array.isArray(instrumentation?.entries)) {
    throw new Error("instrumentation report must contain entries");
  }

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
    for (const [index, trace] of suite.traces.entries()) {
      const browser = await browserApi.chromium.launch({
        headless: !headed,
        args: ["--autoplay-policy=no-user-gesture-required"]
      });
      try {
        const spec = suite.triggerSpecs[index];
        const instrumented = instrumentation.entries[index];
        const result = await verifyOneTrace({
          browser,
          trace: suite.determinism && !trace.determinism
            ? { ...trace, determinism: suite.determinism }
            : trace,
          spec,
          instrumented,
          index,
          url: targetUrl,
          outputDir: resolve(outputDir)
        });
        results.push(result);
        console.log(
          `[verify-triggers] ${String(index + 1).padStart(2, "0")}/${suite.traces.length} ` +
          `${result.status} ${trace.name}: ${result.reason}`
        );
      } finally {
        await browser.close();
      }
    }
  } finally {
    await closeStaticServer(server?.server);
  }

  return {
    version: 1,
    suiteName: suite.name,
    runtimeRoot: runtimeRoot ? resolve(runtimeRoot) : null,
    url: targetUrl,
    summary: summarize(results),
    results
  };
}

async function verifyOneTrace({
  browser,
  trace,
  spec,
  instrumented,
  index,
  url,
  outputDir
}) {
  const base = {
    index,
    traceName: trace?.name,
    purpose: trace?.purpose,
    probeId: instrumented?.probeId || null,
    assertion: spec?.probeAssertion || null
  };
  if (!spec || spec.traceName !== trace.name) {
    return { ...base, status: "failed", reason: "trigger spec does not match trace" };
  }
  if (!instrumented || instrumented.traceName !== trace.name) {
    return { ...base, status: "failed", reason: "instrumentation entry does not match trace" };
  }
  if (instrumented.status !== "instrumented") {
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
      targetProbeId: instrumented.probeId,
      assertion: spec.probeAssertion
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
    if (trace.target?.startDelayMs) {
      const startupTimeline = createTraceTimeline(page, trace);
      await startupTimeline.advanceBy(Number(trace.target.startDelayMs));
    }
    await replayEvents(page, trace, {
      timeline: createTraceTimeline(page, trace),
      outputDir,
      strict: true
    });

    const snapshot = await readTriggerProbeSnapshot(page);
    const record = snapshot.records[instrumented.probeId] || null;
    const evaluation = evaluateProbeAssertion(spec.probeAssertion, record);
    return {
      ...base,
      status: evaluation.passed ? "passed" : "failed",
      reason: evaluation.reason,
      evaluation,
      record,
      observedProbeIds: Object.keys(snapshot.records),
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
