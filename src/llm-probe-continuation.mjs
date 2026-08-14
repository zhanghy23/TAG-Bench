import { isDeepStrictEqual } from "node:util";
import { readFile, readdir } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createLlmProbeInstrumentationSession
} from "./llm-probe-instrumenter.mjs";
import { normalizeProbePlanBatch } from "./trace-agent.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const INSTRUMENTATION_SKILL_PATH = resolve(
  HERE,
  "..",
  "skills",
  "probe-instrumentation",
  "SKILL.md"
);
const TRACE_BATCH_SIZE = 10;

export async function continueLlmProbeInstrumentation({
  profile,
  suite,
  conversationPrefix,
  sourceRoot,
  outputRoot,
  force = false,
  autoBuild = true,
  path = "/index.html",
  onCall,
  instrumentationValidateBuild,
  createInstrumentationSession = createLlmProbeInstrumentationSession
}) {
  validateSuite(suite);
  if (typeof conversationPrefix !== "string" || !conversationPrefix) {
    throw new Error("conversationPrefix is required");
  }
  const systemPrompt = await readFile(INSTRUMENTATION_SKILL_PATH, "utf8");
  const batches = alignedBatches(suite);
  const savedBatches = [];
  for (const batch of batches) {
    savedBatches.push(await loadAcceptedProbeConversation({
      conversationPrefix,
      batchIndex: batch.batchIndex,
      scenarios: batch.scenarios,
      traces: batch.traces,
      expectedPlans: batch.plans
    }));
  }
  const session = await createInstrumentationSession({
    profile,
    sourceRoot,
    outputRoot,
    force,
    autoBuild,
    path,
    systemPrompt,
    validateBuild: instrumentationValidateBuild,
    onCall
  });
  const resumedConversations = [];

  for (const [index, batch] of batches.entries()) {
    const saved = savedBatches[index];
    console.log(
      `[instrument-llm] batch ${batch.batchIndex + 1}/${batches.length}: ` +
      `continuing from ${saved.artifactSuffix}`
    );
    await session.instrumentBatch({
      batchIndex: batch.batchIndex,
      plans: batch.plans,
      traces: batch.traces,
      scenarios: batch.scenarios,
      probeMessages: saved.messages,
      acceptedProbeResponseText: saved.rawText
    });
    resumedConversations.push({
      batchIndex: batch.batchIndex,
      artifactSuffix: saved.artifactSuffix,
      attemptIndex: saved.attemptIndex,
      inputPath: saved.inputPath,
      rawPath: saved.rawPath,
      outputPath: saved.outputPath
    });
  }

  const instrumentation = session.report();
  if (instrumentation.entries.length !== suite.traces.length) {
    throw new Error(
      `LLM instrumentation completeness invariant failed: expected ${suite.traces.length} ` +
      `entry(s), received ${instrumentation.entries.length}`
    );
  }
  return {
    instrumentation: {
      ...instrumentation,
      continuation: {
        version: 1,
        conversationPrefix: resolve(conversationPrefix),
        resumedConversations
      }
    }
  };
}

