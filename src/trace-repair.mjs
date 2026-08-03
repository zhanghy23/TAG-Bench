import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { createChatCompletion } from "./api-client.mjs";
import { extractJsonObject } from "./contracts.mjs";
import { writeJson, writeText } from "./files.mjs";
import { prepareGameRoot } from "./game-preparer.mjs";
import { replayTrace } from "./replay-stage.mjs";
import { validateTrace } from "./replayer.mjs";
import {
  collectSourceSnapshot,
  formatSourceSnapshot
} from "./source-context.mjs";
import { verifyTriggerSuite } from "./trigger-verifier.mjs";

const DEFAULT_MAX_ROUNDS = 3;
const MAX_REPAIR_ROUNDS = 5;
const MAX_TRACE_DURATION_MS = 60000;
const ALLOWED_MILESTONE_STATUSES = new Set([
  "pass",
  "fail",
  "uncertain",
  "not_checked"
]);
const ALLOWED_OUTCOMES = new Set(["complete", "repair", "blocked"]);

export async function repairFailedTraces({
  profile,
  sourceRoot,
  suite,
  verification,
  instrumentation,
  runtimeRoot,
  path = "/index.html",
  port = 0,
  autoBuild = true,
  outputDir,
  maxRounds = DEFAULT_MAX_ROUNDS,
  traceNumbers,
  createCompletion = createChatCompletion,
  executeRound
}) {
  assertRepairInputs({ suite, verification, instrumentation });
  const roundsLimit = boundedInteger(
    maxRounds,
    1,
    MAX_REPAIR_ROUNDS,
    DEFAULT_MAX_ROUNDS
  );
  const root = resolve(outputDir);
  const skill = await readFile(
    new URL("../skills/trace-repair/SKILL.md", import.meta.url),
    "utf8"
  );
  const sourceSnapshot = await collectSourceSnapshot(sourceRoot, {
    maxBytes: profile.maxSourceBytes,
    maxFileBytes: profile.maxSourceFileBytes
  });
  const formattedSource = formatSourceSnapshot(sourceSnapshot);
  const selected = selectFailedTraces({
    suite,
    verification,
    instrumentation,
    traceNumbers
  });
  if (selected.length === 0) {
    throw new Error("no failed traces matched the requested selection");
  }

  let roundExecutor = executeRound;
  let preparedRuntimeRoot = runtimeRoot || instrumentation.instrumentedRoot;
  if (!roundExecutor) {
    if (!preparedRuntimeRoot) {
      throw new Error("instrumented runtime root is required for trace repair");
    }
    const prepared = await prepareGameRoot({
      root: preparedRuntimeRoot,
      path,
      autoBuild
    });
    preparedRuntimeRoot = prepared.runtimeRoot;
    roundExecutor = (options) => executeRepairRound({
      ...options,
      runtimeRoot: preparedRuntimeRoot,
      path,
      port
    });
  }

  const repairedSuite = {
    ...suite,
    traces: suite.traces.map((trace) => structuredClone(trace))
  };
  const report = {
    version: 1,
    status: "running",
    startedAt: new Date().toISOString(),
    sourceRoot: resolve(sourceRoot),
    runtimeRoot: preparedRuntimeRoot ? resolve(preparedRuntimeRoot) : null,
    maxRounds: roundsLimit,
    selectedTraceNumbers: selected.map((item) => item.traceNumber),
    results: []
  };
  const reportPath = join(root, "repair-report.json");
  await writeJson(reportPath, report);

  for (const item of selected) {
    console.log(
      `[repair-traces] planning ${item.traceNumber}/${suite.traces.length} ${item.trace.name}`
    );
    try {
      const result = await repairOneTrace({
        profile,
        skill,
        formattedSource,
        sourceSnapshot,
        suite,
        item,
        outputDir: root,
        maxRounds: roundsLimit,
        createCompletion,
        executeRound: roundExecutor
      });
      report.results.push(result);
      repairedSuite.traces[item.index] = result.trace;
    } catch (error) {
      report.results.push({
        traceNumber: item.traceNumber,
        traceName: item.trace.name,
        status: "error",
        error: error.message,
        trace: item.trace,
        rounds: []
      });
      console.warn(
        `[repair-traces] ${item.trace.name} failed: ${error.message}`
      );
    }
    await writeJson(reportPath, report);
  }

  const completed = report.results.filter((result) => result.status === "completed").length;
  report.status = "completed";
  report.completedAt = new Date().toISOString();
  report.summary = {
    total: report.results.length,
    completed,
    unresolved: report.results.length - completed
  };
  await writeJson(reportPath, report);
  return { traceSuite: repairedSuite, report, reportPath };
}

