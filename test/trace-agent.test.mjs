import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chunk, generateTrace } from "../src/trace-agent.mjs";

test("splits validation targets into sequential batches of five", () => {
  const targets = Array.from({ length: 12 }, (_, index) => `target-${index + 1}`);
  assert.deepEqual(chunk(targets), [
    targets.slice(0, 5),
    targets.slice(5, 10),
    targets.slice(10, 12)
  ]);
});

test("plans targets once and generates traces in batches of five", async () => {
  const sourceRoot = await mkdtemp(join(tmpdir(), "trace-agent-source-"));
  const originalFetch = globalThis.fetch;
  const targets = Array.from({ length: 12 }, (_, index) => `validate target ${index + 1}`);
  const requests = [];
  const calls = [];
  await writeFile(join(sourceRoot, "index.html"), "<canvas></canvas>", "utf8");
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    requests.push(request);
    const callIndex = requests.length - 1;
    const content = callIndex === 0
      ? JSON.stringify({ name: "fixture suite", targets })
      : JSON.stringify({
          version: 2,
          traces: chunk(targets)[callIndex - 1].map((purpose, index) => ({
            version: 1,
            name: `batch-${callIndex}-trace-${index + 1}`,
            purpose,
            events: []
          }))
        });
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
      onCall: (call) => calls.push(call)
    });

    assert.equal(requests.length, 4);
    assert.equal(calls.length, 4);
    assert.deepEqual(calls.slice(1).map((call) => call.input.targets.length), [5, 5, 2]);
    assert.deepEqual(output.traceSuite.traces.map((trace) => trace.purpose), targets);
    for (const request of requests) {
      assert.match(request.messages[1].content, /SOURCE FILE: index\.html/);
    }
  } finally {
    globalThis.fetch = originalFetch;
    await rm(sourceRoot, { recursive: true, force: true });
  }
});
