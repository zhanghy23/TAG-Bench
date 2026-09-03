import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createLlmProbeInstrumentationSession
} from "../src/llm-probe-instrumenter.mjs";

test("instruments single probes while preserving non-instrumented dispositions", async () => {
  const temp = await mkdtemp(join(tmpdir(), "llm-probe-dispositions-"));
  const sourceRoot = join(temp, "game");
  const outputRoot = join(temp, "instrumented");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  await writeFile(join(sourceRoot, "game.js"), "function activate() {\n  start();\n}\n", "utf8");
  let requestCount = 0;
  try {
    const session = await createLlmProbeInstrumentationSession({
      profile: { maxSourceFileBytes: 10000 },
      sourceRoot,
      outputRoot,
      systemPrompt: "instrument probes",
      validateBuild: async () => {},
      createCompletion: async (_profile, messages) => {
        const requests = parseRequests(messages.at(-1).content);
        requestCount += requests.length;
        const request = requests[0];
        return completion({
          version: 1,
          edits: [{
            sourceFile: "game.js",
            siteKeys: [request.siteKey],
            probeIds: [request.probeId],
            currentExactSource: "start();",
            replacement: [
              "start();",
              `/* TRACE_PROBE_BEGIN ${request.probeId} */`,
              `Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("reached", ${JSON.stringify(request.probeId)});`,
              `/* TRACE_PROBE_END ${request.probeId} */`
            ].join("\n"),
            reason: "source probe"
          }]
        });
      }
    });
    const plans = [
      { ...reachedPlan("target-001", "source"), status: "single_probe" },
      {
        targetId: "target-002",
        traceName: "composite-required",
        purpose: "requires multiple source observations",
        status: "composite_required",
        reason: "one source location cannot prove the complete condition",
        implementationEvidence: []
      },
      {
        targetId: "target-003",
        traceName: "missing",
        purpose: "missing feature",
        status: "requirement_missing",
        reason: "not implemented",
        implementationEvidence: [],
        finalDecision: { requirementSatisfied: false }
      }
    ];
    const traces = plans.map((plan) => ({ name: plan.traceName, purpose: plan.purpose }));
    await session.instrumentBatch({
      batchIndex: 0,
      plans,
      traces,
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: "{}"
    });

    const report = session.report();
    assert.equal(requestCount, 1);
    assert.deepEqual(report.entries.map((entry) => entry.status), [
      "instrumented",
      "composite_required",
      "requirement_missing"
    ]);
    assert.equal(report.entries[1].probeId, null);
    assert.equal(report.entries[2].requirementSatisfied, false);
    assert.deepEqual(report.summary, {
      total: 3,
      instrumented: 1,
      composite_required: 1,
      requirement_missing: 1
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("does not send a composite-required plan to instrumentation", async () => {
  const temp = await mkdtemp(join(tmpdir(), "llm-composite-required-"));
  const sourceRoot = join(temp, "game");
  const outputRoot = join(temp, "instrumented");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  await writeFile(join(sourceRoot, "game.js"), "function run() {}\n", "utf8");
  try {
    const session = await createLlmProbeInstrumentationSession({
      profile: { maxSourceFileBytes: 10000 },
      sourceRoot,
      outputRoot,
      systemPrompt: "instrument probes",
      validateBuild: async () => {},
      createCompletion: async () => assert.fail("no instrumentation call is expected")
    });
    const plan = {
      targetId: "target-058",
      traceName: "same-enemy",
      purpose: "spawn and kill the same enemy",
      status: "composite_required",
      probeTemplate: null,
      anchor: null,
      assertion: null,
      reason: "the complete condition needs multiple observations"
    };
    await session.instrumentBatch({
      batchIndex: 0,
      plans: [plan],
      traces: [{ name: plan.traceName, purpose: plan.purpose }],
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: "{}"
    });

    const report = session.report();
    assert.equal(report.entries.length, 1);
    assert.equal(report.entries[0].status, "composite_required");
    assert.equal(report.entries[0].probeId, null);
    assert.equal(report.summary.composite_required, 1);
    const source = await readFile(join(outputRoot, "game.js"), "utf8");
    assert.doesNotMatch(source, /TRACE_PROBE_BEGIN/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("falls back unresolved edits to composite_required and preserves accepted edits", async () => {
  const temp = await mkdtemp(join(tmpdir(), "llm-probe-composite-fallback-"));
  const sourceRoot = join(temp, "game");
  const outputRoot = join(temp, "instrumented");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  await writeFile(
    join(sourceRoot, "game.js"),
    "function activate() {\n  first();\n  second();\n}\n",
    "utf8"
  );
  let callCount = 0;
  try {
    const session = await createLlmProbeInstrumentationSession({
      profile: { maxSourceFileBytes: 10000 },
      sourceRoot,
      outputRoot,
      systemPrompt: "instrument probes",
      validateBuild: async () => {},
      createCompletion: async (_profile, messages) => {
        callCount++;
        const requests = parseRequests(messages.at(-1).content);
        if (callCount === 1) {
          return completion({
            version: 1,
            edits: [reachedStatementEdit(requests[0], "first();", true)]
          });
        }
        return completion({ version: 1, edits: [] });
      }
    });
    const plans = [
      statementPlan({ targetId: "target-001", traceName: "first", exactSource: "first();" }),
      statementPlan({ targetId: "target-002", traceName: "second", exactSource: "second();" })
    ];

    await session.instrumentBatch({
      batchIndex: 0,
      plans,
      traces: plans.map((plan) => ({ name: plan.traceName, purpose: plan.purpose })),
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: "{}"
    });

    assert.equal(callCount, 3);
    const report = session.report();
    assert.deepEqual(report.summary, {
      total: 2,
      instrumented: 1,
      composite_required: 1
    });
    assert.deepEqual(report.entries.map((entry) => entry.status), [
      "instrumented",
      "composite_required"
    ]);
    assert.equal(report.entries[1].verificationMode, "composite_required");
    assert.equal(report.entries[1].probeId, null);
    assert.equal(report.entries[1].instrumentationFallback.from, "single_probe");
    assert.equal(report.entries[1].instrumentationFallback.attempts, 3);
    assert.equal(report.entries[1].instrumentationFallback.failedProbeId, "002:second");
    assert.match(report.entries[1].reason, /after 3 attempts/);
    assert.deepEqual(report.batches, [{
      batchIndex: 0,
      total: 2,
      instrumented: 1,
      skipped: 1
    }]);
    const source = await readFile(join(outputRoot, "game.js"), "utf8");
    assert.match(source, /TRACE_PROBE_BEGIN 001:first/);
    assert.doesNotMatch(source, /TRACE_PROBE_BEGIN 002:second/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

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
      acceptedProbeResponseText: JSON.stringify({ version: 6, probePlans: plans })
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

test("build-only mode accepts every applicable edit without marker validation", async () => {
  const temp = await mkdtemp(join(tmpdir(), "llm-probe-repair-"));
  const sourceRoot = join(temp, "game");
  const outputRoot = join(temp, "instrumented");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  await writeFile(
    join(sourceRoot, "game.js"),
    "function activate() {\n  first();\n  second();\n}\n",
    "utf8"
  );
  const modelMessages = [];
  const calls = [];
  const buildSources = [];
  try {
    const session = await createLlmProbeInstrumentationSession({
      profile: { maxSourceFileBytes: 10000 },
      sourceRoot,
      outputRoot,
      systemPrompt: "instrument probes",
      validateBuild: async ({ root }) => {
        buildSources.push(await readFile(join(root, "game.js"), "utf8"));
      },
      onCall: (call) => calls.push(call),
      createCompletion: async (_profile, messages) => {
        modelMessages.push(messages);
        const requests = parseRequests(messages.at(-1).content);
        if (modelMessages.length === 1) {
          assert.deepEqual(requests.map((request) => request.probeId), [
            "001:first",
            "002:second"
          ]);
          return completion({
            version: 1,
            edits: [
              reachedStatementEdit(requests[0], "first();", true),
              reachedStatementEdit(requests[1], "second();", false)
            ]
          });
        }
        assert.deepEqual(requests.map((request) => request.probeId), ["002:second"]);
        assert.match(messages.at(-1).content, /TRACE_PROBE_BEGIN 001:first/);
        assert.match(messages.at(-1).content, /authoritative and include every previously accepted edit/);
        return completion({
          version: 1,
          edits: [reachedStatementEdit(requests[0], "second();", true)]
        });
      }
    });
    const plans = [
      statementPlan({ targetId: "target-001", traceName: "first", exactSource: "first();" }),
      statementPlan({ targetId: "target-002", traceName: "second", exactSource: "second();" })
    ];
    await session.instrumentBatch({
      batchIndex: 0,
      plans,
      traces: plans.map((plan) => ({ name: plan.traceName, purpose: plan.purpose })),
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: "{}"
    });

    assert.equal(modelMessages.length, 1);
    assert.equal(calls[0].attemptIndex, 0);
    assert.equal(calls[0].validationError, null);
    assert.deepEqual(calls[0].acceptedProbeIds, ["001:first", "002:second"]);
    assert.deepEqual(calls[0].remainingProbeIds, []);
    assert.deepEqual(session.report().summary, { total: 2, instrumented: 2 });
    assert.equal(buildSources.length, 1);
    assert.match(buildSources[0], /TRACE_PROBE_BEGIN 001:first/);
    assert.doesNotMatch(buildSources[0], /TRACE_PROBE_BEGIN 002:second/);
    const source = await readFile(join(outputRoot, "game.js"), "utf8");
    assert.match(source, /TRACE_PROBE_BEGIN 001:first/);
    assert.doesNotMatch(source, /TRACE_PROBE_BEGIN 002:second/);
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

test("a later outer anchor accepts a trusted inner probe after formatting-only expansion", async () => {
  const temp = await mkdtemp(join(tmpdir(), "llm-probe-reformatted-nested-anchor-"));
  const sourceRoot = join(temp, "game");
  const outputRoot = join(temp, "instrumented");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  const compactOuter = [
    "if (overlap) {",
    "    if (damageTimer <= 0) { playDamage(); hero.life -= 7; shake(); }",
    "  }"
  ].join("\n");
  await writeFile(
    join(sourceRoot, "game.js"),
    `function update() {\n  ${compactOuter}\n}\n`,
    "utf8"
  );
  let callIndex = 0;
  const reformattedOuter = [
    "if (overlap) {",
    "    if (damageTimer <= 0) {",
    "      playDamage(); hero.life -= 7;",
    "      /* TRACE_PROBE_BEGIN 001:damage */",
    "      Reflect.get(globalThis, \"__HTML_GAME_EVAL_TRIGGER_PROBE__\")?.(\"reached\", \"001:damage\");",
    "      /* TRACE_PROBE_END 001:damage */",
    "      shake();",
    "    }",
    "  }"
  ].join("\n");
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
              currentExactSource: compactOuter,
              replacement: reformattedOuter,
              reason: "statement_after_reached"
            }]
          });
        }
        assert.deepEqual(request.anchorContextSites.map((site) => site.probeIds), [
          ["001:damage"]
        ]);
        return completion({
          version: 1,
          edits: [{
            sourceFile: "game.js",
            siteKeys: [request.siteKey],
            probeIds: [request.probeId],
            currentExactSource: reformattedOuter,
            replacement: reformattedOuter.replace(
              "if (overlap) {",
              [
                "if (overlap) {",
                "    /* TRACE_PROBE_BEGIN 002:overlap */",
                "    Reflect.get(globalThis, \"__HTML_GAME_EVAL_TRIGGER_PROBE__\")?.(\"reached\", \"002:overlap\");",
                "    /* TRACE_PROBE_END 002:overlap */"
              ].join("\n")
            ),
            reason: "branch_reached"
          }]
        });
      }
    });
    const inner = statementPlan({
      targetId: "target-001",
      traceName: "damage",
      exactSource: "hero.life -= 7;"
    });
    const outer = {
      ...statementPlan({
        targetId: "target-002",
        traceName: "overlap",
        exactSource: compactOuter
      }),
      probeTemplate: "branch_reached",
      anchor: {
        sourceFile: "game.js",
        symbol: "update",
        exactSource: compactOuter,
        spanKind: "branch"
      },
      capture: { mode: "branch_entry" }
    };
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
    assert.equal(callIndex, 2);
    assert.match(source, /TRACE_PROBE_BEGIN 001:damage/);
    assert.match(source, /TRACE_PROBE_BEGIN 002:overlap/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("build-only mode accepts game token changes when the build passes", async () => {
  const temp = await mkdtemp(join(tmpdir(), "llm-probe-preserve-game-code-"));
  const sourceRoot = join(temp, "game");
  const outputRoot = join(temp, "instrumented");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  await writeFile(join(sourceRoot, "game.js"), "let lives = 3;\nstart();\n", "utf8");
  let callIndex = 0;
  try {
    const session = await createLlmProbeInstrumentationSession({
      profile: { maxSourceFileBytes: 10000 },
      sourceRoot,
      outputRoot,
      systemPrompt: "instrument probes",
      validateBuild: async () => {},
      createCompletion: async (_profile, messages) => {
        const requestMessage = messages.find((message) =>
          message.role === "user" && message.content.includes("INSTRUMENTATION REQUESTS:\n")
        );
        const request = parseRequests(requestMessage.content)[0];
        callIndex++;
        const currentExactSource = "let lives = 3;\nstart();";
        const probeBlock = [
          `/* TRACE_PROBE_BEGIN ${request.probeId} */`,
          `Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("reached", ${JSON.stringify(request.probeId)});`,
          `/* TRACE_PROBE_END ${request.probeId} */`
        ].join("\n");
        return completion({
          version: 1,
          edits: [{
            sourceFile: "game.js",
            siteKeys: [request.siteKey],
            probeIds: [request.probeId],
            currentExactSource,
            replacement: `${callIndex === 1 ? "let lives = 2;" : "let lives = 3;"}\nstart();\n${probeBlock}`,
            reason: "statement_after_reached"
          }]
        });
      }
    });
    const plan = reachedPlan("target-001", "start");
    await session.instrumentBatch({
      batchIndex: 0,
      plans: [plan],
      traces: [{ name: plan.traceName, purpose: plan.purpose }],
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: "{}"
    });
    const source = await readFile(join(outputRoot, "game.js"), "utf8");
    assert.equal(callIndex, 1);
    assert.match(source, /let lives = 2;/);
    assert.doesNotMatch(source, /let lives = 3;/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("build-only mode accepts a function edit that changes its expression", async () => {
  const temp = await mkdtemp(join(tmpdir(), "llm-probe-arrow-expansion-"));
  const sourceRoot = join(temp, "game");
  const outputRoot = join(temp, "instrumented");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  const original = "function bind(menu) {\n  if(menu) menu.onclick = () => this.showMenu();\n}\n";
  await writeFile(join(sourceRoot, "game.js"), original, "utf8");
  let callIndex = 0;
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
        const requestMessage = messages.find((message) =>
          message.role === "user" && message.content.includes("INSTRUMENTATION REQUESTS:\n")
        );
        const request = parseRequests(requestMessage.content)[0];
        callIndex++;
        const invokedMethod = callIndex === 1 ? "startRun" : "showMenu";
        return completion({
          version: 1,
          edits: [{
            sourceFile: "game.js",
            siteKeys: [request.siteKey],
            probeIds: [request.probeId],
            currentExactSource: "if(menu) menu.onclick = () => this.showMenu();",
            replacement: [
              "if(menu) menu.onclick = () => {",
              `  /* TRACE_PROBE_BEGIN ${request.probeId} */`,
              `  Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("reached", ${JSON.stringify(request.probeId)});`,
              `  /* TRACE_PROBE_END ${request.probeId} */`,
              `  return this.${invokedMethod}();`,
              "};"
            ].join("\n"),
            reason: "function_reached"
          }]
        });
      }
    });
    const plan = {
      targetId: "target-001",
      traceName: "menu",
      purpose: "accept the menu action",
      status: "single_probe",
      probeTemplate: "function_reached",
      anchor: {
        sourceFile: "game.js",
        symbol: "bind",
        exactSource: "() => this.showMenu()",
        spanKind: "function"
      },
      capture: { mode: "function_entry" },
      assertion: { type: "reached", minimumCount: 1 }
    };
    await session.instrumentBatch({
      batchIndex: 0,
      plans: [plan],
      traces: [{ name: plan.traceName, purpose: plan.purpose }],
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: "{}"
    });

    assert.equal(callIndex, 1);
    assert.equal(calls[0].validationError, null);
    const source = await readFile(join(outputRoot, "game.js"), "utf8");
    assert.match(source, /return this\.startRun\(\);/);
    assert.doesNotMatch(source, /return this\.showMenu\(\);/);
    assert.equal((source.match(/TRACE_PROBE_BEGIN/g) || []).length, 1);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("a unique enclosing registration instruments only its intended repeated callback", async () => {
  const temp = await mkdtemp(join(tmpdir(), "llm-probe-enclosing-callback-"));
  const sourceRoot = join(temp, "game");
  const outputRoot = join(temp, "instrumented");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  const play = "this.button('play', () => this.startGame());";
  const again = "this.button('again', () => this.startGame());";
  await writeFile(
    join(sourceRoot, "game.js"),
    `function bind() {\n  ${play}\n  ${again}\n}\n`,
    "utf8"
  );
  try {
    const session = await createLlmProbeInstrumentationSession({
      profile: { maxSourceFileBytes: 10000 },
      sourceRoot,
      outputRoot,
      systemPrompt: "instrument probes",
      validateBuild: async () => {},
      createCompletion: async (_profile, messages) => {
        const request = parseRequests(messages.at(-1).content)[0];
        return completion({
          version: 1,
          edits: [{
            sourceFile: "game.js",
            siteKeys: [request.siteKey],
            probeIds: [request.probeId],
            currentExactSource: play,
            replacement: [
              "this.button('play', () => {",
              `  /* TRACE_PROBE_BEGIN ${request.probeId} */`,
              `  Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("reached", ${JSON.stringify(request.probeId)});`,
              `  /* TRACE_PROBE_END ${request.probeId} */`,
              "  return this.startGame();",
              "});"
            ].join("\n"),
            reason: "function_reached"
          }]
        });
      }
    });
    const plan = {
      targetId: "target-002",
      traceName: "play-activate",
      purpose: "activate the main-menu PLAY control",
      status: "single_probe",
      probeTemplate: "function_reached",
      triggerBoundary: { kind: "input_accepted" },
      anchor: {
        sourceFile: "game.js",
        symbol: "bind",
        exactSource: play,
        spanKind: "function"
      },
      capture: { mode: "function_entry" },
      assertion: { type: "reached", minimumCount: 1 }
    };
    await session.instrumentBatch({
      batchIndex: 0,
      plans: [plan],
      traces: [{ name: plan.traceName, purpose: plan.purpose }],
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: "{}"
    });

    const source = await readFile(join(outputRoot, "game.js"), "utf8");
    assert.match(source, /this\.button\('play', \(\) => \{/);
    assert.match(source, /TRACE_PROBE_BEGIN 001:play-activate/);
    assert.equal((source.match(/TRACE_PROBE_BEGIN/g) || []).length, 1);
    assert.match(source, /this\.button\('again', \(\) => this\.startGame\(\)\);/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("a later loop probe accepts a single-statement loop expanded by earlier probes", async () => {
  const temp = await mkdtemp(join(tmpdir(), "llm-probe-loop-expansion-"));
  const sourceRoot = join(temp, "game");
  const outputRoot = join(temp, "instrumented");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  const innerAnchor = "this.enemies.push(create());";
  const outerAnchor = `for(let i=0;i<count;i++) ${innerAnchor}`;
  await writeFile(
    join(sourceRoot, "game.js"),
    `function spawn(count) {\n  ${outerAnchor}\n}\n`,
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
        callIndex++;
        if (callIndex === 1) {
          const request = requests[0];
          return completion({
            version: 1,
            edits: [{
              sourceFile: "game.js",
              siteKeys: [request.siteKey],
              probeIds: [request.probeId],
              currentExactSource: outerAnchor,
              replacement: [
                "for(let i=0;i<count;i++){",
                `  ${innerAnchor}`,
                `  /* TRACE_PROBE_BEGIN ${request.probeId} */`,
                `  Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("reached", ${JSON.stringify(request.probeId)});`,
                `  /* TRACE_PROBE_END ${request.probeId} */`,
                "}"
              ].join("\n"),
              reason: "statement_after_reached"
            }]
          });
        }

        const currentExactSource = [
          "for(let i=0;i<count;i++){",
          `  ${innerAnchor}`,
          "  /* TRACE_PROBE_BEGIN 001:inner-loop */",
          "  Reflect.get(globalThis, \"__HTML_GAME_EVAL_TRIGGER_PROBE__\")?.(\"reached\", \"001:inner-loop\");",
          "  /* TRACE_PROBE_END 001:inner-loop */",
          "}"
        ].join("\n");
        if (callIndex === 2) {
          assert.equal(requests.length, 2);
          assert.equal(requests[0].siteKey, requests[1].siteKey);
          assert.deepEqual(requests[0].anchorContextSites.map((site) => site.probeIds), [
            ["001:inner-loop"]
          ]);
          assert.equal(
            requests[0].replacementContextSites.some(
              (site) => site.originalAnchor === outerAnchor
            ),
            false
          );
        } else {
          assert.equal(requests.length, 1);
          assert.deepEqual(
            requests[0].anchorContextSites.map((site) => site.probeIds),
            [
              ["001:inner-loop"],
              ["002:outer-a", "003:outer-b"]
            ]
          );
        }
        const stateBlocks = requests.map((request) => [
          `/* TRACE_PROBE_BEGIN ${request.probeId} */`,
          `Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("state", ${JSON.stringify(request.probeId)}, (this.enemies.length), "value");`,
          `/* TRACE_PROBE_END ${request.probeId} */`
        ].join("\n")).join("\n");
        const previousStateBlocks = callIndex === 3
          ? ["002:outer-a", "003:outer-b"].map((probeId) => [
              `/* TRACE_PROBE_BEGIN ${probeId} */`,
              `Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("state", ${JSON.stringify(probeId)}, (this.enemies.length), "value");`,
              `/* TRACE_PROBE_END ${probeId} */`
            ].join("\n")).join("\n")
          : "";
        const currentWithExistingState = previousStateBlocks
          ? `${currentExactSource}\n${previousStateBlocks}`
          : currentExactSource;
        return completion({
          version: 1,
          edits: [{
            sourceFile: "game.js",
            siteKeys: [requests[0].siteKey],
            probeIds: requests.map((request) => request.probeId),
            currentExactSource: currentWithExistingState,
            replacement: `${currentWithExistingState}\n${stateBlocks}`,
            reason: "statement_state_value"
          }]
        });
      }
    });

    const inner = statementPlan({
      targetId: "target-001",
      traceName: "inner-loop",
      exactSource: innerAnchor
    });
    const outerPlans = ["outer-a", "outer-b"].map((traceName, index) => ({
      targetId: `target-00${index + 2}`,
      traceName,
      purpose: `reach ${traceName}`,
      status: "single_probe",
      probeTemplate: "statement_state_value",
      anchor: {
        sourceFile: "game.js",
        symbol: "spawn",
        exactSource: outerAnchor,
        spanKind: "statement"
      },
      capture: { mode: "after_statement", expression: "this.enemies.length" },
      assertion: {
        type: "state_value",
        expression: "this.enemies.length",
        operator: ">=",
        expected: index + 1
      }
    }));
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
      plans: outerPlans,
      traces: outerPlans.map((plan) => ({ name: plan.traceName, purpose: plan.purpose })),
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: "{}"
    });
    const third = {
      ...outerPlans[0],
      targetId: "target-004",
      traceName: "outer-c",
      purpose: "reach outer-c",
      assertion: {
        ...outerPlans[0].assertion,
        expected: 3
      }
    };
    await session.instrumentBatch({
      batchIndex: 2,
      plans: [third],
      traces: [{ name: third.traceName, purpose: third.purpose }],
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: "{}"
    });

    const source = await readFile(join(outputRoot, "game.js"), "utf8");
    assert.equal(callIndex, 3);
    assert.equal((source.match(/TRACE_PROBE_BEGIN/g) || []).length, 4);
    assert.match(source, /for\(let i=0;i<count;i\+\+\)\{/);
    assert.match(source, /TRACE_PROBE_BEGIN 002:outer-a/);
    assert.match(source, /TRACE_PROBE_BEGIN 003:outer-b/);
    assert.match(source, /TRACE_PROBE_BEGIN 004:outer-c/);
    assert.deepEqual(session.report().summary, { total: 4, instrumented: 4 });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("resume restores completed batches from probe markers without calling the model", async () => {
  const temp = await mkdtemp(join(tmpdir(), "llm-probe-resume-"));
  const sourceRoot = join(temp, "game");
  const outputRoot = join(temp, "instrumented");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  await writeFile(
    join(sourceRoot, "game.js"),
    "function activate() {\n  start();\n}\n",
    "utf8"
  );
  const first = reachedPlan("target-001", "first");
  const firstTrace = { name: first.traceName, purpose: first.purpose };
  try {
    const initial = await createLlmProbeInstrumentationSession({
      profile: { maxSourceFileBytes: 10000 },
      sourceRoot,
      outputRoot,
      systemPrompt: "instrument probes",
      validateBuild: async () => {},
      createCompletion: async (_profile, messages) => {
        const request = parseRequests(messages.at(-1).content)[0];
        return completion({
          version: 1,
          edits: [{
            sourceFile: "game.js",
            siteKeys: [request.siteKey],
            probeIds: [request.probeId],
            currentExactSource: "start();",
            replacement: [
              "start();",
              `/* TRACE_PROBE_BEGIN ${request.probeId} */`,
              `Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("reached", ${JSON.stringify(request.probeId)});`,
              `/* TRACE_PROBE_END ${request.probeId} */`
            ].join("\n"),
            reason: "statement_after_reached"
          }]
        });
      }
    });
    await initial.instrumentBatch({
      batchIndex: 0,
      plans: [first],
      traces: [firstTrace],
      scenarios: [],
      probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
      acceptedProbeResponseText: "{}"
    });

    let modelCalls = 0;
    const resumed = await createLlmProbeInstrumentationSession({
      profile: { maxSourceFileBytes: 10000 },
      sourceRoot,
      outputRoot,
      resume: true,
      systemPrompt: "instrument probes",
      validateBuild: async () => {},
      createCompletion: async () => {
        modelCalls++;
        throw new Error("restoring a checkpoint must not call the model");
      }
    });
    const restored = await resumed.restoreBatch({
      batchIndex: 0,
      plans: [first],
      traces: [firstTrace]
    });
    assert.equal(restored.restored, true);
    assert.equal(modelCalls, 0);
    assert.deepEqual(resumed.report().summary, { total: 1, instrumented: 1 });

    const second = reachedPlan("target-002", "second");
    const incomplete = await resumed.restoreBatch({
      batchIndex: 1,
      plans: [second],
      traces: [{ name: second.traceName, purpose: second.purpose }]
    });
    assert.equal(incomplete.restored, false);
    assert.deepEqual(incomplete.missingProbeIds, ["002:second"]);
    assert.deepEqual(resumed.report().summary, { total: 1, instrumented: 1 });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("an existing site accepts a new probe block immediately before a closing brace", async () => {
  const temp = await mkdtemp(join(tmpdir(), "llm-probe-site-suffix-"));
  const sourceRoot = join(temp, "game");
  const outputRoot = join(temp, "instrumented");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(sourceRoot));
  const original = "function pause(){ this.screen='paused'; }";
  await writeFile(join(sourceRoot, "game.js"), `${original}\n`, "utf8");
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
        const firstBlock = [
          "  /* TRACE_PROBE_BEGIN 001:pause-first */",
          "  Reflect.get(globalThis, \"__HTML_GAME_EVAL_TRIGGER_PROBE__\")?.(\"reached\", \"001:pause-first\");",
          "  /* TRACE_PROBE_END 001:pause-first */"
        ].join("\n");
        const currentExactSource = callIndex === 1
          ? original
          : `function pause(){ this.screen='paused';\n${firstBlock} }`;
        const newBlock = [
          `  /* TRACE_PROBE_BEGIN ${request.probeId} */`,
          `  Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("reached", ${JSON.stringify(request.probeId)});`,
          `  /* TRACE_PROBE_END ${request.probeId} */`
        ].join("\n");
        return completion({
          version: 1,
          edits: [{
            sourceFile: "game.js",
            siteKeys: [request.siteKey],
            probeIds: [request.probeId],
            currentExactSource,
            replacement: callIndex === 1
              ? `function pause(){ this.screen='paused';\n${newBlock} }`
              : `function pause(){ this.screen='paused';\n${firstBlock}\n${newBlock} }`,
            reason: "statement_after_reached"
          }]
        });
      }
    });
    const plans = ["pause-first", "pause-second"].map((traceName, index) => ({
      ...statementPlan({
        targetId: `target-00${index + 1}`,
        traceName,
        exactSource: "this.screen='paused';"
      }),
      anchor: {
        sourceFile: "game.js",
        symbol: "pause",
        exactSource: "this.screen='paused';",
        spanKind: "statement"
      }
    }));
    for (const [batchIndex, plan] of plans.entries()) {
      await session.instrumentBatch({
        batchIndex,
        plans: [plan],
        traces: [{ name: plan.traceName, purpose: plan.purpose }],
        scenarios: [],
        probeMessages: [{ role: "system", content: "old" }, { role: "user", content: "plan" }],
        acceptedProbeResponseText: "{}"
      });
    }
    assert.equal(callIndex, 2);
    assert.deepEqual(session.report().summary, { total: 2, instrumented: 2 });
    const source = await readFile(join(outputRoot, "game.js"), "utf8");
    assert.match(source, /TRACE_PROBE_BEGIN 001:pause-first/);
    assert.match(source, /TRACE_PROBE_BEGIN 002:pause-second/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

function reachedPlan(targetId, traceName) {
  return {
    targetId,
    traceName,
    purpose: "enter activation state",
    status: "single_probe",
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
    status: "single_probe",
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

function reachedStatementEdit(request, currentExactSource, valid) {
  const runtimeCall =
    `Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("reached", ${JSON.stringify(request.probeId)});`;
  return {
    sourceFile: "game.js",
    siteKeys: [request.siteKey],
    probeIds: [request.probeId],
    currentExactSource,
    replacement: valid
      ? [
          currentExactSource,
          `/* TRACE_PROBE_BEGIN ${request.probeId} */`,
          runtimeCall,
          `/* TRACE_PROBE_END ${request.probeId} */`
        ].join("\n")
      : [currentExactSource, runtimeCall].join("\n"),
    reason: "statement_after_reached"
  };
}

function expressionPlan(targetId, traceName, expected) {
  return {
    targetId,
    traceName,
    purpose: "evaluate active state",
    status: "single_probe",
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
