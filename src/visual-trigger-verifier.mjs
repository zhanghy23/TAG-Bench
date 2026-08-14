import { mkdir, readFile } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createChatCompletion } from "./api-client.mjs";
import { extractJsonObject } from "./contracts.mjs";
import { writeJson, writeText } from "./files.mjs";
import { verifyTriggerSuite } from "./trigger-verifier.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SYSTEM_PROMPT_PATH = join(
  HERE,
  "..",
  "prompts",
  "visual-trigger-judge.system.md"
);

export async function verifyTraceTarget({
  profile,
  suite,
  instrumentation,
  traceNumber,
  root,
  url,
  path = "/index.html",
  port = 0,
  autoBuild = true,
  headed = false,
  outputDir,
  verifySuite = verifyTriggerSuite,
  createCompletion = createChatCompletion
}) {
  const index = Number(traceNumber) - 1;
  const trace = suite.traces?.[index];
  const probePlan = suite.probePlans?.[index] || null;
  const entry = instrumentation.entries?.[index] || null;
  const visualFallback =
    probePlan?.status === "visual_fallback" ||
    entry?.status === "visual_fallback";
  const verification = await verifySuite({
    suite,
    instrumentation,
    root,
    url,
    path,
    port,
    autoBuild,
    headed,
    outputDir,
    traceNumbers: [traceNumber],
    captureTriggerScreenshots: visualFallback
  });
  if (!visualFallback) return verification;

  const result = verification.results?.find(
    (item) => item.index === index || item.traceName === trace?.name
  );
  if (!result) {
    throw new Error(`visual verification did not return trace ${traceNumber}`);
  }
  const judgment = await judgeVisualTrigger({
    profile,
    trace,
    scenario: suite.scenarios?.[index] || null,
    probePlan,
    imagePaths: result.triggerScreenshotPaths || [],
    outputDir,
    createCompletion
  });
  const visualProbeId = visualProbeIdFor(
    probePlan?.targetId ||
    suite.scenarios?.[index]?.targetId ||
    trace?.coverage?.[0]
  );
  const passed = judgment.status === "pass";
  result.probeId = visualProbeId;
  result.assertion = null;
  result.verificationMode = "visual_fallback";
  result.status = passed ? "passed" : "failed";
  result.reason = judgment.reason;
  result.evaluation = {
    passed,
    reason: judgment.reason,
    verifier: "vlm_visual_trigger"
  };
  result.visualTrigger = judgment;
  result.passedProbeIds = unique([
    ...(result.passedProbeIds || []),
    ...(passed ? [visualProbeId] : [])
  ]);
  result.failedProbeIds = unique([
    ...(result.failedProbeIds || []).filter((id) => id !== visualProbeId),
    ...(!passed ? [visualProbeId] : [])
  ]);
  verification.summary = summarize(verification.results);
  verification.passedProbeIds = unique(
    verification.results.flatMap((item) => item.passedProbeIds || [])
  );
  verification.failedProbeIds = unique(
    verification.results.flatMap((item) => item.failedProbeIds || [])
  ).filter((id) => !verification.passedProbeIds.includes(id));
  verification.visualTriggerJudgments = [{
    traceNumber,
    traceName: trace.name,
    probeId: visualProbeId,
    ...judgment
  }];
  return verification;
}

