import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLlmProbeInstrumentationSession
} from "../src/llm-probe-instrumenter.mjs";

test("one source replacement keeps identical logical probes independently observable", async () => {
  const temp = await mkdtemp(join(tmpdir(), "llm-probe-identical-"));
  const sourceRoot = join(temp, "game");
  const outputRoot = join(temp, "instrumented");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  await writeFile(
    join(sourceRoot, "game.js"),
    "function activate() {\n  start();\n}\n",
    "utf8"
  );
  const responses = [];
  try {
    const session = await createLlmProbeInstrumentationSession({
      profile: { maxSourceFileBytes: 10000 },
      sourceRoot,
      outputRoot,
      systemPrompt: "instrument probes",
      validateBuild: async () => {},
      createCompletion: async (_profile, messages) => {
        const requests = parseRequests(messages.at(-1).content);
        responses.push(requests);
        const probeBlocks = requests.map(({ probeId }) => [
          `  /* TRACE_PROBE_BEGIN ${probeId} */`,
          `  Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("reached", ${JSON.stringify(probeId)});`,
          `  /* TRACE_PROBE_END ${probeId} */`
        ].join("\n")).join("\n");
        return completion({
          version: 1,
          edits: [
            {
              sourceFile: "game.js",
              siteKeys: [requests[0].siteKey],
              probeIds: requests.map((request) => request.probeId),
              currentExactSource: "function activate() {\n  start();\n}",
              replacement: `function activate() {\n  start();\n${probeBlocks}\n}`,
              reason: "statement_after_reached"
            }
          ]
        });
      }
    });
    const plans = [
      reachedPlan("target-001", "first"),
      reachedPlan("target-002", "second")
    ];
    const traces = plans.map((plan) => ({
      name: plan.traceName,
      purpose: plan.purpose
    }));
    await session.instrumentBatch({
      batchIndex: 0,
      plans,
      traces,
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: JSON.stringify({ version: 4, probePlans: plans })
    });

    const report = session.report();
    assert.deepEqual(report.summary, { total: 2, instrumented: 2 });
    assert.equal(report.sites.length, 1);
    assert.equal(new Set(report.entries.map((entry) => entry.probeId)).size, 2);
    assert.deepEqual(responses[0][0].identicalWithProbeIds, ["002:second"]);
    assert.deepEqual(responses[0][1].identicalWithProbeIds, ["001:first"]);
    const source = await readFile(join(outputRoot, "game.js"), "utf8");
    assert.equal((source.match(/function activate/g) || []).length, 1);
    assert.equal((source.match(/TRACE_PROBE_BEGIN/g) || []).length, 2);
    assert.match(source, /\?\.\("reached", "001:first"\)/);
    assert.match(source, /\?\.\("reached", "002:second"\)/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("a later colliding expression probe extends one wrapper instead of nesting it", async () => {
  const temp = await mkdtemp(join(tmpdir(), "llm-probe-expression-"));
  const sourceRoot = join(temp, "game");
  const outputRoot = join(temp, "instrumented");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  await writeFile(
    join(sourceRoot, "game.js"),
    "function active(x) {\n  return x > 0;\n}\n",
    "utf8"
  );
  let callIndex = 0;
  try {
    const session = await createLlmProbeInstrumentationSession({
      profile: { maxSourceFileBytes: 10000 },
      sourceRoot,
      outputRoot,
      systemPrompt: "instrument probes",
      validateBuild: async () => {},
      createCompletion: async (_profile, messages) => {
        const requests = parseRequests(messages.at(-1).content);
        const request = requests[0];
        callIndex++;
        if (callIndex === 1) {
          return completion({
            version: 1,
            edits: [{
              sourceFile: "game.js",
              siteKeys: [request.siteKey],
              probeIds: [request.probeId],
              currentExactSource: "x > 0",
              replacement: expressionWrapper([request.probeId]),
              reason: "expression_result"
            }]
          });
        }
        return completion({
          version: 1,
          edits: [{
            sourceFile: "game.js",
            siteKeys: [request.siteKey],
            probeIds: [request.probeId],
            currentExactSource: expressionWrapper(["001:positive"]),
            replacement: expressionWrapper(["001:positive", request.probeId]),
            reason: "expression_result"
          }]
        });
      }
    });
    const first = expressionPlan("target-001", "positive", true);
    const second = expressionPlan("target-002", "non-positive", false);
    await session.instrumentBatch({
      batchIndex: 0,
      plans: [first],
      traces: [{ name: first.traceName, purpose: first.purpose }],
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: "{}"
    });
    await session.instrumentBatch({
      batchIndex: 1,
      plans: [second],
      traces: [{ name: second.traceName, purpose: second.purpose }],
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: "{}"
    });

    const source = await readFile(join(outputRoot, "game.js"), "utf8");
    assert.equal(
      (source.match(/\(\(__htmlGameEvalValue\) =>/g) || []).length,
      1
    );
    assert.equal((source.match(/TRACE_PROBE_BEGIN/g) || []).length, 2);
    assert.deepEqual(session.report().summary, { total: 2, instrumented: 2 });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("a rejected patch is repaired in the same instrumentation conversation", async () => {
  const temp = await mkdtemp(join(tmpdir(), "llm-probe-repair-"));
  const sourceRoot = join(temp, "game");
  const outputRoot = join(temp, "instrumented");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  await writeFile(
    join(sourceRoot, "game.js"),
    "function activate() {\n  start();\n}\n",
    "utf8"
  );
  const modelMessages = [];
  const calls = [];
  try {
    const session = await createLlmProbeInstrumentationSession({
      profile: { maxSourceFileBytes: 10000 },
      sourceRoot,
      outputRoot,
      systemPrompt: "instrument probes",
      validateBuild: async () => {},
      onCall: (call) => calls.push(call),
      createCompletion: async (_profile, messages) => {
        modelMessages.push(messages);
        const request = parseRequests(messages[3].content)[0];
        const valid = modelMessages.length > 1;
        return completion({
          version: 1,
          edits: [{
            sourceFile: "game.js",
            siteKeys: [request.siteKey],
            probeIds: [request.probeId],
            currentExactSource: "start();",
            replacement: valid
              ? [
                  "start();",
                  `/* TRACE_PROBE_BEGIN ${request.probeId} */`,
                  `Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("reached", ${JSON.stringify(request.probeId)});`,
                  `/* TRACE_PROBE_END ${request.probeId} */`
                ].join("\n")
              : [
                  "start();",
                  `Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("reached", ${JSON.stringify(request.probeId)});`
                ].join("\n"),
            reason: "statement_after_reached"
          }]
        });
      }
    });
    const plan = reachedPlan("target-001", "repair");
    await session.instrumentBatch({
      batchIndex: 0,
      plans: [plan],
      traces: [{ name: plan.traceName, purpose: plan.purpose }],
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: "{}"
    });

    assert.equal(modelMessages.length, 2);
    assert.deepEqual(modelMessages[1].map((message) => message.role), [
      "system",
      "user",
      "assistant",
      "user",
      "assistant",
      "user"
    ]);
    assert.match(modelMessages[1].at(-1).content, /must have exactly one marker pair/);
    assert.equal(calls[0].attemptIndex, 0);
    assert.match(calls[0].validationError, /must have exactly one marker pair/);
    assert.equal(calls[1].attemptIndex, 1);
    assert.equal(calls[1].validationError, null);
    assert.deepEqual(session.report().summary, { total: 1, instrumented: 1 });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("a later outer anchor accepts trusted probes inserted inside its original text", async () => {
  const temp = await mkdtemp(join(tmpdir(), "llm-probe-nested-anchor-"));
  const sourceRoot = join(temp, "game");
  const outputRoot = join(temp, "instrumented");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  const originalFunction = [
    "function change() {",
    "  outer(() => {",
    "    inner();",
    "  });",
    "}",
    ""
  ].join("\n");
  await writeFile(join(sourceRoot, "game.js"), originalFunction, "utf8");
  let callIndex = 0;
  try {
    const session = await createLlmProbeInstrumentationSession({
      profile: { maxSourceFileBytes: 10000 },
      sourceRoot,
      outputRoot,
      systemPrompt: "instrument probes",
      validateBuild: async () => {},
      createCompletion: async (_profile, messages) => {
        const request = parseRequests(messages.at(-1).content)[0];
        callIndex++;
        if (callIndex === 1) {
          return completion({
            version: 1,
            edits: [{
              sourceFile: "game.js",
              siteKeys: [request.siteKey],
              probeIds: [request.probeId],
              currentExactSource: "inner();",
              replacement: [
                "inner();",
                `/* TRACE_PROBE_BEGIN ${request.probeId} */`,
                `Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("reached", ${JSON.stringify(request.probeId)});`,
                `/* TRACE_PROBE_END ${request.probeId} */`
              ].join("\n"),
              reason: "statement_after_reached"
            }]
          });
        }
        assert.deepEqual(request.anchorContextSites.map((site) => site.probeIds), [
          ["001:inner"]
        ]);
        const currentExactSource = [
          "function change() {",
          "  outer(() => {",
          "    inner();",
          "/* TRACE_PROBE_BEGIN 001:inner */",
          "Reflect.get(globalThis, \"__HTML_GAME_EVAL_TRIGGER_PROBE__\")?.(\"reached\", \"001:inner\");",
          "/* TRACE_PROBE_END 001:inner */",
          "  });",
          "}"
        ].join("\n");
        return completion({
          version: 1,
          edits: [{
            sourceFile: "game.js",
            siteKeys: [request.siteKey],
            probeIds: [request.probeId],
            currentExactSource,
            replacement: [
              currentExactSource.slice(0, -1),
              "  /* TRACE_PROBE_BEGIN 002:outer */",
              "  Reflect.get(globalThis, \"__HTML_GAME_EVAL_TRIGGER_PROBE__\")?.(\"reached\", \"002:outer\");",
              "  /* TRACE_PROBE_END 002:outer */",
              "}"
            ].join("\n"),
            reason: "statement_after_reached"
          }]
        });
      }
    });
    const inner = statementPlan({
      targetId: "target-001",
      traceName: "inner",
      exactSource: "inner();"
    });
    const outer = statementPlan({
      targetId: "target-002",
      traceName: "outer",
      exactSource: [
        "outer(() => {",
        "    inner();",
        "  });"
      ].join("\n")
    });
    await session.instrumentBatch({
      batchIndex: 0,
      plans: [inner],
      traces: [{ name: inner.traceName, purpose: inner.purpose }],
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: "{}"
    });
    await session.instrumentBatch({
      batchIndex: 1,
      plans: [outer],
      traces: [{ name: outer.traceName, purpose: outer.purpose }],
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: "{}"
    });

    const source = await readFile(join(outputRoot, "game.js"), "utf8");
    assert.equal((source.match(/TRACE_PROBE_BEGIN/g) || []).length, 2);
    assert.match(source, /TRACE_PROBE_BEGIN 001:inner/);
    assert.match(source, /TRACE_PROBE_BEGIN 002:outer/);
    assert.deepEqual(session.report().summary, { total: 2, instrumented: 2 });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

function reachedPlan(targetId, traceName) {
  return {
    targetId,
    traceName,
    purpose: "enter activation state",
    status: "source_grounded",
    probeTemplate: "statement_after_reached",
    anchor: {
      sourceFile: "game.js",
      symbol: "activate",
      exactSource: "start();",
      spanKind: "statement"
    },
    capture: { mode: "after_statement" },
    assertion: { type: "reached", minimumCount: 1 }
  };
}

function statementPlan({ targetId, traceName, exactSource }) {
  return {
    targetId,
    traceName,
    purpose: `reach ${traceName}`,
    status: "source_grounded",
    probeTemplate: "statement_after_reached",
    anchor: {
      sourceFile: "game.js",
      symbol: "change",
      exactSource,
      spanKind: "statement"
    },
    capture: { mode: "after_statement" },
    assertion: { type: "reached", minimumCount: 1 }
  };
}

function expressionPlan(targetId, traceName, expected) {
  return {
    targetId,
    traceName,
    purpose: "evaluate active state",
    status: "source_grounded",
    probeTemplate: "expression_result",
    anchor: {
      sourceFile: "game.js",
      symbol: "active",
      exactSource: "x > 0",
      spanKind: "expression"
    },
    capture: { mode: "wrap_expression" },
    assertion: { type: "expression_result", operator: "===", expected }
  };
}

function expressionWrapper(probeIds) {
  const calls = probeIds.map((probeId) => [
    `  /* TRACE_PROBE_BEGIN ${probeId} */`,
    `  Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("expression", ${JSON.stringify(probeId)}, __htmlGameEvalValue);`,
    `  /* TRACE_PROBE_END ${probeId} */`
  ].join("\n")).join("\n");
  return [
    "((__htmlGameEvalValue) => {",
    calls,
    "  return __htmlGameEvalValue;",
    "})(x > 0)"
  ].join("\n");
}

function parseRequests(prompt) {
  const start = prompt.indexOf("INSTRUMENTATION REQUESTS:\n") +
    "INSTRUMENTATION REQUESTS:\n".length;
  const end = prompt.indexOf("\n\nEXISTING SITES:", start);
  return JSON.parse(prompt.slice(start, end)).requests;
}

function completion(value) {
  const text = JSON.stringify(value);
  return { text, payload: { fixture: true, text } };
}
