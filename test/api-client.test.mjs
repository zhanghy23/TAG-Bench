import test from "node:test";
import assert from "node:assert/strict";
import { createChatCompletion } from "../src/api-client.mjs";

const profile = {
  baseUrl: "http://api.example.test/v1",
  apiKey: "test-key",
  model: "test-model",
  jsonMode: true,
  maxRetries: 2,
  retryBaseDelayMs: 0
};

test("retries a non-JSON 504 response", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) return new Response("<html>gateway timeout</html>", { status: 504 });
    return jsonResponse({
      choices: [{ message: { content: "{\"ok\":true}" } }]
    });
  };
  try {
    const result = await createChatCompletion(profile, [], "Retry Test");
    assert.equal(result.text, "{\"ok\":true}");
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("allows ten retries for retryable HTTP responses", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls <= 10) return new Response("<html>gateway timeout</html>", { status: 504 });
    return jsonResponse({
      choices: [{ message: { content: "{\"ok\":true}" } }]
    });
  };
  try {
    const result = await createChatCompletion(
      { ...profile, maxRetries: 10 },
      [],
      "Ten Retry Test"
    );
    assert.equal(result.text, "{\"ok\":true}");
    assert.equal(calls, 11);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not retry a deterministic 400 response", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return jsonResponse({ error: { message: "bad request" } }, 400);
  };
  try {
    await assert.rejects(
      createChatCompletion(profile, [], "No Retry Test"),
      /HTTP 400: bad request/
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("requests and combines an SSE streaming response", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.stream, true);
    const chunks = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: '{"ok":' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: "true}" } }] })}\n\n`,
      "data: [DONE]\n\n"
    ];
    return new Response(chunks.join(""), {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    });
  };
  try {
    const result = await createChatCompletion(
      { ...profile, stream: true },
      [],
      "Streaming Test"
    );
    assert.equal(result.text, '{"ok":true}');
    assert.equal(result.payload.stream, true);
    assert.equal(result.payload.chunks.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" }
  });
}