async function repairOneTrace({
  profile,
  skill,
  formattedSource,
  sourceSnapshot,
  suite,
  item,
  outputDir,
  maxRounds,
  createCompletion,
  executeRound
}) {
  const traceRoot = join(
    outputDir,
    `${String(item.traceNumber).padStart(2, "0")}-${safeName(item.trace.name)}`
  );
  const planningMessages = [
    { role: "system", content: skill },
    {
      role: "user",
      content: planningPrompt({
        trace: item.trace,
        triggerSpec: item.triggerSpec,
        instrumentation: item.instrumentation.entry,
        verification: item.verification,
        formattedSource
      })
    }
  ];
  const planInputMessages = structuredClone(planningMessages);
  const planResponse = await createCompletion(
    profile,
    planningMessages,
    `Trace Repair Agent plan ${item.trace.name}`
  );
  const planOutput = extractJsonObject(
    planResponse.text,
    `Trace Repair Agent plan ${item.trace.name}`
  );
  let milestones = validatePlan(planOutput, item.trace);
  const auditMessages = [
    ...planInputMessages,
    { role: "assistant", content: planResponse.text }
  ];
  await writeRepairCallArtifacts({
    directory: traceRoot,
    stem: "plan",
    messages: planInputMessages,
    response: planResponse,
    output: planOutput,
    sourceSnapshot
  });

  let currentTrace = structuredClone(item.trace);
  const rounds = [];
  let status = "exhausted";
  let resolution = `maximum repair rounds reached (${maxRounds})`;
  let previousRoundSummary = null;

  for (let roundNumber = 1; roundNumber <= maxRounds; roundNumber++) {
    console.log(
      `[repair-traces] ${item.trace.name} round ${roundNumber}/${maxRounds}`
    );
    const roundDir = join(
      traceRoot,
      `round-${String(roundNumber).padStart(2, "0")}`
    );
    const execution = await executeRound({
      suite,
      trace: currentTrace,
      triggerSpec: item.triggerSpec,
      instrumentation: item.instrumentation,
      milestones,
      outputDir: roundDir,
      roundNumber
    });
    const reviewText = reviewPrompt({
      roundNumber,
      trace: currentTrace,
      milestones,
      finalProbe: execution.finalProbe,
      planStrategy: planOutput.strategy,
      previousRoundSummary
    });
    const reviewMessage = {
      role: "user",
      content: await multimodalContent({
        text: reviewText,
        imagePaths: execution.imagePaths || []
      })
    };
    const reviewMessages = [
      { role: "system", content: skill },
      reviewMessage
    ];
    const reviewInputMessages = structuredClone(reviewMessages);
    const reviewResponse = await createCompletion(
      profile,
      reviewMessages,
      `Trace Repair Agent review ${item.trace.name} round ${roundNumber}`
    );
    const reviewOutput = extractJsonObject(
      reviewResponse.text,
      `Trace Repair Agent review ${item.trace.name} round ${roundNumber}`
    );
    const review = validateReview(reviewOutput, {
      trace: currentTrace,
      milestones
    });
    auditMessages.push(
      reviewMessage,
      { role: "assistant", content: reviewResponse.text }
    );

    const callArtifacts = await writeRepairCallArtifacts({
      directory: roundDir,
      stem: "review",
      messages: reviewInputMessages,
      response: reviewResponse,
      output: reviewOutput,
      attachments: {
        videoPath: execution.videoPath || null,
        imagePaths: execution.imagePaths || []
      }
    });
    const allMilestonesPassed = milestones.every((milestone) =>
      review.milestoneResults.some(
        (result) => result.id === milestone.id && result.status === "pass"
      )
    );
    const finalProbePassed = execution.finalProbe?.status === "passed";
    rounds.push({
      roundNumber,
      tracePath: execution.tracePath || null,
      videoPath: execution.videoPath || null,
      imagePaths: execution.imagePaths || [],
      finalProbe: execution.finalProbe,
      review: reviewOutput,
      callArtifacts
    });
    previousRoundSummary = summarizeReviewRound({
      roundNumber,
      review,
      finalProbe: execution.finalProbe
    });

    if (allMilestonesPassed && finalProbePassed) {
      status = "completed";
      resolution = "all visual milestones and the final trigger probe passed";
      break;
    }
    if (review.outcome === "blocked") {
      status = "blocked";
      resolution = review.diagnosis;
      break;
    }
    if (roundNumber === maxRounds) break;
    if (review.outcome !== "repair" || !review.repairedTrace) {
      status = "blocked";
      resolution =
        "the repair agent did not return a repaired Trace for an unresolved replay";
      break;
    }
    currentTrace = normalizeRepairedTrace(review.repairedTrace, item.trace);
    if (review.nextMilestones) {
      milestones = validateMilestones(review.nextMilestones, currentTrace);
    }
  }

  await writeJson(
    join(traceRoot, "conversation.json"),
    sanitizeMessages(auditMessages)
  );
  await writeJson(join(traceRoot, "final-trace.json"), currentTrace);
  return {
    traceNumber: item.traceNumber,
    traceName: item.trace.name,
    status,
    resolution,
    plan: planOutput,
    rounds,
    trace: currentTrace
  };
}

