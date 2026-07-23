#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { parseArgs, requireOption } from "./src/args.mjs";
import { loadConfig } from "./src/config.mjs";
import { readJson, writeJson, writeText } from "./src/files.mjs";
import { generateTrace } from "./src/trace-agent.mjs";
import { writeTraceCallArtifacts } from "./src/trace-artifacts.mjs";
import { replayTraceInput } from "./src/replay-stage.mjs";
import { judgeVideo } from "./src/vlm-judge.mjs";
import { runPipeline } from "./src/pipeline.mjs";

const DEFAULT_RUBRIC = fileURLToPath(new URL("./examples/rubric.default.json", import.meta.url));
const DEFAULT_CONFIG = fileURLToPath(new URL("./config.json", import.meta.url));

function usage() {
  console.log(`HTML Game Eval Harness

Commands:
  node cli.mjs trace  --source-root ./game/source --out trace-suite.json [--root ./game/source]
  node cli.mjs replay --trace trace-suite.json --root ./dist --path /index.html --video-dir ./replays
  node cli.mjs judge  --video replay.webm --out judge.json [--rubric rubric.json]
  node cli.mjs run    --source-root ./game/source --root ./dist --path /index.html --run-dir ./runs/demo

Common options:
  --config <file>         API profile configuration. Defaults to project config.json.
  --source-root <dir>     Game source directory supplied to Trace Agent.
  --root <dir>            Runtime root to build/probe; trace defaults to --source-root.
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

  if (command === "trace") {
    const config = await loadConfig(options.config || DEFAULT_CONFIG);
    const sourceRoot = requireOption(options, "sourceRoot");
    const requestedOut = requireOption(options, "out");
    const output = await generateTrace({
      profile: config.traceAgent,
      sourceRoot,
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
    for (const warning of output.warnings) console.warn(`[trace] ${warning}`);
    console.log(`[trace] ${out}`);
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
    if (!options.root && !options.url) {
      throw new Error("run requires --root or --url");
    }
    const result = await runPipeline({
      config,
      sourceRoot,
      rubric,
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

main().catch((error) => {
  console.error(`[harness] ${error.message}`);
  process.exitCode = 1;
});
