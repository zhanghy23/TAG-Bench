import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildReplayArgs,
  replayTraceInput
} from "../src/replay-stage.mjs";

test("forwards port zero so the child replayer requests an available port", () => {
  const args = buildReplayArgs({
    trace: "trace.json",
    root: "dist",
    port: 0
  });
  const portIndex = args.indexOf("--port");

  assert.notEqual(portIndex, -1);
  assert.equal(args[portIndex + 1], "0");
});

test("forwards the optional visible replay pointer", () => {
  const args = buildReplayArgs({
    trace: "trace.json",
    showPointer: true
  });

  assert.equal(args.includes("--show-pointer"), true);
});

test("forwards optional page audio capture", () => {
  const args = buildReplayArgs({
    trace: "trace.json",
    recordAudio: true
  });

  assert.equal(args.includes("--record-audio"), true);
});

test("forwards exact-replay Probe capture and disables screenshot events", () => {
  const args = buildReplayArgs({
    trace: "trace.json",
    probeConfig: "probe-config.json",
    probeOutput: "replay.webm.probes.json",
    skipScreenshotEvents: true
  });

  assert.notEqual(args.indexOf("--probe-config"), -1);
  assert.notEqual(args.indexOf("--probe-output"), -1);
  assert.equal(args.includes("--skip-screenshot-events"), true);
});

test("replays every Trace Suite item and writes inherited determinism", async () => {
  const root = await mkdtemp(join(tmpdir(), "replay-stage-"));
  try {
    const suitePath = join(root, "suite.json");
    const replayerPath = join(root, "stub-replayer.mjs");
    await writeFile(replayerPath, "process.exit(0);\n");
    await writeFile(suitePath, JSON.stringify({
      name: "suite",
      determinism: {
        probeSeed: "suite-seed",
        fixedEpochMs: 1704067200000
      },
      traces: [{
        version: 1,
        name: "one",
        purpose: "exercise one behavior",
        events: []
      }]
    }));

    const artifacts = await replayTraceInput({
      trace: suitePath,
      replayer: replayerPath,
      outputDir: root,
      traceDir: join(root, "traces"),
      videoDir: join(root, "videos"),
      screenshotDir: join(root, "screenshots")
    });

    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].timing, `${artifacts[0].video}.timing.json`);
    assert.equal(artifacts[0].screenshot, null);
    const splitTrace = JSON.parse(await readFile(artifacts[0].trace, "utf8"));
    assert.equal(splitTrace.determinism.probeSeed, "suite-seed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("accepts an empty optimized Trace Suite without starting a replayer", async () => {
  const root = await mkdtemp(join(tmpdir(), "replay-stage-empty-"));
  try {
    const suitePath = join(root, "suite.json");
    await writeFile(suitePath, JSON.stringify({
      version: 2,
      name: "zero-coverage-final-suite",
      traces: [],
      evaluationCatalog: []
    }));

    const artifacts = await replayTraceInput({
      trace: suitePath,
      outputDir: root,
      traceDir: join(root, "traces"),
      videoDir: join(root, "videos"),
      screenshotDir: join(root, "screenshots")
    });

    assert.deepEqual(artifacts, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