async function executeRepairRound({
  suite,
  trace,
  triggerSpec,
  instrumentation,
  milestones,
  outputDir,
  runtimeRoot,
  path,
  port
}) {
  const runTrace = suite.determinism && !trace.determinism
    ? { ...trace, determinism: suite.determinism }
    : trace;
  const imagePaths = milestones.map((milestone) =>
    join(outputDir, `checkpoint-${safeName(milestone.id)}.png`)
  );
  const replayTraceValue = {
    ...runTrace,
    events: [
      ...runTrace.events,
      ...milestones.map((milestone, index) => ({
        t: milestone.checkpoint.t,
        type: "screenshot",
        path: imagePaths[index]
      }))
    ]
  };
  const tracePath = join(outputDir, "replay.trace.json");
  const videoPath = join(outputDir, "replay.webm");
  const finalImagePath = join(outputDir, "final.png");
  await writeJson(tracePath, replayTraceValue);
  await replayTrace({
    trace: tracePath,
    root: runtimeRoot,
    path,
    port,
    outputDir,
    video: videoPath,
    screenshot: finalImagePath,
    noBuild: true
  });

  const verification = await verifyTriggerSuite({
    suite: {
      version: suite.version,
      name: suite.name,
      determinism: suite.determinism,
      traces: [trace],
      triggerSpecs: [triggerSpec]
    },
    instrumentation: {
      ...instrumentation.report,
      entries: [instrumentation.entry]
    },
    root: runtimeRoot,
    path,
    port: 0,
    autoBuild: false,
    outputDir
  });
  const finalProbe = verification.results[0];
  await writeJson(join(outputDir, "trigger-verification.json"), verification);
  return {
    tracePath,
    videoPath,
    imagePaths: [...imagePaths, finalImagePath],
    finalProbe
  };
}

