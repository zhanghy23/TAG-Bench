import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  continueLlmProbeInstrumentation
} from "../src/llm-probe-continuation.mjs";
import { normalizeProbePlanBatch } from "../src/trace-agent.mjs";

test("continues instrumentation from accepted two-stage probe conversations", async () => {
  const temp = await mkdtemp(join(tmpdir(), "probe-continuation-"));
  const prefix = join(temp, "trace-suite.json");
  const scenarios = Array.from({ length: 12 }, (_, index) => scenario(index));
  const traces = scenarios.map((item, index) => trace(item, index));
  const rawPlans = scenarios.map((item, index) =>
    rawPlan(item, traces[index], "statement_after_reached")
  );
  const firstNormalized = normalizeProbePlanBatch(
    { version: 6, probePlans: rawPlans.slice(0, 10) },
    scenarios.slice(0, 10),
    traces.slice(0, 10)
  );
  const secondNormalized = normalizeProbePlanBatch(
    { version: 6, probePlans: rawPlans.slice(10) },
    scenarios.slice(10),
    traces.slice(10)
  );
  assert.equal(firstNormalized.error, null);
  assert.equal(secondNormalized.error, null);
  const suite = {
    version: 2,
    name: "continuation fixture",
    probePlanVersion: 6,
    scenarios,
    traces,
    probePlans: [...firstNormalized.plans, ...secondNormalized.plans]
  };
  const savedMessages = conversationMessages();
  const invalidSecond = {
    version: 6,
    probePlans: [
      rawPlan(scenarios[10], traces[10], "statement_around_reached")
    ]
  };
  await writeArtifacts({
    prefix,
    suffix: "probe-plan-batch-01",
    messages: savedMessages,
    output: { version: 6, probePlans: rawPlans.slice(0, 10) },
    rawText: "accepted batch one"
  });
  await writeArtifacts({
    prefix,
    suffix: "probe-plan-batch-02",
    messages: savedMessages,
    output: invalidSecond,
    rawText: "rejected batch two"
  });
  await writeArtifacts({
    prefix,
    suffix: "probe-plan-batch-02-repair-01",
    messages: [
      ...savedMessages,
      { role: "assistant", content: "rejected batch two" },
      { role: "user", content: "repair it" }
    ],
    output: { version: 6, probePlans: rawPlans.slice(10) },
    rawText: "accepted repaired batch two"
  });

  const instrumentedBatches = [];
  let sessionOptions;
  try {
    const output = await continueLlmProbeInstrumentation({
      profile: { model: "fixture" },
      suite,
      conversationPrefix: prefix,
      sourceRoot: join(temp, "source"),
      outputRoot: join(temp, "instrumented"),
      createInstrumentationSession: async (options) => {
        sessionOptions = options;
        return {
          async instrumentBatch(batch) {
            instrumentedBatches.push(batch);
          },
          report() {
            return {
              version: 2,
              sourceRoot: options.sourceRoot,
              instrumentedRoot: options.outputRoot,
              summary: { total: 12, instrumented: 12 },
              entries: traces.map((item, index) => ({
                index,
                traceName: item.name,
                probeId: `${index + 1}:${item.name}`,
                status: "instrumented"
              }))
            };
          }
        };
      }
    });

    assert.match(sessionOptions.systemPrompt, /# Probe Instrumentation/);
    assert.equal(instrumentedBatches.length, 2);
    assert.equal(instrumentedBatches[0].acceptedProbeResponseText, "accepted batch one");
    assert.equal(
      instrumentedBatches[1].acceptedProbeResponseText,
      "accepted repaired batch two"
    );
    assert.equal(instrumentedBatches[0].plans.length, 10);
    assert.equal(instrumentedBatches[1].plans.length, 2);
    assert.deepEqual(
      output.instrumentation.continuation.resumedConversations.map(
        (item) => item.artifactSuffix
      ),
      ["probe-plan-batch-01", "probe-plan-batch-02-repair-01"]
    );
    assert.deepEqual(output.instrumentation.summary, {
      total: 12,
      instrumented: 12
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("rejects saved probe plans that do not match the completed suite", async () => {
  const temp = await mkdtemp(join(tmpdir(), "probe-continuation-mismatch-"));
  const prefix = join(temp, "trace-suite.json");
  const scenarios = [scenario(0)];
  const traces = [trace(scenarios[0], 0)];
  const accepted = rawPlan(scenarios[0], traces[0], "statement_after_reached");
  const normalized = normalizeProbePlanBatch(
    { version: 6, probePlans: [accepted] },
    scenarios,
    traces
  );
  const suite = {
    version: 2,
    probePlanVersion: 6,
    scenarios,
    traces,
    probePlans: normalized.plans
  };
  await writeArtifacts({
    prefix,
    suffix: "probe-plan-batch-01",
    messages: conversationMessages(),
    output: {
      version: 6,
      probePlans: [rawPlan(scenarios[0], traces[0], "function_reached")]
    },
    rawText: "wrong accepted text"
  });

  try {
    let sessionCreated = false;
    await assert.rejects(
      continueLlmProbeInstrumentation({
        profile: {},
        suite,
        conversationPrefix: prefix,
        sourceRoot: join(temp, "source"),
        outputRoot: join(temp, "instrumented"),
        createInstrumentationSession: async () => {
          sessionCreated = true;
          return {
            instrumentBatch: () => assert.fail("mismatched history must not be instrumented"),
            report: () => assert.fail("mismatched history must not produce a report")
          };
        }
      }),
      /no saved probe-plan response matches completed batch 01/
    );
    assert.equal(sessionCreated, false);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

function scenario(index) {
  const targetId = `target-${String(index + 1).padStart(3, "0")}`;
  return {
    targetId,
    originalTarget: `target ${index + 1}`,
    triggerState: { description: `state ${index + 1}` }
  };
}

function trace(item, index) {
  return {
    version: 1,
    name: `trace-${index + 1}`,
    purpose: `enter state ${index + 1}`,
    coverage: [item.targetId],
    events: []
  };
}

function rawPlan(item, traceItem, probeTemplate) {
  return {
    targetId: item.targetId,
    traceName: traceItem.name,
    purpose: traceItem.purpose,
    status: "single_probe",
    probeTemplate,
    triggerBoundary: {
      kind: "function_call",
      description: "step completes",
      whyThisProvesTrigger: "the trigger state was entered",
      excludedOutcomes: []
    },
    anchor: {
      sourceFile: "game.js",
      symbol: "run",
      exactSource: "step();"
    },
    assertionParameters: null,
    sourceEvidence: []
  };
}

function conversationMessages() {
  return [
    { role: "system", content: "probe planning skill" },
    { role: "user", content: "trace plus structured trigger condition probe request" }
  ];
}

async function writeArtifacts({ prefix, suffix, messages, output, rawText }) {
  await mkdir(join(prefix, ".."), { recursive: true });
  await Promise.all([
    writeFile(
      `${prefix}.${suffix}.input.json`,
      `${JSON.stringify({ messages }, null, 2)}\n`,
      "utf8"
    ),
    writeFile(`${prefix}.${suffix}.raw.txt`, rawText, "utf8"),
    writeFile(
      `${prefix}.${suffix}.output.json`,
      `${JSON.stringify(output, null, 2)}\n`,
      "utf8"
    )
  ]);
}