export async function judgeVisualTrigger({
  profile,
  trace,
  scenario,
  probePlan,
  imagePaths,
  outputDir,
  createCompletion = createChatCompletion
}) {
  if (!Array.isArray(imagePaths) || imagePaths.length === 0) {
    throw new Error("visual trigger judgment requires trigger-boundary screenshots");
  }
  const systemPrompt = await readFile(SYSTEM_PROMPT_PATH, "utf8");
  const context = {
    targetId:
      scenario?.targetId ||
      probePlan?.targetId ||
      trace?.coverage?.[0] ||
      null,
    condition:
      scenario?.targetCondition ||
      scenario?.activation ||
      scenario?.triggerState?.description ||
      null,
    activation: scenario?.activation || null,
    triggerState: scenario?.triggerState || null,
    triggerQuestion: probePlan?.visualProbe?.triggerQuestion || null,
    triggerEvidence: probePlan?.visualProbe?.triggerEvidence || [],
    executedActionEvidence: triggerActionEvidence(trace)
  };
  const content = [{
    type: "text",
    text: [
      "Judge only whether the trigger condition was reached.",
      "Do not judge or mention whether the expected outcome occurred.",
      "",
      "TRIGGER CONTEXT:",
      JSON.stringify(context, null, 2)
    ].join("\n")
  }];
  for (const imagePath of imagePaths) {
    const data = await readFile(imagePath);
    content.push({
      type: "image_url",
      image_url: {
        url: `data:${imageMime(imagePath)};base64,${data.toString("base64")}`
      }
    });
  }
  const response = await createCompletion(
    profile,
    [
      { role: "system", content: systemPrompt },
      { role: "user", content }
    ],
    `Visual Trigger Judge ${trace.name}`
  );
  const output = validateVisualTriggerJudgment(
    extractJsonObject(response.text, "Visual Trigger Judge response")
  );
  if (outputDir) {
    await mkdir(outputDir, { recursive: true });
    await Promise.all([
      writeText(join(outputDir, "visual-trigger.raw.txt"), response.text),
      writeJson(join(outputDir, "visual-trigger.json"), output)
    ]);
  }
  return output;
}

function validateVisualTriggerJudgment(value) {
  if (value?.version !== 1 || !["pass", "fail"].includes(value?.status)) {
    throw new Error("visual trigger judgment requires version 1 and status pass/fail");
  }
  if (typeof value.reason !== "string" || !value.reason.trim()) {
    throw new Error("visual trigger judgment requires reason");
  }
  if (!Array.isArray(value.visibleEvidence) ||
      value.visibleEvidence.some((item) => typeof item !== "string")) {
    throw new Error("visual trigger judgment visibleEvidence must be an array of strings");
  }
  if (typeof value.actionEvidenceAccepted !== "boolean") {
    throw new Error("visual trigger judgment requires actionEvidenceAccepted");
  }
  if (value.status === "pass" && value.actionEvidenceAccepted !== true) {
    throw new Error("visual trigger pass requires accepted action evidence");
  }
  return {
    version: 1,
    status: value.status,
    reason: value.reason.trim(),
    visibleEvidence: value.visibleEvidence,
    actionEvidenceAccepted: value.actionEvidenceAccepted
  };
}

function triggerActionEvidence(trace) {
  const events = trace?.events || [];
  const markerIndex = events.findIndex(
    (event) =>
      event?.type === "marker" &&
      event?.label === "trigger state observation window"
  );
  const action = [...events.slice(0, markerIndex < 0 ? events.length : markerIndex)]
    .reverse()
    .find((event) => !["wait", "marker", "screenshot"].includes(event?.type));
  return action
    ? {
        harnessVerifiedExecuted: true,
        event: structuredClone(action)
      }
    : {
        harnessVerifiedExecuted: true,
        event: null,
        note: "the trigger is a passive visible state with no final input action"
      };
}

function imageMime(path) {
  const extension = extname(path).toLowerCase();
  if (extension === ".jpg" || extension === ".jpeg") return "image/jpeg";
  if (extension === ".webp") return "image/webp";
  return "image/png";
}

function visualProbeIdFor(targetId) {
  if (typeof targetId !== "string" || !targetId) {
    throw new Error("visual trigger verification requires targetId");
  }
  return `visual:${targetId}`;
}

function summarize(results) {
  const summary = { total: results.length, passed: 0, failed: 0 };
  for (const result of results) summary[result.status] += 1;
  return summary;
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}
