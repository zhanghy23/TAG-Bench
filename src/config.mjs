import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const DEFAULT_CONFIG = {
  traceAgent: {
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "TRACE_AGENT_API_KEY",
    model: "seed-2.0-pro",
    temperature: 0.1,
    maxTokens: 12000,
    maxRetries: 30,
    retryBaseDelayMs: 1500,
    timeoutMs: 180000,
    maxSourceBytes: 614400,
    maxSourceFileBytes: 163840,
    stream: true,
    jsonMode: true
  },
  gameGenerator: {
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "GAME_GENERATOR_API_KEY",
    model: "",
    temperature: 0.2,
    maxTokens: 30000,
    maxRetries: 30,
    retryBaseDelayMs: 1500,
    timeoutMs: 600000,
    stream: true,
    jsonMode: true
  },
  judge: {
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "VLM_JUDGE_API_KEY",
    model: "",
    imageReviewModel: "gpt-5.6-sol",
    temperature: 0,
    maxTokens: 6000,
    maxRetries: 30,
    retryBaseDelayMs: 1500,
    timeoutMs: 180000,
    jsonMode: true,
    maxVideoBytes: 50 * 1024 * 1024,
    maxTargetsPerVideoCall: 12,
    maxTargetFrames: 48,
    maxTargetFrameBytes: 2_250_000,
    targetDenseFps: 30,
    targetTailFps: 10
  }
};

const ENV_OVERRIDES = {
  traceAgent: {
    baseUrl: "TRACE_AGENT_BASE_URL",
    model: "TRACE_AGENT_MODEL"
  },
  gameGenerator: {
    baseUrl: "GAME_GENERATOR_BASE_URL",
    model: "GAME_GENERATOR_MODEL"
  },
  judge: {
    baseUrl: "VLM_JUDGE_BASE_URL",
    model: "VLM_JUDGE_MODEL",
    imageReviewModel: "VLM_IMAGE_REVIEW_MODEL"
  }
};

export async function loadConfig(configPath) {
  let fileConfig = {};
  if (configPath) {
    fileConfig = JSON.parse(await readFile(resolve(configPath), "utf8"));
  }
  return {
    traceAgent: resolveProfile("traceAgent", fileConfig.traceAgent),
    gameGenerator: resolveProfile("gameGenerator", fileConfig.gameGenerator),
    judge: resolveProfile("judge", fileConfig.judge)
  };
}

function resolveProfile(name, supplied = {}) {
  const profile = { ...DEFAULT_CONFIG[name], ...supplied };
  for (const [field, envName] of Object.entries(ENV_OVERRIDES[name])) {
    if (process.env[envName]) profile[field] = process.env[envName];
  }
  const apiKeyEnv = profile.apiKeyEnv || DEFAULT_CONFIG[name].apiKeyEnv;
  profile.apiKey = process.env[apiKeyEnv] || profile.apiKey || "";
  profile.baseUrl = String(profile.baseUrl || "").replace(/\/+$/, "");
  return profile;
}

export function assertProfile(profile, label) {
  if (!profile.baseUrl) throw new Error(`${label} baseUrl is missing`);
  if (!profile.model) throw new Error(`${label} model is missing`);
  if (!profile.apiKey) {
    throw new Error(`${label} API key is missing; set ${profile.apiKeyEnv}`);
  }
}
