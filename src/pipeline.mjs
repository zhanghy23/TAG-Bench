import { mkdir } from "node:fs/promises";
import { basename, extname, resolve, join } from "node:path";
import { generateTrace } from "./trace-agent.mjs";
import { writeTraceCallArtifacts } from "./trace-artifacts.mjs";
import { judgeVideo } from "./vlm-judge.mjs";
import { replayTraceInput } from "./replay-stage.mjs";
import { writeJson, writeText } from "./files.mjs";

export async function runPipeline({ config, sourceRoot, rubric, requirements = "", options }) {
  const runDir = resolve(options.runDir || defaultRunDir());
  await mkdir(runDir, { recursive: true });
  const paths = {
    traceSuite: join(runDir, "trace-suite.json"),
    traceRaw: join(runDir, "trace-suite.raw.txt"),
    targetPlanning: join(runDir, "target-planning.json"),
    sourceInventory: join(runDir, "source-inventory.json"),
    traceDir: join(runDir, "traces"),
    replayDir: join(runDir, "replays"),
    judgeDir: join(runDir, "judges"),
    judgeSuite: join(runDir, "judge-suite.json"),
    manifest: join(runDir, "manifest.json")
  };
  const manifest = {
    version: 2,
    status: "running",
    startedAt: new Date().toISOString(),
    sourceRoot: resolve(sourceRoot),
    stages: {},
    artifacts: paths
  };
  await writeJson(paths.manifest, manifest);

  try {
    const traceOutput = await generateTrace({
      profile: config.traceAgent,
      sourceRoot,
      requirements,
      runtimeRoot: options.root || sourceRoot,
      url: options.url,
      path: options.path || "/index.html",
      port: options.port,
      autoBuild: !options.noBuild,
      determinismArtifactDir: join(runDir, "determinism"),
      onCall: (call) => writeTraceCallArtifacts(paths.traceSuite, call)
    });
    await writeText(paths.traceRaw, traceOutput.rawText);
    await writeJson(paths.traceSuite, traceOutput.traceSuite);
    await writeJson(paths.targetPlanning, {
      report: traceOutput.targetPlanning,
      targetPlan: traceOutput.targetPlan,
      sourceSummary: traceOutput.sourceSummary
    });
    await writeJson(paths.sourceInventory, traceOutput.sourceBehaviorInventory);
    manifest.stages.trace = {
      status: "completed",
      traceCount: traceOutput.traceSuite.traces.length,
      warnings: traceOutput.warnings,
      completedAt: new Date().toISOString()
    };
    manifest.sourceSnapshot = traceOutput.sourceSummary;
    await writeJson(paths.manifest, manifest);

    const replayArtifacts = await replayTraceInput({
      trace: paths.traceSuite,
      root: traceOutput.determinism.report.runtime.runtimeRoot || options.root,
      url: options.url,
      path: options.path || "/index.html",
      port: options.port,
      headed: options.headed,
      outputDir: runDir,
      traceDir: paths.traceDir,
      videoDir: paths.replayDir,
      screenshotDir: paths.replayDir,
      timeScale: options.timeScale,
      noBuild: options.noBuild,
      replayer: options.replayer
    });
    manifest.stages.replay = {
      status: "completed",
      replayCount: replayArtifacts.length,
      completedAt: new Date().toISOString()
    };
    manifest.replays = replayArtifacts;
    await writeJson(paths.manifest, manifest);

    const judgeResults = [];
    for (const [index, artifact] of replayArtifacts.entries()) {
      const stem = basename(artifact.video, extname(artifact.video));
      const resultPath = join(paths.judgeDir, `${stem}.judge.json`);
      const rawPath = join(paths.judgeDir, `${stem}.judge.raw.txt`);
      const judgeOutput = await judgeVideo({
        profile: config.judge,
        videoPath: artifact.video,
        rubric,
        scenario: traceOutput.traceSuite.scenarios?.[index] || null,
        trace: traceOutput.traceSuite.traces[index] || null
      });
      await writeJson(resultPath, judgeOutput.result);
      await writeText(rawPath, judgeOutput.rawText);
      judgeResults.push({
        traceName: artifact.name,
        purpose: artifact.purpose,
        coverage: artifact.coverage,
        targetId: traceOutput.traceSuite.scenarios?.[index]?.targetId || null,
        scenario: traceOutput.traceSuite.scenarios?.[index] || null,
        video: artifact.video,
        resultPath,
        result: judgeOutput.result
      });
    }

    const judgeSuite = {
      version: 2,
      name: traceOutput.traceSuite.name,
      results: judgeResults
    };
    await writeJson(paths.judgeSuite, judgeSuite);
    manifest.stages.judge = {
      status: "completed",
      resultCount: judgeResults.length,
      completedAt: new Date().toISOString()
    };
    manifest.status = "completed";
    manifest.completedAt = new Date().toISOString();
    await writeJson(paths.manifest, manifest);
    return {
      runDir,
      paths,
      traceSuite: traceOutput.traceSuite,
      replays: replayArtifacts,
      judgeSuite
    };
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
