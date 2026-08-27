import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeJson } from "./files.mjs";
import { prepareGameRoot } from "./game-preparer.mjs";
import { replayTimingSidecarPath } from "./replay-timing.mjs";
import { replayProbeEvidencePath } from "./replay-probe-evidence.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPLAYER = join(HERE, "replayer.mjs");

export async function replayTrace(options) {
  const args = buildReplayArgs(options);

  await new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, args, { stdio: "inherit" });
    child.once("error", rejectRun);
    child.once("exit", (code, signal) => {
      if (code === 0) resolveRun();
      else rejectRun(new Error(`replayer exited with ${code ?? signal}`));
    });
  });
}

export function buildReplayArgs(options) {
  const args = [resolve(options.replayer || DEFAULT_REPLAYER), "--trace", resolve(options.trace)];
  if (options.root) args.push("--root", resolve(options.root));
  if (options.url) args.push("--url", options.url);
  if (options.path) args.push("--path", options.path);
  if (options.port != null) args.push("--port", String(options.port));
  if (options.outputDir) args.push("--output-dir", resolve(options.outputDir));
  if (options.video) args.push("--video", resolve(options.video));
  if (options.screenshot) args.push("--screenshot", resolve(options.screenshot));
  if (options.timeScale) args.push("--time-scale", String(options.timeScale));
  if (options.headed) args.push("--headed");
  if (options.recordAudio) args.push("--record-audio");
  if (options.showPointer) args.push("--show-pointer");
  if (options.probeConfig) args.push("--probe-config", resolve(options.probeConfig));
  if (options.probeOutput) args.push("--probe-output", resolve(options.probeOutput));
  if (options.skipScreenshotEvents) args.push("--skip-screenshot-events");
  if (options.noBuild) args.push("--no-build");
  args.push("--strict");
  return args;
}

export async function replayTraceInput(options) {
  const input = JSON.parse(await readFile(resolve(options.trace), "utf8"));
  if (!Array.isArray(input.traces)) {
    if (!options.video) throw new Error("single Trace replay requires --video");
    await replayTrace(options);
    return [{
      index: 0,
      name: input.name,
      purpose: input.purpose,
      coverage: input.coverage || [],
      trace: resolve(options.trace),
      video: options.video ? resolve(options.video) : null,
      timing: options.video ? replayTimingSidecarPath(resolve(options.video)) : null,
      screenshot: options.screenshot ? resolve(options.screenshot) : null
    }];
  }

  const suite = input;
  if (options.video) throw new Error("Trace Suite replay requires --video-dir instead of --video");
  if (options.screenshot) {
    throw new Error("Trace Suite replay uses --screenshot-dir instead of --screenshot");
  }
  const outputDir = resolve(options.outputDir || process.cwd());
  const traceDir = resolve(options.traceDir || join(outputDir, "traces"));
  const videoDir = resolve(options.videoDir || join(outputDir, "replays"));
  const screenshotDir = resolve(options.screenshotDir || videoDir);
  const artifacts = [];
  const catalog = new Map(
    (suite.evaluationCatalog || []).map((entry) => [entry.targetId, entry])
  );
  let runtimeRoot = options.root;
  if (options.root) {
    const prepared = await prepareGameRoot({
      root: options.root,
      path: options.path || "/index.html",
      autoBuild: !options.noBuild
    });
    runtimeRoot = prepared.runtimeRoot;
  }

  for (const [index, trace] of suite.traces.entries()) {
    const stem = `${String(index + 1).padStart(2, "0")}-${safeName(trace.name)}`;
    const tracePath = join(traceDir, `${stem}.trace.json`);
    const videoPath = join(videoDir, `${stem}.webm`);
    const probeEvidencePath = replayProbeEvidencePath(videoPath);
    const probeConfigPath = join(traceDir, `${stem}.probe-config.json`);
    const traceWithDeterminism = suite.determinism && !trace.determinism
      ? { ...trace, determinism: suite.determinism }
      : trace;
    let traceRuntimeRoot = runtimeRoot;
    const executionContext = trace.benchmarkExecutionContext || null;
    if (["trigger_condition", "predecessor_checkpoint"].includes(executionContext?.mode)) {
      if (!executionContext.runtimeRoot) {
        throw new Error(
          `trace ${trace.name} execution fixture is missing runtimeRoot`
        );
      }
      const prepared = await prepareGameRoot({
        root: executionContext.runtimeRoot,
        path: options.path || "/index.html",
        autoBuild: !options.noBuild
      });
      traceRuntimeRoot = prepared.runtimeRoot;
    }
    const replayProbes = (trace.coverage || [])
      .map((targetId) => catalog.get(targetId))
      .filter((entry) => entry?.verificationMode !== "visual_fallback" && entry?.probeId && entry?.assertion)
      .map((entry) => ({
        targetId: entry.targetId,
        probeId: entry.probeId,
        assertion: entry.assertion
      }));
    const hasReplayProbes = replayProbes.length > 0;
    if (hasReplayProbes) {
      await writeJson(probeConfigPath, {
        version: 1,
        replayExecutionId: `${suite.name || "suite"}:${index + 1}:${trace.name}`,
        probes: replayProbes
      });
    }
    await writeJson(tracePath, traceWithDeterminism);
    await replayTrace({
      ...options,
      trace: tracePath,
      root: traceRuntimeRoot,
      video: videoPath,
      screenshot: undefined,
      probeConfig: hasReplayProbes ? probeConfigPath : undefined,
      probeOutput: hasReplayProbes ? probeEvidencePath : undefined,
      skipScreenshotEvents: true,
      videoDir: undefined,
      screenshotDir: undefined,
      noBuild: Boolean(traceRuntimeRoot)
    });
    artifacts.push({
      index,
      name: trace.name,
      purpose: trace.purpose,
      coverage: trace.coverage,
      trace: tracePath,
      video: videoPath,
      timing: replayTimingSidecarPath(videoPath),
      probeEvidence: hasReplayProbes ? probeEvidencePath : null,
      screenshot: null,
      executionContext
    });
  }
  return artifacts;
}

function safeName(value) {
  const safe = String(value || "trace")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return safe || "trace";
}
