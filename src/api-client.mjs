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

  const response = await fetch(`${profile.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${profile.apiKey}`
    },
    body: JSON.stringify(body)
  });

  const rawText = await response.text();
  let payload;
  try {
    payload = JSON.parse(rawText);
  } catch {
    throw new Error(`${label} returned non-JSON HTTP ${response.status}: ${rawText.slice(0, 300)}`);
  }
  if (!response.ok) {
    const message = payload?.error?.message || rawText.slice(0, 500);
    throw new Error(`${label} HTTP ${response.status}: ${message}`);
  }

  const content = payload?.choices?.[0]?.message?.content;
  const text = extractText(content);
  if (!text) throw new Error(`${label} response has no message content`);
  return { text, payload };
}

function extractText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((item) => item && (item.type === "text" || typeof item.text === "string"))
    .map((item) => item.text || "")
    .join("\n");
}
