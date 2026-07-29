#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { parseArgs, requireOption } from "./src/args.mjs";
import { loadConfig } from "./src/config.mjs";
import { readJson, readText, writeJson, writeText } from "./src/files.mjs";
import { generateTargets, generateTrace } from "./src/trace-agent.mjs";
import { writeTraceCallArtifacts } from "./src/trace-artifacts.mjs";
import { replayTraceInput } from "./src/replay-stage.mjs";
import { judgeVideo } from "./src/vlm-judge.mjs";
import { runPipeline } from "./src/pipeline.mjs";
import { instrumentTriggerSpecs } from "./src/trigger-instrumenter.mjs";
import { verifyTriggerSuite } from "./src/trigger-verifier.mjs";
import { repairFailedTraces } from "./src/trace-repair.mjs";

const DEFAULT_RUBRIC = fileURLToPath(new URL("./examples/rubric.default.json", import.meta.url));
const DEFAULT_CONFIG = fileURLToPath(new URL("./config.json", import.meta.url));

function usage() {
  console.log(`HTML Game Eval Harness

Commands:
  node cli.mjs targets --source-root ./game/source --out targets.json [--requirements requirements.md] [--root ./game/source]
  node cli.mjs trace  --source-root ./game/source --out trace-suite.json [--requirements requirements.md] [--root ./game/source]
  node cli.mjs instrument --trace trace-suite.json --source-root ./game/source --out-root ./instrumented
  node cli.mjs verify-triggers --trace trace-suite.json --instrumentation-report report.json --out verification.json
  node cli.mjs repair-traces --trace trace-suite.json --verification verification.json --instrumentation-report report.json --source-root ./game/source --run-dir ./repairs --out repaired-suite.json
  node cli.mjs replay --trace trace-suite.json --root ./dist --path /index.html --video-dir ./replays
  node cli.mjs judge  --video replay.webm --out judge.json [--rubric rubric.json]
  node cli.mjs run    --source-root ./game/source --root ./dist --path /index.html --run-dir ./runs/demo [--requirements requirements.md]

Common options:
  --config <file>         API profile configuration. Defaults to project config.json.
  --source-root <dir>     Game source directory supplied to Trace Agent.
  --requirements <file>   Optional original game-generation requirements (text or Markdown).
  --out-root <dir>        New source copy written by the instrument command.
  --report <file>         Trigger instrumentation report path.
  --instrumentation-report <file>
                          Existing report produced by the instrument command.
  --verification <file>   Existing report produced by verify-triggers.
  --trace-numbers <list>  One-based trace numbers, comma separated. Default: all failed traces.
  --max-rounds <n>        Maximum visual repair rounds per Trace. Default: 3.
  --run-dir <dir>         Directory for repair conversations, videos, frames, and reports.
  --force                 Replace an existing instrumented output root.
  --root <dir>            Runtime root to build/probe; targets/trace default to --source-root.
  --url <url>             Runtime URL to probe instead of serving a local root.
  --rubric <file>         Judge rubric. Defaults to examples/rubric.default.json.
  --headed               Show the browser during replay.
  --video-dir <dir>       Output directory for Trace Suite replay videos.
  --trace-dir <dir>       Output directory for split v1 trace files.
  --screenshot-dir <dir>  Output directory for final Trace Suite frames.
  --no-build              Disable automatic npm install/build before replay.
  --port <n>              Local static server port. Default: 8080.
  --replayer <file>       Override the built-in src/replayer.mjs.
`);
}

