import { assertProfile } from "./config.mjs";

export async function createChatCompletion(profile, messages, label) {
  assertProfile(profile, label);
  const body = {
    model: profile.model,
    messages,
    temperature: Number(profile.temperature ?? 0),
    max_tokens: Number(profile.maxTokens || 6000)
  };
  if (profile.jsonMode !== false) {
    body.response_format = { type: "json_object" };
  }
  if (profile.stream === true) {
    body.stream = true;
  }

  const maxRetries = clampInteger(profile.maxRetries, 0, 50, 10);
  const retryBaseDelayMs = clampInteger(profile.retryBaseDelayMs, 0, 30000, 1500);
  const timeoutMs = clampInteger(profile.timeoutMs, 1000, 600000, 180000);
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(`${profile.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${profile.apiKey}`
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      if (attempt >= maxRetries) {
        throw new Error(`${label} request failed after ${attempt + 1} attempts: ${error.message}`);
      }
      await retryDelay(label, attempt, retryBaseDelayMs, error.message);
      continue;
    }

    const rawText = await response.text();
    if (response.ok && body.stream && isEventStream(response, rawText)) {
      const streamed = extractStreamCompletion(rawText);
      if (!streamed.text) throw new Error(`${label} streaming response has no message content`);
      return streamed;
    }
    let payload;
    try {
      payload = JSON.parse(rawText);
    } catch {
      if (isRetryableStatus(response.status) && attempt < maxRetries) {
        await retryDelay(label, attempt, retryBaseDelayMs, `HTTP ${response.status}`);
        continue;
      }
      throw new Error(`${label} returned non-JSON HTTP ${response.status}: ${rawText.slice(0, 300)}`);
    }
    if (!response.ok) {
      const message = payload?.error?.message || rawText.slice(0, 500);
      if (isRetryableStatus(response.status) && attempt < maxRetries) {
        await retryDelay(label, attempt, retryBaseDelayMs, `HTTP ${response.status}: ${message}`);
        continue;
      }
      throw new Error(`${label} HTTP ${response.status}: ${message}`);
    }

    const content = payload?.choices?.[0]?.message?.content;
    const text = extractText(content);
    if (!text) throw new Error(`${label} response has no message content`);
    return { text, payload };
  }
}

function isEventStream(response, rawText) {
  return response.headers.get("content-type")?.includes("text/event-stream") ||
    /^data:/m.test(rawText);
}

function extractStreamCompletion(rawText) {
  const chunks = [];
  const content = [];
  for (const event of rawText.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n")
      .trim();
    if (!data || data === "[DONE]") continue;
    let payload;
    try {
      payload = JSON.parse(data);
    } catch {
      throw new Error(`invalid streaming response chunk: ${data.slice(0, 200)}`);
    }
    chunks.push(payload);
    const choice = payload?.choices?.[0];
    const text = extractText(choice?.delta?.content ?? choice?.message?.content);
    if (text) content.push(text);
  }
  return {
    text: content.join(""),
    payload: { stream: true, chunks }
  };
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((item) => item && (item.type === "text" || typeof item.text === "string"))
    .map((item) => item.text || "")
    .join("\n");
}

function isRetryableStatus(status) {
  return status === 408 || status === 429 || status >= 500;
}

async function retryDelay(label, attempt, baseDelayMs, reason) {
  const delayMs = Math.min(baseDelayMs * 2 ** attempt, 30000);
  console.warn(
    `[${label}] ${reason}; retrying ${attempt + 1} in ${delayMs}ms`
  );
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
}

function clampInteger(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}
