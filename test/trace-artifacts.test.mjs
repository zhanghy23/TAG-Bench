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

test("keeps the original trace batch artifacts when writing a repair attempt", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trace-batch-repair-artifacts-"));
  const prefix = join(directory, "trace-suite.json");
  const baseCall = {
    stage: "trace-batch",
    batchIndex: 5,
    input: { fixture: true },
    output: { version: 2, traces: [] },
    rawText: '{"version":2,"traces":[]}',
    rawResponse: { fixture: true }
  };
  try {
    await writeTraceCallArtifacts(prefix, { ...baseCall, attemptIndex: 0 });
    await writeTraceCallArtifacts(prefix, { ...baseCall, attemptIndex: 1 });
    const files = await readdir(directory);
    assert.ok(files.includes("trace-suite.json.trace-batch-06.raw.txt"));
    assert.ok(files.includes("trace-suite.json.trace-batch-06-repair-01.raw.txt"));
    assert.ok(files.includes("trace-suite.json.trace-batch-06.output.json"));
    assert.ok(files.includes("trace-suite.json.trace-batch-06-repair-01.output.json"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
