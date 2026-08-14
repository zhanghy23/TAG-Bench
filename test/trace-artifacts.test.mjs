import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeTraceCallArtifacts } from "../src/trace-artifacts.mjs";

test("uses stable distinct artifact names for pruning retries and audit retries", async () => {
  const directory = await mkdtemp(join(tmpdir(), "target-pruning-artifacts-"));
  const prefix = join(directory, "targets.json");
  const baseCall = {
    input: { fixture: true },
    output: { version: 1 },
    rawText: '{"version":1}',
    rawResponse: { fixture: true }
  };
  try {
    await writeTraceCallArtifacts(prefix, {
      ...baseCall,
      stage: "target-pruning",
      attemptIndex: 0
    });
    await writeTraceCallArtifacts(prefix, {
      ...baseCall,
      stage: "target-pruning",
      attemptIndex: 1
    });
    await writeTraceCallArtifacts(prefix, {
      ...baseCall,
      stage: "target-pruning-audit",
      attemptIndex: 1
    });
    const files = await readdir(directory);
    assert.ok(files.includes("targets.json.targets-pruning.raw.txt"));
    assert.ok(files.includes("targets.json.targets-pruning-attempt-02.raw.txt"));
    assert.ok(files.includes("targets.json.targets-pruning-audit-attempt-02.raw.txt"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
