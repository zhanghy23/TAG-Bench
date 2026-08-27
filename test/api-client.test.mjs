import test from "node:test";
import assert from "node:assert/strict";
import { createChatCompletion } from "../src/api-client.mjs";

test("reassembles a router SSE JSON object split across data lines", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response([
    'data: {"choices":[{"delta":{"content',
    'data: ":\"hel\"}}]}',
    'data: {"choices":[{"delta":{"content":"lo"}}]}',
    'data: [DONE]',
    ""
  ].join("\n"), {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });

  try {
    const output = await createChatCompletion({
      baseUrl: "http://router.example.test/v1",
      apiKey: "test-key",
      model: "test-model",
      stream: true,
      jsonMode: false,
      timeoutMs: 1000,
      maxRetries: 0
    }, [{ role: "user", content: "hello" }], "fragmented stream");
    assert.equal(output.text, "hello");
    assert.equal(output.payload.chunks.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("retries the whole request when a router stream remains truncated", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(calls === 1
      ? 'data: {"choices":[{"delta":{"content":"\n'
      : [
          'data: {"choices":[{"delta":{"content":"ok"}}]}',
          'data: [DONE]',
          ""
        ].join("\n"), {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    });
  };

  try {
    const output = await createChatCompletion({
      baseUrl: "http://router.example.test/v1",
      apiKey: "test-key",
      model: "test-model",
      stream: true,
      jsonMode: false,
      timeoutMs: 1000,
      maxRetries: 1,
      retryBaseDelayMs: 0
    }, [{ role: "user", content: "hello" }], "truncated stream");
    assert.equal(output.text, "ok");
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("retries a syntactically valid stream that ends without a completion signal", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(calls === 1
      ? [
          'data: {"choices":[{"delta":{"content":"half"},"finish_reason":null}]}',
          ""
        ].join("\n")
      : [
          'data: {"choices":[{"delta":{"content":"complete"},"finish_reason":null}]}',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
          "data: [DONE]",
          ""
        ].join("\n"), {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    });
  };

  try {
    const output = await createChatCompletion({
      baseUrl: "http://router.example.test/v1",
      apiKey: "test-key",
      model: "test-model",
      stream: true,
      jsonMode: false,
      timeoutMs: 1000,
      maxRetries: 1,
      retryBaseDelayMs: 0
    }, [{ role: "user", content: "hello" }], "missing completion signal");
    assert.equal(output.text, "complete");
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("omits temperature when the profile leaves it undefined", async () => {
  const originalFetch = globalThis.fetch;
  let requestBody;
  globalThis.fetch = async (_url, options) => {
    requestBody = JSON.parse(options.body);
    return Response.json({
      choices: [{ message: { content: "ok" } }]
    });
  };

  try {
    const output = await createChatCompletion({
      baseUrl: "http://router.example.test/v1",
      apiKey: "test-key",
      model: "gpt-5.6-sol",
      temperature: undefined,
      jsonMode: false,
      timeoutMs: 1000,
      maxRetries: 0
    }, [{ role: "user", content: "hello" }], "default temperature");
    assert.equal(output.text, "ok");
    assert.equal(Object.hasOwn(requestBody, "temperature"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