async function loadAcceptedProbeConversation({
  conversationPrefix,
  batchIndex,
  scenarios,
  traces,
  expectedPlans
}) {
  const absolutePrefix = resolve(conversationPrefix);
  const directory = dirname(absolutePrefix);
  const prefixName = basename(absolutePrefix);
  const batch = String(batchIndex + 1).padStart(2, "0");
  const pattern = new RegExp(
    `^${escapeRegExp(prefixName)}\\.probe-plan-batch-${batch}` +
    `(?:-repair-(\\d+))?\\.input\\.json$`
  );
  const candidates = (await readdir(directory))
    .map((name) => {
      const match = name.match(pattern);
      if (!match) return null;
      return {
        inputName: name,
        attemptIndex: match[1] ? Number(match[1]) : 0,
        artifactSuffix: name.slice(
          `${prefixName}.`.length,
          -".input.json".length
        )
      };
    })
    .filter(Boolean)
    .sort((left, right) => right.attemptIndex - left.attemptIndex);
  if (candidates.length === 0) {
    throw new Error(
      `saved probe-plan conversation is missing for batch ${batch}: ` +
      `${absolutePrefix}.probe-plan-batch-${batch}.input.json`
    );
  }

  const rejectionReasons = [];
  for (const candidate of candidates) {
    const stem = resolve(directory, `${prefixName}.${candidate.artifactSuffix}`);
    const inputPath = `${stem}.input.json`;
    const rawPath = `${stem}.raw.txt`;
    const outputPath = `${stem}.output.json`;
    try {
      const [input, rawText, output] = await Promise.all([
        readJson(inputPath),
        readFile(rawPath, "utf8"),
        readJson(outputPath)
      ]);
      validateSavedMessages(input.messages, batch);
      const normalized = normalizeProbePlanBatch(output, scenarios, traces);
      if (normalized.error) {
        throw new Error(normalized.error);
      }
      if (!isDeepStrictEqual(normalized.plans, expectedPlans)) {
        throw new Error("normalized plans do not match the completed trace suite");
      }
      return {
        ...candidate,
        messages: input.messages,
        rawText,
        inputPath,
        rawPath,
        outputPath
      };
    } catch (error) {
      rejectionReasons.push(`${candidate.artifactSuffix}: ${error.message}`);
    }
  }
  throw new Error(
    `no saved probe-plan response matches completed batch ${batch}: ` +
    rejectionReasons.join("; ")
  );
}

function validateSavedMessages(messages, batch) {
  if (!Array.isArray(messages) || messages.length < 2) {
    throw new Error(`batch ${batch} saved input does not contain a probe-plan conversation`);
  }
  if (messages[0]?.role !== "system") {
    throw new Error(`batch ${batch} saved history must begin with a system message`);
  }
  if (messages[1]?.role !== "user") {
    throw new Error(`batch ${batch} saved history must include the probe-plan request`);
  }
  const tailRoles = messages.slice(2).map((message) => message?.role);
  for (let index = 0; index < tailRoles.length; index += 2) {
    if (tailRoles[index] !== "assistant" || tailRoles[index + 1] !== "user") {
      throw new Error(
        `batch ${batch} saved probe-repair history is incomplete: ${JSON.stringify(tailRoles)}`
      );
    }
  }
}

function alignedBatches(suite) {
  const batches = [];
  for (let start = 0; start < suite.traces.length; start += TRACE_BATCH_SIZE) {
    batches.push({
      batchIndex: batches.length,
      scenarios: suite.scenarios.slice(start, start + TRACE_BATCH_SIZE),
      traces: suite.traces.slice(start, start + TRACE_BATCH_SIZE),
      plans: suite.probePlans.slice(start, start + TRACE_BATCH_SIZE)
    });
  }
  return batches;
}

function validateSuite(suite) {
  if (!suite || typeof suite !== "object" || Array.isArray(suite)) {
    throw new Error("trace suite must be an object");
  }
  if (
    !Array.isArray(suite.scenarios) ||
    !Array.isArray(suite.traces) ||
    !Array.isArray(suite.probePlans)
  ) {
    throw new Error("trace suite must contain scenarios, traces, and probePlans");
  }
  const count = suite.traces.length;
  if (count === 0) throw new Error("trace suite must contain at least one trace");
  if (suite.scenarios.length !== count || suite.probePlans.length !== count) {
    throw new Error(
      `trace suite alignment failed: scenarios=${suite.scenarios.length}, ` +
      `traces=${count}, probePlans=${suite.probePlans.length}`
    );
  }
  if (suite.probePlanVersion !== 6) {
    throw new Error(
      `trace suite probePlanVersion must be 6, received ${JSON.stringify(suite.probePlanVersion)}`
    );
  }
  for (const [index, trace] of suite.traces.entries()) {
    const scenario = suite.scenarios[index];
    const plan = suite.probePlans[index];
    if (
      plan?.targetId !== scenario?.targetId ||
      plan?.traceName !== trace?.name ||
      plan?.purpose !== trace?.purpose
    ) {
      throw new Error(`trace suite item ${index + 1} scenario/trace/probe plan is misaligned`);
    }
  }
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
