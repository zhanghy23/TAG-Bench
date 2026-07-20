import { mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { generateTrace } from "./trace-agent.mjs";
import { judgeVideo } from "./vlm-judge.mjs";
import { replayTrace } from "./replay-stage.mjs";
import { writeJson, writeText } from "./files.mjs";

export async function runPipeline({ config, sourceRoot, rubric, options }) {
  const runDir = resolve(options.runDir || defaultRunDir());
  await mkdir(runDir, { recursive: true });
  const paths = {
    trace: join(runDir, "trace.json"),
    traceRaw: join(runDir, "trace.raw.txt"),
    video: join(runDir, "replay.webm"),
    screenshot: join(runDir, "final.png"),
    judge: join(runDir, "judge.json"),
    judgeRaw: join(runDir, "judge.raw.txt"),
    manifest: join(runDir, "manifest.json")
  };
  const manifest = {
    version: 1,
    status: "running",
    startedAt: new Date().toISOString(),
    sourceRoot: resolve(sourceRoot),
    stages: {},
    artifacts: paths
  };
  await writeJson(paths.manifest, manifest);

  try {
    const traceOutput = await generateTrace({ profile: config.traceAgent, sourceRoot });
    await writeJson(paths.trace, traceOutput.trace);
    await writeText(paths.traceRaw, traceOutput.rawText);
    manifest.stages.trace = { status: "completed", completedAt: new Date().toISOString() };
    manifest.sourceSnapshot = traceOutput.sourceSummary;
    await writeJson(paths.manifest, manifest);

    await replayTrace({
      trace: paths.trace,
      root: options.root,
      url: options.url,
      path: options.path || "/index.html",
      port: options.port,
      headed: options.headed,
      outputDir: runDir,
      video: paths.video,
      screenshot: paths.screenshot,
      replayer: options.replayer
    });
    manifest.stages.replay = { status: "completed", completedAt: new Date().toISOString() };
    await writeJson(paths.manifest, manifest);

    const judgeOutput = await judgeVideo({
      profile: config.judge,
      videoPath: paths.video,
      rubric
    });
    await writeJson(paths.judge, judgeOutput.result);
    await writeText(paths.judgeRaw, judgeOutput.rawText);
    manifest.stages.judge = { status: "completed", completedAt: new Date().toISOString() };
    manifest.status = "completed";
    manifest.completedAt = new Date().toISOString();
    await writeJson(paths.manifest, manifest);
    return { runDir, paths, trace: traceOutput.trace, judge: judgeOutput.result };
  } catch (error) {
    manifest.status = "failed";
    manifest.failedAt = new Date().toISOString();
    manifest.error = error.message;
    await writeJson(paths.manifest, manifest);
    throw error;
  }
}

function defaultRunDir() {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return join(process.cwd(), "runs", stamp);
}
