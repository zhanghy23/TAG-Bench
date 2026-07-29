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
  if (call.stage === "target-category") {
    const category = String(call.categoryId || "unknown").replace(/[^a-z0-9_-]+/gi, "-");
    return `targets-${category}`;
  }
  if (call.stage === "determinism-adapter") return "determinism-adapter";
  if (call.stage === "trigger-batch") {
    return `trigger-batch-${String(call.batchIndex + 1).padStart(2, "0")}`;
  }
  return `batch-${String(call.batchIndex + 1).padStart(2, "0")}`;
}