async function main() {
  const { command, options } = parseArgs(process.argv);
  if (!command || command === "help" || options.help) {
    usage();
    return;
  }

  if (command === "targets") {
    const config = await loadConfig(options.config || DEFAULT_CONFIG);
    const sourceRoot = requireOption(options, "sourceRoot");
    const requestedOut = requireOption(options, "out");
    const requirements = options.requirements ? await readText(options.requirements) : "";
    const output = await generateTargets({
      profile: config.traceAgent,
      sourceRoot,
      requirements,
      runtimeRoot: options.root || sourceRoot,
      url: options.url,
      path: options.path || "/index.html",
      port: options.port,
      autoBuild: !options.noBuild,
      determinismArtifactDir: `${requestedOut}.determinism`,
      onCall: async (call) => {
        const artifacts = await writeTraceCallArtifacts(requestedOut, call);
        console.log(`[targets] ${call.stage} raw response: ${artifacts.raw}`);
      }
    });
    const out = await writeJson(requestedOut, output.targetPlan);
    await writeJson(`${requestedOut}.planning.json`, {
      report: output.targetPlanning,
      targetPlan: output.targetPlan,
      sourceSummary: output.sourceSummary,
      determinism: {
        status: output.determinism.report.status,
        reportPath: output.determinism.reportPath,
        runtime: output.determinism.runtime
      }
    });
    await writeJson(`${requestedOut}.source-inventory.json`, output.sourceBehaviorInventory);
    await writeText(`${requestedOut}.raw.txt`, output.rawText);
    for (const warning of output.warnings) console.warn(`[targets] ${warning}`);
    console.log(`[targets] generated ${output.targets.length} target(s)`);
    console.log(`[targets] output: ${out}`);
    console.log(`[targets] determinism: ${output.determinism.reportPath}`);
    return;
  }

  if (command === "trace") {
    const config = await loadConfig(options.config || DEFAULT_CONFIG);
    const sourceRoot = requireOption(options, "sourceRoot");
    const requestedOut = requireOption(options, "out");
    const requirements = options.requirements ? await readText(options.requirements) : "";
    const output = await generateTrace({
      profile: config.traceAgent,
      sourceRoot,
      requirements,
      runtimeRoot: options.root || sourceRoot,
      url: options.url,
      path: options.path || "/index.html",
      port: options.port,
      autoBuild: !options.noBuild,
      determinismArtifactDir: `${requestedOut}.determinism`,
      onCall: async (call) => {
        const artifacts = await writeTraceCallArtifacts(requestedOut, call);
        console.log(`[trace] ${call.stage} raw response: ${artifacts.raw}`);
      }
    });
    const out = await writeJson(requestedOut, output.traceSuite);
    await writeJson(`${requestedOut}.target-planning.json`, {
      report: output.targetPlanning,
      targetPlan: output.targetPlan,
      sourceSummary: output.sourceSummary
    });
    await writeJson(`${requestedOut}.source-inventory.json`, output.sourceBehaviorInventory);
    for (const warning of output.warnings) console.warn(`[trace] ${warning}`);
    console.log(`[trace] ${out}`);
    return;
  }

  if (command === "instrument") {
    const tracePath = requireOption(options, "trace");
    const suite = await readJson(tracePath);
    const report = await instrumentTriggerSpecs({
      sourceRoot: requireOption(options, "sourceRoot"),
      outputRoot: requireOption(options, "outRoot"),
      triggerSpecs: Array.isArray(suite.triggerSpecs) ? suite.triggerSpecs : [],
      force: Boolean(options.force)
    });
    const reportPath = options.report || `${tracePath}.instrumentation.json`;
    const out = await writeJson(reportPath, report);
    console.log(`[instrument] ${JSON.stringify(report.summary)}`);
    console.log(`[instrument] source: ${report.instrumentedRoot}`);
    console.log(`[instrument] report: ${out}`);
    return;
  }

  if (command === "verify-triggers") {
    const suite = await readJson(requireOption(options, "trace"));
    const instrumentation = await readJson(requireOption(options, "instrumentationReport"));
    const report = await verifyTriggerSuite({
      suite,
      instrumentation,
      root: options.root,
      url: options.url,
      path: options.path || "/index.html",
      port: options.port,
      autoBuild: !options.noBuild,
      headed: Boolean(options.headed),
      outputDir: options.outputDir || process.cwd()
    });
    const out = await writeJson(requireOption(options, "out"), report);
    console.log(`[verify-triggers] ${JSON.stringify(report.summary)}`);
    console.log(`[verify-triggers] report: ${out}`);
    return;
  }

  if (command === "repair-traces") {
    const config = await loadConfig(options.config || DEFAULT_CONFIG);
    const tracePath = requireOption(options, "trace");
    const suite = await readJson(tracePath);
    const verification = await readJson(requireOption(options, "verification"));
    const instrumentation = await readJson(
      requireOption(options, "instrumentationReport")
    );
    const output = await repairFailedTraces({
      profile: config.traceAgent,
      sourceRoot: requireOption(options, "sourceRoot"),
      suite,
      verification,
      instrumentation,
      runtimeRoot: options.root,
      path: options.path || "/index.html",
      port: options.port,
      autoBuild: !options.noBuild,
      outputDir: requireOption(options, "runDir"),
      maxRounds: options.maxRounds,
      traceNumbers: parseTraceNumbers(options.traceNumbers)
    });
    const out = await writeJson(requireOption(options, "out"), output.traceSuite);
    console.log(`[repair-traces] ${JSON.stringify(output.report.summary)}`);
    console.log(`[repair-traces] suite: ${out}`);
    console.log(`[repair-traces] report: ${output.reportPath}`);
    return;
  }

  if (command === "replay") {
    const trace = requireOption(options, "trace");
    if (!options.video && !options.videoDir) {
      throw new Error("replay requires --video for one trace or --video-dir for a Trace Suite");
    }
    const artifacts = await replayTraceInput({
      ...options,
      trace,
      outputDir: options.outputDir || process.cwd()
    });
    console.log(`[replay-stage] completed ${artifacts.length} trace(s)`);
    return;
  }

  if (command === "judge") {
    const config = await loadConfig(options.config || DEFAULT_CONFIG);
    const rubric = await readJson(options.rubric || DEFAULT_RUBRIC);
    const output = await judgeVideo({
      profile: config.judge,
      videoPath: requireOption(options, "video"),
      rubric
    });
    const out = await writeJson(requireOption(options, "out"), output.result);
    await writeText(`${out}.raw.txt`, output.rawText);
    console.log(`[judge] ${out}`);
    return;
  }

  if (command === "run") {
    const config = await loadConfig(options.config || DEFAULT_CONFIG);
    const sourceRoot = requireOption(options, "sourceRoot");
    const rubric = await readJson(options.rubric || DEFAULT_RUBRIC);
    const requirements = options.requirements ? await readText(options.requirements) : "";
    if (!options.root && !options.url) {
      throw new Error("run requires --root or --url");
    }
    const result = await runPipeline({
      config,
      sourceRoot,
      rubric,
      requirements,
      options: {
        ...options
      }
    });
    console.log(`[run] completed: ${result.runDir}`);
    console.log(`[run] judged traces: ${result.judgeSuite.results.length}`);
    return;
  }

  throw new Error(`unknown command: ${command}`);
}

function parseTraceNumbers(value) {
  if (value == null || value === true || value === "") return undefined;
  const numbers = String(value)
    .split(",")
    .map((item) => Number(item.trim()));
  if (
    numbers.length === 0 ||
    numbers.some((number) => !Number.isInteger(number) || number < 1)
  ) {
    throw new Error("--trace-numbers must be comma-separated positive integers");
  }
  return [...new Set(numbers)];
}

main().catch((error) => {
  console.error(`[harness] ${error.message}`);
  process.exitCode = 1;
});
