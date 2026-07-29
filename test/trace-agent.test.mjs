import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunk, generateTargets, generateTrace } from "../src/trace-agent.mjs";

test("splits validation targets into sequential batches of five", () => {
  const targets = Array.from({ length: 12 }, (_, index) => `target-${index + 1}`);
  assert.deepEqual(chunk(targets), [
    targets.slice(0, 5),
    targets.slice(5, 10),
    targets.slice(10, 12)
  ]);
});

test("generates targets without entering trace or trigger generation", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "target-agent-source-"));
  const targetPlan = {
    name: "target-only fixture",
    targets: ["start the game", "complete one round"]
  };
  const inventory = {
    scannerRole: "fixture",
    categories: [],
    summary: {
      candidateCount: 2,
      categoryCounts: {}
    }
  };
  const plannerCall = {
    stage: "target-consolidation",
    input: {},
    output: targetPlan,
    parseError: null,
    rawText: JSON.stringify(targetPlan),
    rawResponse: { fixture: true }
  };
  await writeFile(
    join(sourceRoot, "index.html"),
    "<script>function startGame() {}</script><canvas></canvas>",
    "utf8"
  );

  try {
    const output = await generateTargets({
      profile: {
        maxSourceBytes: 10000,
        maxSourceFileBytes: 10000
      },
      sourceRoot,
      runtimeRoot: sourceRoot,
      determinismArtifactDir: join(sourceRoot, "determinism"),
      establishDeterminism: async ({ runtimeRoot, artifactDir }) => {
        assert.equal(runtimeRoot, sourceRoot);
        assert.equal(artifactDir, join(sourceRoot, "determinism"));
        return {
          report: {
            status: "passed",
            runtime: {
              fixedEpochMs: Date.UTC(2024, 0, 1),
              injectedApis: ["Math.random"]
            },
            initialProbe: { deterministic: true }
          },
          reportPath: join(sourceRoot, "determinism", "report.json"),
          runtime: {
            version: 1,
            strategy: "seeded-browser-runtime",
            probeSeed: "test-seed",
            fixedEpochMs: Date.UTC(2024, 0, 1),
            adapterInitScript: null
          }
        };
      },
      scanSource: () => inventory,
      planTargets: async ({ determinismSummary, inventory: suppliedInventory }) => {
        assert.equal(determinismSummary.probeDeterministic, true);
        assert.equal(suppliedInventory, inventory);
        return {
          targetPlan,
          targets: targetPlan.targets,
          calls: [plannerCall],
          warnings: [],
          report: {
            version: 1,
            categoryCallCount: 9,
            finalTargetCount: targetPlan.targets.length
          }
        };
      }
    });

    assert.deepEqual(output.targetPlan, targetPlan);
    assert.deepEqual(output.targets, targetPlan.targets);
    assert.equal(output.calls.length, 1);
    assert.equal(output.rawText, JSON.stringify(targetPlan));
    assert.equal("traceSuite" in output, false);
  } finally {
    await rm(sourceRoot, { recursive: true, force: true });
  }
});

