import { writeJson, writeText } from "./files.mjs";

export async function writeTraceCallArtifacts(basePath, call) {
  const suffix = call.stage === "targets"
    ? "targets"
    : call.stage === "determinism-adapter"
      ? "determinism-adapter"
      : call.stage === "trigger-batch"
        ? `trigger-batch-${String(call.batchIndex + 1).padStart(2, "0")}`
        : `batch-${String(call.batchIndex + 1).padStart(2, "0")}`;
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
