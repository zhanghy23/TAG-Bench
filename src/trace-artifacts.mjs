import { writeJson, writeText } from "./files.mjs";

export async function writeTraceCallArtifacts(basePath, call) {
  const suffix = artifactSuffix(call);
  const artifacts = {
    input: await writeJson(`${basePath}.${suffix}.input.json`, call.input),
    raw: await writeText(`${basePath}.${suffix}.raw.txt`, call.rawText),
    response: await writeJson(`${basePath}.${suffix}.response.json`, call.rawResponse),
    output: null
  };
  if (call.output !== null) {
    artifacts.output = await writeJson(`${basePath}.${suffix}.output.json`, call.output);
  }
  return artifacts;
}

function artifactSuffix(call) {
  if (call.stage === "targets") return "targets";
  if (call.stage === "target-requirements") return "targets-requirements";
  if (call.stage === "target-consolidation") return "targets-final";
  if (call.stage === "target-pruning" || call.stage === "target-pruning-audit") {
    const base = call.stage === "target-pruning"
      ? "targets-pruning"
      : "targets-pruning-audit";
    const attempt = Number(call.attemptIndex || 0);
    return attempt === 0
      ? base
      : `${base}-attempt-${String(attempt + 1).padStart(2, "0")}`;
  }
  if (call.stage === "target-category") {
    const category = String(call.categoryId || "unknown").replace(/[^a-z0-9_-]+/gi, "-");
    return `targets-${category}`;
  }
  if (call.stage === "determinism-adapter") return "determinism-adapter";
  if (call.stage === "scenario-batch") {
    return `scenario-batch-${String(call.batchIndex + 1).padStart(2, "0")}`;
  }
  if (call.stage === "trace-batch") {
    const batch = String(call.batchIndex + 1).padStart(2, "0");
    const attempt = Number(call.attemptIndex || 0);
    return attempt === 0
      ? `trace-batch-${batch}`
      : `trace-batch-${batch}-repair-${String(attempt).padStart(2, "0")}`;
  }
  if (call.stage === "probe-plan-batch" || call.stage === "trigger-batch") {
    const batch = String(call.batchIndex + 1).padStart(2, "0");
    const attempt = Number(call.attemptIndex || 0);
    return attempt === 0
      ? `probe-plan-batch-${batch}`
      : `probe-plan-batch-${batch}-repair-${String(attempt).padStart(2, "0")}`;
  }
  if (call.stage === "probe-instrumentation-batch") {
    const batch = String(call.batchIndex + 1).padStart(2, "0");
    const attempt = Number(call.attemptIndex || 0);
    return attempt === 0
      ? `probe-instrumentation-batch-${batch}`
      : `probe-instrumentation-batch-${batch}-repair-${String(attempt).padStart(2, "0")}`;
  }
  if (call.stage === "trigger-resolution") {
    const round = String(call.roundIndex + 1).padStart(2, "0");
    const traceName = String(call.traceName || "unknown").replace(/[^a-z0-9_-]+/gi, "-");
    return `trigger-resolution-${round}-${traceName}`;
  }
  return `batch-${String(call.batchIndex + 1).padStart(2, "0")}`;
}