test("generates traces and their trigger specs in sequential batches of five", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "trace-agent-source-"));
  const originalFetch = globalThis.fetch;
  const targets = Array.from({ length: 12 }, (_, index) => `validate target ${index + 1}`);
  const requests = [];
  const calls = [];
  const generatedTraceBatches = [];
  let traceBatchIndex = 0;
  let triggerBatchIndex = 0;
  await writeFile(
    join(sourceRoot, "index.html"),
    "<script>function fixtureHandler() {}</script><canvas></canvas>",
    "utf8"
  );
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    requests.push(request);
    const userPrompt = request.messages[1].content;
    let content;
    if (userPrompt.includes("GENERATED TRACE BATCH:")) {
      const traces = generatedTraceBatches[triggerBatchIndex++];
      content = JSON.stringify({
        version: 2,
        triggerSpecs: traces.map((trace) => ({
          traceName: trace.name,
          purpose: trace.purpose,
          status: "source_grounded",
          triggerBoundary: {
            kind: "function_call",
            description: "fixtureHandler is called",
            whyThisProvesTrigger: "the handler implements the fixture target",
            excludedOutcomes: []
          },
          anchor: {
            sourceFile: "index.html",
            symbol: "fixtureHandler",
            exactSource: "function fixtureHandler() {}",
            nodeType: "function",
            observationPoint: "entry"
          },
          probeAssertion: {
            type: "reached",
            minimumCount: 1
          },
          sourceEvidence: []
        }))
      });
    } else {
      const batchNumber = traceBatchIndex + 1;
      const traces = chunk(targets)[traceBatchIndex++].map((purpose, index) => ({
        version: 1,
        name: `batch-${batchNumber}-trace-${index + 1}`,
        purpose,
        events: []
      }));
      generatedTraceBatches.push(traces);
      content = JSON.stringify({
          version: 2,
          traces
        });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  };

  try {
    const output = await generateTrace({
      profile: {
        baseUrl: "http://api.example.test/v1",
        apiKey: "test-key",
        model: "test-model",
        stream: false,
        jsonMode: true,
        maxSourceBytes: 10000,
        maxSourceFileBytes: 10000
      },
      sourceRoot,
      establishDeterminism: async () => ({
        report: {
          status: "passed",
          runtime: {
            fixedEpochMs: Date.UTC(2024, 0, 1),
            injectedApis: ["Math.random"]
          },
          initialProbe: { deterministic: true }
        },
        runtime: {
          version: 1,
          strategy: "seeded-browser-runtime",
          probeSeed: "test-seed",
          fixedEpochMs: Date.UTC(2024, 0, 1),
          adapterInitScript: null
        }
      }),
      planTargets: async () => ({
        targetPlan: { name: "fixture suite", targets },
        targets,
        calls: [],
        warnings: [],
        report: {
          version: 1,
          finalTargetCount: targets.length
        }
      }),
      onCall: (call) => calls.push(call)
    });

    assert.equal(requests.length, 6);
    assert.equal(calls.length, 6);
    assert.deepEqual(
      calls
        .filter((call) => call.stage === "trace-batch")
        .map((call) => call.input.targets.length),
      [5, 5, 2]
    );
    assert.deepEqual(
      calls
        .filter((call) => call.stage === "trigger-batch")
        .map((call) => call.input.traces.length),
      [5, 5, 2]
    );
    assert.deepEqual(output.traceSuite.traces.map((trace) => trace.purpose), targets);
    assert.deepEqual(output.traceSuite.triggerSpecs.map((spec) => spec.purpose), targets);
    assert.equal(output.traceSuite.triggerSpecVersion, 2);
    assert.ok(
      output.traceSuite.triggerSpecs.every(
        (spec) =>
          spec.anchor.exactSource === "function fixtureHandler() {}" &&
          spec.probeAssertion.type === "reached"
      )
    );
    const triggerRequests = requests.filter((request) =>
      request.messages[1].content.includes("GENERATED TRACE BATCH:")
    );
    assert.equal(triggerRequests.length, 3);
    for (const request of triggerRequests) {
      assert.match(request.messages[1].content, /one verbatim contiguous source anchor/);
      assert.match(request.messages[1].content, /one structured probe assertion/);
      assert.match(request.messages[0].content, /anchor\.exactSource/);
      assert.match(request.messages[0].content, /downstream effects/);
    }
    for (const request of requests) {
      assert.equal(request.messages.length, 2);
      assert.match(request.messages[1].content, /SOURCE FILE: index\.html/);
      assert.match(request.messages[1].content, /DETERMINISTIC RUNTIME:/);
    }
  } finally {
    globalThis.fetch = originalFetch;
    await rm(sourceRoot, { recursive: true, force: true });
  }
});