function planningPrompt({
  trace,
  triggerSpec,
  instrumentation,
  verification,
  formattedSource
}) {
  return [
    "STAGE: PLAN",
    "Plan the shortest reliable path from page load to the unchanged final trigger.",
    "Return only the PLAN JSON object defined by the skill.",
    "",
    "FAILED TRACE:",
    JSON.stringify(trace, null, 2),
    "",
    "FINAL TRIGGER SPECIFICATION:",
    JSON.stringify(triggerSpec, null, 2),
    "",
    "INSTRUMENTATION ENTRY:",
    JSON.stringify(instrumentation, null, 2),
    "",
    "FAILED VERIFICATION RESULT:",
    JSON.stringify(verification, null, 2),
    "",
    formattedSource
  ].join("\n");
}

function reviewPrompt({
  roundNumber,
  trace,
  milestones,
  finalProbe,
  planStrategy,
  previousRoundSummary
}) {
  return [
    "STAGE: REVIEW_AND_REPAIR",
    `REPAIR ROUND: ${roundNumber}`,
    "This request is self-contained. No earlier raw messages or images are attached.",
    "CURRENT TRACE is the complete cumulative Trace returned by the previous repair round.",
    "Preserve its successful actions and return a complete replacement Trace when repair is needed.",
    "Inspect the attached checkpoint images in milestone order.",
    "The images are ordered as the ACTIVE MILESTONES, followed by one final replay frame.",
    "Return only the REVIEW_AND_REPAIR JSON object defined by the skill.",
    "",
    "ORIGINAL PLAN STRATEGY:",
    planStrategy,
    "",
    "PREVIOUS ROUND SUMMARY:",
    previousRoundSummary
      ? JSON.stringify(previousRoundSummary, null, 2)
      : "None. This is the first replay round.",
    "",
    "CURRENT TRACE:",
    JSON.stringify(trace, null, 2),
    "",
    "ACTIVE MILESTONES:",
    JSON.stringify(milestones, null, 2),
    "",
    "FINAL SOURCE PROBE RESULT:",
    JSON.stringify(finalProbe, null, 2)
  ].join("\n");
}

function summarizeReviewRound({ roundNumber, review, finalProbe }) {
  return {
    roundNumber,
    milestoneStatuses: review.milestoneResults.map((result) => ({
      id: result.id,
      status: result.status
    })),
    firstFailedMilestoneId: review.firstFailedMilestoneId,
    diagnosis: review.diagnosis,
    outcome: review.outcome,
    finalProbe: finalProbe && typeof finalProbe === "object"
      ? {
          status: finalProbe.status,
          reason: finalProbe.reason
        }
      : finalProbe ?? null
  };
}

function validatePlan(output, trace) {
  if (output?.version !== 1 || output?.stage !== "plan") {
    throw new Error("repair plan must have version 1 and stage plan");
  }
  if (output.traceName !== trace.name) {
    throw new Error("repair plan traceName does not match the Trace");
  }
  if (typeof output.strategy !== "string" || !output.strategy.trim()) {
    throw new Error("repair plan strategy is required");
  }
  return validateMilestones(output.milestones, trace);
}

