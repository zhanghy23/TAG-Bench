#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, requireOption } from "./src/args.mjs";
import { loadConfig } from "./src/config.mjs";
import { readJson, writeJson, writeText } from "./src/files.mjs";
import { generateTrace } from "./src/trace-agent.mjs";
import { replayTrace } from "./src/replay-stage.mjs";
import { judgeVideo } from "./src/vlm-judge.mjs";
import { runPipeline } from "./src/pipeline.mjs";

const DEFAULT_RUBRIC = fileURLToPath(new URL("./examples/rubric.default.json", import.meta.url));
const DEFAULT_CONFIG = fileURLToPath(new URL("./config.json", import.meta.url));

function usage() {
  console.log(`HTML Game Eval Harness

Commands:
  node cli.mjs trace  --source-root ./game/source --out trace.json [--config config.json]
  node cli.mjs replay --trace trace.json --root ./dist --path /index.html --video replay.webm
  node cli.mjs judge  --video replay.webm --out judge.json [--rubric rubric.json]
  node cli.mjs run    --source-root ./game/source --root ./dist --path /index.html --run-dir ./runs/demo

Common options:
  --config <file>         API profile configuration. Defaults to project config.json.
  --source-root <dir>     Game source directory supplied to Trace Agent.
  --rubric <file>         Judge rubric. Defaults to examples/rubric.default.json.
  --headed               Show the browser during replay.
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
    const output = await generateTrace({ profile: config.traceAgent, sourceRoot });
    const out = await writeJson(requireOption(options, "out"), output.trace);
    await writeText(`${out}.raw.txt`, output.rawText);
    console.log(`[trace] ${out}`);
    return;
  }

  if (command === "replay") {
    const trace = requireOption(options, "trace");
    const video = requireOption(options, "video");
    await replayTrace({ ...options, trace, video, outputDir: options.outputDir || process.cwd() });
    console.log(`[replay-stage] ${resolve(video)}`);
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
    console.log(`[run] score: ${result.judge.overallScore}`);
    return;
  }

  throw new Error(`unknown command: ${command}`);
}

main().catch((error) => {
  console.error(`[harness] ${error.message}`);
  process.exitCode = 1;
});
