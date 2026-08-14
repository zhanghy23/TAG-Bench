#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, requireOption } from "./src/args.mjs";
import { loadConfig } from "./src/config.mjs";
import { readJson, readText, writeJson, writeText } from "./src/files.mjs";
import {
  generateTargets,
  generateTrace,
  replanTraceProbes
} from "./src/trace-agent.mjs";
import { generateGameProject } from "./src/game-generator.mjs";
import { writeTraceCallArtifacts } from "./src/trace-artifacts.mjs";
import { replayTraceInput } from "./src/replay-stage.mjs";
import { judgeVideo } from "./src/vlm-judge.mjs";
import { runPipeline } from "./src/pipeline.mjs";
import { instrumentTriggerSpecs } from "./src/trigger-instrumenter.mjs";
import { verifyTriggerSuite } from "./src/trigger-verifier.mjs";
import { repairFailedTraces } from "./src/trace-repair.mjs";
import { resolveTriggerFailures } from "./src/trigger-resolution.mjs";
import { rankTraceSuite } from "./src/trace-ranking.mjs";
import {
  runAdaptiveTraceSelection
} from "./src/adaptive-trace-selection.mjs";
import { runWaveTraceSelection } from "./src/wave-trace-selection.mjs";
import {
  optimizeFinalTraceSelection
} from "./src/final-trace-optimizer.mjs";
import {
  judgeFinalTraceSuite
} from "./src/final-suite-judge.mjs";
import {
  continueLlmProbeInstrumentation
} from "./src/llm-probe-continuation.mjs";

const DEFAULT_RUBRIC = fileURLToPath(new URL("./examples/rubric.default.json", import.meta.url));
const DEFAULT_CONFIG = fileURLToPath(new URL("./config.json", import.meta.url));