function validateMilestones(milestones, trace) {
  if (!Array.isArray(milestones) || milestones.length < 2) {
    throw new Error("repair plan must contain at least 2 milestones");
  }
  const ids = new Set();
  const maxDurationMs = Number(trace.timing?.maxDurationMs || 0);
  for (const [index, milestone] of milestones.entries()) {
    if (!milestone || typeof milestone !== "object") {
      throw new Error(`milestone ${index} must be an object`);
    }
    const id = String(milestone.id || "");
    if (!/^[a-z0-9_]+$/.test(id) || ids.has(id)) {
      throw new Error(`milestone ${index} has an invalid or duplicate id`);
    }
    ids.add(id);
    const time = Number(milestone.checkpoint?.t);
    if (
      !Number.isFinite(time) ||
      time < 0 ||
      (maxDurationMs > 0 && time > maxDurationMs)
    ) {
      throw new Error(`milestone ${id} has an invalid checkpoint time`);
    }
    for (const field of [
      "description",
      "sourceBasis",
      "actionGoal"
    ]) {
      if (typeof milestone[field] !== "string" || !milestone[field].trim()) {
        throw new Error(`milestone ${id} requires ${field}`);
      }
    }
    for (const field of ["visiblePassCriteria", "visibleFailCriteria"]) {
      if (
        !Array.isArray(milestone[field]) ||
        milestone[field].length === 0 ||
        milestone[field].some((value) => typeof value !== "string" || !value.trim())
      ) {
        throw new Error(`milestone ${id} requires non-empty ${field}`);
      }
    }
  }
  return structuredClone(milestones);
}

function validateReview(output, { trace, milestones }) {
  if (output?.version !== 1 || output?.stage !== "review_and_repair") {
    throw new Error("repair review must have version 1 and stage review_and_repair");
  }
  if (output.traceName !== trace.name) {
    throw new Error("repair review traceName does not match the Trace");
  }
  if (!Array.isArray(output.milestoneResults)) {
    throw new Error("repair review milestoneResults must be an array");
  }
  const resultById = new Map();
  for (const result of output.milestoneResults) {
    if (!milestones.some((milestone) => milestone.id === result?.id)) {
      throw new Error(`repair review returned unknown milestone ${result?.id}`);
    }
    if (resultById.has(result.id)) {
      throw new Error(`repair review duplicated milestone ${result.id}`);
    }
    if (!ALLOWED_MILESTONE_STATUSES.has(result.status)) {
      throw new Error(`repair review has invalid status for ${result.id}`);
    }
    if (typeof result.evidence !== "string") {
      throw new Error(`repair review milestone ${result.id} requires evidence`);
    }
    resultById.set(result.id, result);
  }
  for (const milestone of milestones) {
    if (!resultById.has(milestone.id)) {
      throw new Error(`repair review omitted milestone ${milestone.id}`);
    }
  }
  if (!ALLOWED_OUTCOMES.has(output.outcome)) {
    throw new Error("repair review has an invalid outcome");
  }
  if (typeof output.diagnosis !== "string" || !output.diagnosis.trim()) {
    throw new Error("repair review diagnosis is required");
  }
  if (output.outcome === "repair" && !output.repairedTrace) {
    throw new Error("repair outcome requires repairedTrace");
  }
  const firstFailed = output.milestoneResults.find(
    (result) => result.status === "fail" || result.status === "uncertain"
  );
  if ((output.firstFailedMilestoneId ?? null) !== (firstFailed?.id ?? null)) {
    throw new Error("repair review firstFailedMilestoneId is inconsistent");
  }
  return output;
}

function normalizeRepairedTrace(candidate, original) {
  validateTrace(candidate);
  const normalized = {
    ...candidate,
    name: original.name,
    purpose: original.purpose,
    coverage: original.coverage,
    target: {
      ...candidate.target,
      randomSeed: original.target?.randomSeed
    },
    randomSeed: original.randomSeed,
    determinism: original.determinism
  };
  const maxDurationMs = Number(normalized.timing?.maxDurationMs || 0);
  if (
    !Number.isFinite(maxDurationMs) ||
    maxDurationMs <= 0 ||
    maxDurationMs > MAX_TRACE_DURATION_MS
  ) {
    throw new Error(`repaired Trace maxDurationMs must be in 1..${MAX_TRACE_DURATION_MS}`);
  }
  for (const [index, event] of normalized.events.entries()) {
    const time = event.t != null
      ? Number(event.t)
      : Number(event.frame) * 1000 / Number(normalized.timing?.fps || 60);
    if (!Number.isFinite(time) || time < 0 || time > maxDurationMs) {
      throw new Error(`repaired Trace event ${index} has an invalid time`);
    }
  }
  return normalized;
}

async function multimodalContent({ text, imagePaths }) {
  const content = [{ type: "text", text }];
  for (const imagePath of imagePaths) {
    const image = await readFile(imagePath);
    content.push({
      type: "image_url",
      image_url: {
        url: `data:${imageMime(imagePath)};base64,${image.toString("base64")}`
      }
    });
  }
  return content;
}

async function writeRepairCallArtifacts({
  directory,
  stem,
  messages,
  response,
  output,
  sourceSnapshot,
  attachments
}) {
  return {
    input: await writeJson(join(directory, `${stem}.input.json`), {
      messages: sanitizeMessages(messages),
      sourceSnapshot: sourceSnapshot
        ? {
            rootName: sourceSnapshot.rootName,
            includedFileCount: sourceSnapshot.includedFileCount,
            includedBytes: sourceSnapshot.includedBytes,
            omittedFileCount: sourceSnapshot.omittedFileCount
          }
        : undefined,
      attachments
    }),
    raw: await writeText(join(directory, `${stem}.raw.txt`), response.text),
    response: await writeJson(
      join(directory, `${stem}.response.json`),
      response.payload
    ),
    output: await writeJson(join(directory, `${stem}.output.json`), output)
  };
}

function sanitizeMessages(messages) {
  return messages.map((message) => ({
    ...message,
    content: Array.isArray(message.content)
      ? message.content.map((part) => {
          if (part?.image_url?.url?.startsWith("data:")) {
            return {
              ...part,
              image_url: { url: `[embedded image omitted: ${part.image_url.url.length} chars]` }
            };
          }
          return part;
        })
      : message.content
  }));
}

function selectFailedTraces({
  suite,
  verification,
  instrumentation,
  traceNumbers
}) {
  const requested = traceNumbers?.length
    ? new Set(traceNumbers.map(Number))
    : null;
  const verificationByName = new Map(
    verification.results.map((result) => [result.traceName, result])
  );
  const instrumentationByName = new Map(
    instrumentation.entries.map((entry) => [entry.traceName, entry])
  );
  return suite.traces.flatMap((trace, index) => {
    const traceNumber = index + 1;
    const result = verificationByName.get(trace.name);
    if (
      result?.status !== "failed" ||
      (requested && !requested.has(traceNumber))
    ) {
      return [];
    }
    const entry = instrumentationByName.get(trace.name);
    const triggerSpec = suite.triggerSpecs[index];
    if (!entry || entry.status !== "instrumented") {
      throw new Error(`trace ${trace.name} does not have an instrumented final probe`);
    }
    if (!triggerSpec || triggerSpec.traceName !== trace.name) {
      throw new Error(`trace ${trace.name} does not have a matching trigger specification`);
    }
    return [{
      index,
      traceNumber,
      trace,
      triggerSpec,
      verification: result,
      instrumentation: {
        report: instrumentation,
        entry
      }
    }];
  });
}

function assertRepairInputs({ suite, verification, instrumentation }) {
  if (!Array.isArray(suite?.traces) || !Array.isArray(suite?.triggerSpecs)) {
    throw new Error("repair requires a Trace Suite with triggerSpecs");
  }
  if (!Array.isArray(verification?.results)) {
    throw new Error("repair requires a trigger verification report");
  }
  if (!Array.isArray(instrumentation?.entries)) {
    throw new Error("repair requires an instrumentation report");
  }
}

function imageMime(path) {
  if (extname(path).toLowerCase() === ".jpg" ||
      extname(path).toLowerCase() === ".jpeg") {
    return "image/jpeg";
  }
  return "image/png";
}

function safeName(value) {
  return String(value || "trace")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "trace";
}

function boundedInteger(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  return Math.max(min, Math.min(max, number));
}