function usage() {
  console.log(`HTML Game Eval Harness

Commands:
  node cli.mjs targets --source-root ./game/source --out targets.json
  node cli.mjs generate-game --targets targets.json --out-root ./generated-game/source [--force]
  node cli.mjs trace  --source-root ./game/source --out trace-suite.json [--targets targets.json | --requirements requirements.md] [--root ./game/source] [--llm-instrument-out-root ./instrumented] [--resume]
  node cli.mjs replan-probes --trace trace-suite.json --source-root ./game/source --out replanned-suite.json --out-root ./instrumented [--trace-numbers 10,27]
  node cli.mjs instrument-llm --trace trace-suite.json --source-root ./game/source --out-root ./instrumented [--conversation-prefix trace-suite.json]
  node cli.mjs instrument --trace trace-suite.json --source-root ./game/source --out-root ./instrumented
  node cli.mjs resolve-triggers --targets targets.json --trace trace-suite.json --instrumentation-report report.json --source-root ./game/source --run-dir ./resolved
  node cli.mjs rank-traces --trace trace-suite.json --out trace-ranking.json
  node cli.mjs select-traces --trace trace-suite.json --instrumentation-report report.json --source-root ./game/source --run-dir ./selection --out selected-suite.json [--retry-report ./previous/selection-report.json] [--checkpoint-only]
  node cli.mjs optimize-traces --trace trace-suite.json --selection-report selection-report.json --instrumentation-report report.json --out final-suite.json --report final-selection.json --instrumentation-out final-instrumentation.json
  node cli.mjs verify-triggers --trace trace-suite.json --instrumentation-report report.json --out verification.json
  node cli.mjs repair-traces --trace trace-suite.json --verification verification.json --instrumentation-report report.json --source-root ./game/source --run-dir ./repairs --out repaired-suite.json
  node cli.mjs replay --trace trace-suite.json --root ./dist --path /index.html --video-dir ./replays
  node cli.mjs judge  --video replay.webm --out judge.json [--rubric rubric.json]
  node cli.mjs judge-final-suite --trace final-suite.json --selection-report final-selection.json --video-dir ./replays --run-dir ./final-judge --out final-vlm-report.json [--resume]
  node cli.mjs run    --source-root ./game/source --root ./dist --path /index.html --run-dir ./runs/demo [--requirements requirements.md]

Common options:
  --config <file>         API profile configuration. Defaults to project config.json.
  --source-root <dir>     Game source directory supplied to Trace Agent.
  --requirements <file>   Optional original game-generation requirements (text or Markdown).
  --targets <file>        Existing target plan used by game generation or trace generation.
  --out-root <dir>        Output source directory for generation or instrumentation.
  --llm-instrument-out-root <dir>
                          Enable the fourth trace-generation call and write an LLM-instrumented source copy.
  --llm-instrument-report <file>
                          Fourth-stage instrumentation report. Defaults beside the trace suite.
  --conversation-prefix <path>
                          Prefix of saved trace/probe-plan artifacts. Defaults to --trace.
  --report <file>         Trigger instrumentation report path.
  --instrumentation-report <file>
                          Existing report produced by the instrument command.
  --selection-report <file>
                          Completed report produced by select-traces.
  --working-trace <file>  Working Trace Suite containing accepted repairs. Defaults to the selection report artifact.
  --instrumentation-out <file>
                          Optimized instrumentation report aligned to the final Trace Suite.
  --verification <file>   Existing report produced by verify-triggers.
  --trace-numbers <list>  One-based trace numbers, comma separated. Verify default: all; repair default: all failed.
  --max-rounds <n>        Maximum repair replay ceiling. Trigger default: 2; Trace default: 8, hard cap: 18.
  --repair-waves <n>      Ordinary repair waves after discovery. Values above 1 are normalized
                          to one Wave 1; default: 1. A one-shot trigger-condition injection Wave 2
                          runs afterward for targets that remain uncovered.
  --repair-rounds-per-wave <n>
                          Maximum cumulative replays per target in each repair wave. Default: 3.
  --donor-limit <n>       Maximum verified donor variants shown to the repair planner. Default: 5.
  --legacy-selection      Use the original immediate-repair selection scheduler.
  --run-dir <dir>         Directory for resolution, selection, repair, and audit artifacts.
  --resume                Resume trace generation from saved batch artifacts, or resume a selection/judging run.
  --retry-report <file>   Start a new wave run containing only unresolved, still-uncovered traces from a prior report.
  --checkpoint-only       With --retry-report, inherit prior coverage and run only direct-injection Wave 2
                          (legacy option name retained for compatibility).
  --force                 Replace an existing generated or instrumented output root.
  --root <dir>            Runtime root to build/probe; targets/trace default to --source-root.
  --url <url>             Runtime URL to probe instead of serving a local root.
  --rubric <file>         Judge rubric. Defaults to examples/rubric.default.json.
  --headed               Show the browser during replay.
  --video-dir <dir>       Output directory for Trace Suite replay videos.
  --trace-dir <dir>       Output directory for split v1 trace files.
  --screenshot-dir <dir>  Output directory for final Trace Suite frames.
  --record-audio          Capture page music and sound effects into replay videos.
  --show-pointer          Draw a visible cursor and held-drag trail in replay video.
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
    if (options.requirements) {
      throw new Error("targets uses mature game source only; --requirements is not supported");
    }
    const output = await generateTargets({
      profile: config.traceAgent,
      sourceRoot,
      onCall: async (call) => {
        const artifacts = await writeTraceCallArtifacts(requestedOut, call);
        console.log(`[targets] ${call.stage} raw response: ${artifacts.raw}`);
      }
    });
    const out = await writeJson(requestedOut, output.targetPlan);
    const rawTargetsOut = await writeJson(
      `${requestedOut}.raw-targets.json`,
      output.rawTargetPlan
    );
    const pruningOut = await writeJson(
      `${requestedOut}.pruning.json`,
      output.targetPruning
    );
    await writeJson(`${requestedOut}.planning.json`, {
      report: output.targetPlanning,
      rawTargetPlan: output.rawTargetPlan,
      targetPruning: output.targetPruning,
      targetPlan: output.targetPlan,
      sourceSummary: output.sourceSummary,
      determinism: { status: "not-run", reason: "source-only target discovery" }
    });
    await writeJson(`${requestedOut}.source-inventory.json`, output.sourceBehaviorInventory);
    await writeText(`${requestedOut}.raw.txt`, output.rawText);
    for (const warning of output.warnings) console.warn(`[targets] ${warning}`);
    console.log(
      `[targets] curated ${output.targets.length} target(s) from ` +
      `${output.rawTargetPlan.targets.length} raw target(s)`
    );
    console.log(`[targets] raw target plan: ${rawTargetsOut}`);
    console.log(`[targets] pruning audit: ${pruningOut}`);
    console.log(`[targets] output: ${out}`);
    return;
  }

  if (command === "generate-game") {
    const config = await loadConfig(options.config || DEFAULT_CONFIG);
    const targetsPath = requireOption(options, "targets");
    const outputRoot = requireOption(options, "outRoot");
    const targetPlan = await readJson(targetsPath);
    console.log(
      `[generate-game] generating TypeScript game from ${targetPlan.targets?.length || 0} requirement(s)`
    );
    const output = await generateGameProject({
      profile: config.gameGenerator,
      targetPlan,
      outputRoot,
      force: Boolean(options.force)
    });
    const rawPath = await writeText(`${outputRoot}.generation.raw.txt`, output.rawText);
    const reportPath = await writeJson(`${outputRoot}.generation.json`, {
      version: output.version,
      outputRoot: output.outputRoot,
      project: output.project,
      specification: output.specification,
      model: config.gameGenerator.model,
      rawResponsePath: rawPath
    });
    console.log(`[generate-game] wrote ${output.project.fileCount} file(s) to ${output.outputRoot}`);
    console.log(`[generate-game] report: ${reportPath}`);
    return;
  }

  if (command === "trace") {
    const config = await loadConfig(options.config || DEFAULT_CONFIG);
    const sourceRoot = requireOption(options, "sourceRoot");
    const requestedOut = requireOption(options, "out");
    const targetPlan = options.targets ? await readJson(options.targets) : undefined;
    const requirements =
      !targetPlan && options.requirements ? await readText(options.requirements) : "";
    if (targetPlan && options.requirements) {
      console.warn("[trace] --requirements is ignored when --targets is supplied");
    }
    if (options.resume && options.force) {
      throw new Error("trace generation cannot use --resume and --force together");
    }
    const output = await generateTrace({
      profile: config.traceAgent,
      sourceRoot,
      requirements,
      targetPlan,
      runtimeRoot: options.root || sourceRoot,
      url: options.url,
      path: options.path || "/index.html",
      port: options.port,
      autoBuild: !options.noBuild,
      determinismArtifactDir: `${requestedOut}.determinism`,
      instrumentationOutputRoot: options.llmInstrumentOutRoot,
      instrumentationForce: Boolean(options.force),
      resume: Boolean(options.resume),
      resumePrefix: requestedOut,
      onCall: async (call) => {
        const artifacts = await writeTraceCallArtifacts(requestedOut, call);
        console.log(`[trace] ${call.stage} raw response: ${artifacts.raw}`);
      }
    });
    const out = await writeJson(requestedOut, output.traceSuite);
    await writeJson(`${requestedOut}.target-planning.json`, {
      report: output.targetPlanning,
      rawTargetPlan: output.rawTargetPlan,
      targetPruning: output.targetPruning,
      targetPlan: output.targetPlan,
      sourceSummary: output.sourceSummary,
      inputTargets: options.targets || null
    });
    if (output.sourceBehaviorInventory) {
      await writeJson(`${requestedOut}.source-inventory.json`, output.sourceBehaviorInventory);
    }
    if (output.instrumentation) {
      const instrumentationPath = await writeJson(
        options.llmInstrumentReport || `${requestedOut}.llm-instrumentation.json`,
        output.instrumentation
      );
      console.log(
        `[trace] LLM instrumentation: ${JSON.stringify(output.instrumentation.summary)}`
      );
      console.log(`[trace] instrumented source: ${output.instrumentation.instrumentedRoot}`);
      console.log(`[trace] instrumentation report: ${instrumentationPath}`);
    }
    for (const warning of output.warnings) console.warn(`[trace] ${warning}`);
    console.log(`[trace] ${out}`);
    return;
  }

  if (command === "instrument-llm") {
    const config = await loadConfig(options.config || DEFAULT_CONFIG);
    const tracePath = requireOption(options, "trace");
    const conversationPrefix = options.conversationPrefix || tracePath;
    const output = await continueLlmProbeInstrumentation({
      profile: config.traceAgent,
      suite: await readJson(tracePath),
      conversationPrefix,
      sourceRoot: requireOption(options, "sourceRoot"),
      outputRoot: requireOption(options, "outRoot"),
      force: Boolean(options.force),
      autoBuild: !options.noBuild,
      path: options.path || "/index.html",
      onCall: async (call) => {
        const artifacts = await writeTraceCallArtifacts(conversationPrefix, call);
        console.log(`[instrument-llm] ${call.stage} raw response: ${artifacts.raw}`);
      }
    });
    const reportPath =
      options.report ||
      options.llmInstrumentReport ||
      `${tracePath}.llm-instrumentation.json`;
    const report = await writeJson(reportPath, output.instrumentation);
    console.log(
      `[instrument-llm] ${JSON.stringify(output.instrumentation.summary)}`
    );
    console.log(
      `[instrument-llm] source: ${output.instrumentation.instrumentedRoot}`
    );
    console.log(`[instrument-llm] report: ${report}`);
    return;
  }

  if (command === "replan-probes") {
    const config = await loadConfig(options.config || DEFAULT_CONFIG);
    const tracePath = requireOption(options, "trace");
    const requestedOut = requireOption(options, "out");
    const output = await replanTraceProbes({
      profile: config.traceAgent,
      suite: await readJson(tracePath),
      sourceRoot: requireOption(options, "sourceRoot"),
      instrumentationOutputRoot: requireOption(options, "outRoot"),
      instrumentationForce: Boolean(options.force),
      autoBuild: !options.noBuild,
      path: options.path || "/index.html",
      traceNumbers: parseTraceNumbers(options.traceNumbers),
      onCall: async (call) => {
        const artifacts = await writeTraceCallArtifacts(requestedOut, call);
        console.log(`[replan-probes] ${call.stage} raw response: ${artifacts.raw}`);
      }
    });
    const suitePath = await writeJson(requestedOut, output.traceSuite);
    const reportPath = await writeJson(
      options.report || `${requestedOut}.llm-instrumentation.json`,
      output.instrumentation
    );
    for (const warning of output.warnings) {
      console.warn(`[replan-probes] ${warning}`);
    }
    console.log(`[replan-probes] ${JSON.stringify(output.instrumentation.summary)}`);
    console.log(`[replan-probes] suite: ${suitePath}`);
    console.log(`[replan-probes] source: ${output.instrumentation.instrumentedRoot}`);
    console.log(`[replan-probes] report: ${reportPath}`);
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

  if (command === "resolve-triggers") {
    const config = await loadConfig(options.config || DEFAULT_CONFIG);
    const sourceRoot = requireOption(options, "sourceRoot");
    const runDir = resolve(requireOption(options, "runDir"));
    const outputRoot = options.outRoot
      ? resolve(options.outRoot)
      : resolve(runDir, "instrumented-source");
    const output = await resolveTriggerFailures({
      profile: config.traceAgent,
      targetPlan: await readJson(requireOption(options, "targets")),
      suite: await readJson(requireOption(options, "trace")),
      instrumentation: await readJson(
        requireOption(options, "instrumentationReport")
      ),
      sourceRoot,
      outputRoot,
      maxRounds: options.maxRounds,
      onCall: async (call) => {
        const artifacts = await writeTraceCallArtifacts(
          resolve(runDir, "trigger-resolution"),
          call
        );
        console.log(`[resolve-triggers] ${call.traceName} raw response: ${artifacts.raw}`);
      }
    });
    const targetsPath = await writeJson(
      resolve(runDir, "targets.json"),
      output.targetPlan
    );
    const tracePath = await writeJson(
      resolve(runDir, "trace-suite.json"),
      output.traceSuite
    );
    const instrumentationPath = await writeJson(
      resolve(runDir, "instrumentation.json"),
      output.instrumentation
    );
    const reportPath = await writeJson(
      resolve(runDir, "resolution-report.json"),
      output.report
    );
    console.log(`[resolve-triggers] ${JSON.stringify({
      status: output.report.status,
      removed: output.report.removed.length,
      repaired: output.report.repairs.filter((item) => item.status === "repaired").length,
      unresolved: output.report.unresolved.length,
      traces: output.traceSuite.traces.length,
      instrumented: output.instrumentation.summary.instrumented || 0
    })}`);
    console.log(`[resolve-triggers] targets: ${targetsPath}`);
    console.log(`[resolve-triggers] suite: ${tracePath}`);
    console.log(`[resolve-triggers] source: ${output.instrumentation.instrumentedRoot}`);
    console.log(`[resolve-triggers] instrumentation: ${instrumentationPath}`);
    console.log(`[resolve-triggers] report: ${reportPath}`);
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
      outputDir: options.outputDir || process.cwd(),
      traceNumbers: parseTraceNumbers(options.traceNumbers)
    });
    const out = await writeJson(requireOption(options, "out"), report);
    console.log(`[verify-triggers] ${JSON.stringify(report.summary)}`);
    console.log(`[verify-triggers] report: ${out}`);
    return;
  }

  if (command === "rank-traces") {
    const report = rankTraceSuite(
      await readJson(requireOption(options, "trace"))
    );
    const out = await writeJson(requireOption(options, "out"), report);
    console.log(`[rank-traces] ${JSON.stringify(report.summary)}`);
    console.log(`[rank-traces] report: ${out}`);
    return;
  }

  if (command === "select-traces") {
    const config = await loadConfig(options.config || DEFAULT_CONFIG);
    const useLegacySelection = Boolean(options.legacySelection || options.resume);
    if (options.resume && !options.legacySelection) {
      console.warn(
        "[select-traces] --resume uses the legacy scheduler; wave runs require a new --run-dir"
      );
    }
    const selectionRunner = useLegacySelection
      ? runAdaptiveTraceSelection
      : runWaveTraceSelection;
    const output = await selectionRunner({
      profile: config.traceAgent,
      sourceRoot: requireOption(options, "sourceRoot"),
      suite: await readJson(requireOption(options, "trace")),
      instrumentation: await readJson(
        requireOption(options, "instrumentationReport")
      ),
      runtimeRoot: options.root,
      url: options.url,
      path: options.path || "/index.html",
      port: options.port,
      autoBuild: !options.noBuild,
      headed: Boolean(options.headed),
      outputDir: requireOption(options, "runDir"),
      maxRounds: options.maxRounds,
      repairWaves: options.repairWaves,
      repairRoundsPerWave: options.repairRoundsPerWave,
      donorLimit: options.donorLimit,
      retryReportPath: options.retryReport,
      checkpointOnly: Boolean(options.checkpointOnly),
      traceNumbers: parseTraceNumbers(options.traceNumbers),
      resume: Boolean(options.resume)
    });
    const out = await writeJson(
      requireOption(options, "out"),
      output.traceSuite
    );
    console.log(`[select-traces] ${JSON.stringify(output.report.summary)}`);
    console.log(`[select-traces] status: ${output.report.status}`);
    console.log(`[select-traces] suite: ${out}`);
    console.log(`[select-traces] report: ${output.reportPath}`);
    console.log(
      `[select-traces] instrumentation: ${output.instrumentationPath}`
    );
    if (output.report.status !== "completed") {
      console.warn(
        `[select-traces] ${output.report.summary.uncoveredProbes} instrumented probe(s) remain uncovered`
      );
    }
    return;
  }

  if (command === "optimize-traces") {
    const tracePath = requireOption(options, "trace");
    const selectionReportPath = requireOption(options, "selectionReport");
    const selectionReport = await readJson(selectionReportPath);
    const workingTracePath =
      options.workingTrace ||
      selectionReport.artifacts?.workingSuite;
    if (!workingTracePath) {
      throw new Error(
        "--working-trace is required when the selection report has no workingSuite artifact"
      );
    }
    const output = await optimizeFinalTraceSelection({
      suite: await readJson(tracePath),
      workingSuite: await readJson(workingTracePath),
      instrumentation: await readJson(
        requireOption(options, "instrumentationReport")
      ),
      selectionReport,
      selectionReportPath
    });
    const suitePath = await writeJson(
      requireOption(options, "out"),
      output.traceSuite
    );
    const instrumentationPath = await writeJson(
      requireOption(options, "instrumentationOut"),
      output.instrumentation
    );
    output.report.artifacts = {
      traceSuite: suitePath,
      instrumentation: instrumentationPath
    };
    const reportPath = await writeJson(
      requireOption(options, "report"),
      output.report
    );
    output.report.artifacts.report = reportPath;
    await writeJson(reportPath, output.report);
    console.log(
      "[optimize-traces] " + JSON.stringify(output.report.summary)
    );
    console.log("[optimize-traces] suite: " + suitePath);
    console.log("[optimize-traces] report: " + reportPath);
    console.log(
      "[optimize-traces] instrumentation: " + instrumentationPath
    );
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

  if (command === "judge-final-suite") {
    const config = await loadConfig(options.config || DEFAULT_CONFIG);
    const report = await judgeFinalTraceSuite({
      profile: config.judge,
      suite: await readJson(requireOption(options, "trace")),
      selectionReport: await readJson(requireOption(options, "selectionReport")),
      videoDir: requireOption(options, "videoDir"),
      runDir: requireOption(options, "runDir"),
      resume: Boolean(options.resume),
      onProgress(event) {
        const rank = `${event.index + 1}/${event.total}`;
        if (event.type === "judging") {
          console.log(`[judge-final-suite] ${rank} ${event.trace.name}: judging ${event.targetCount} target(s) in ${event.batchCount} batch(es), video ${event.durationMs}ms`);
        } else if (event.type === "judging_batch") {
          console.log(`[judge-final-suite] ${rank} ${event.trace.name}: batch ${event.batchIndex + 1}/${event.batchCount}, ${event.targetCount} target(s)`);
        } else if (event.type === "resumed_batch") {
          console.log(`[judge-final-suite] ${rank} ${event.trace.name}: resumed batch ${event.batchIndex + 1}/${event.batchCount}`);
        } else if (event.type === "resumed") {
          console.log(`[judge-final-suite] ${rank} ${event.trace.name}: resumed`);
        } else if (event.type === "completed") {
          const passed = event.result.targetResults.filter((item) => item.status === "pass").length;
          console.log(`[judge-final-suite] ${rank} ${event.trace.name}: ${passed}/${event.result.targetResults.length} target judgment(s) passed`);
        }
      }
    });
    report.model = config.judge.model;
    const out = await writeJson(requireOption(options, "out"), report);
    console.log(`[judge-final-suite] ${JSON.stringify(report.summary)}`);
    console.log(`[judge-final-suite] report: ${out}`);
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
