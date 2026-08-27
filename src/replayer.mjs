#!/usr/bin/env node
import { readFile, mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import {
  DEFAULT_DETERMINISM_SEED,
  DEFAULT_FIXED_EPOCH_MS,
  installDeterministicRuntime,
  VirtualTimeline
} from "./deterministic-runtime.mjs";
import { prepareGameRoot } from "./game-preparer.mjs";
import { closeStaticServer, startStaticServer } from "./static-server.mjs";
import {
  fileHasAudio,
  installPageAudioCapture,
  muxReplayAudio,
  probeMediaStreams,
  stopPageAudioCapture,
  writeCapturedAudio
} from "./audio-capture.mjs";
import {
  traceObservation,
  traceTimelineEndMs
} from "./trace-observation.mjs";
import {
  createReplayTimingRecorder,
  probeMediaDurationMs,
  replayTimingSidecarPath
} from "./replay-timing.mjs";
import {
  installTriggerProbeRuntime,
  readTriggerProbeSnapshot
} from "./trigger-probe-runtime.mjs";
import { REPLAY_PROBE_EVIDENCE_VERSION } from "./replay-probe-evidence.mjs";

function usage() {
  console.log(`Usage:
  node src/replayer.mjs --trace demo.trace.json --url http://127.0.0.1:8080/index.html
  node src/replayer.mjs --trace demo.trace.json --root ./game --path /index.html

Options:
  --trace <file>              Trace JSON file.
  --url <url>                 Target URL. Overrides trace.target.url.
  --root <dir>                Serve a local static directory.
  --path <path>               URL path when using --root. Default: /index.html.
  --port <n>                  Static server port. Default: 8080.
  --headed                    Show browser window.
  --browser <chromium>        Browser engine. Currently chromium only.
  --time-scale <n>            1 = realtime, 2 = twice as fast, 0.5 = half speed.
  --output-dir <dir>          Base dir for relative screenshot/video paths.
  --screenshot <file>         Extra screenshot after replay finishes.
  --video <file>              Record video to an exact .webm path.
  --video-dir <dir>           Record browser video to this directory.
  --record-audio              Capture page audio and mux it into the replay video.
  --show-pointer              Draw a non-interactive replay cursor and drag trail.
  --probe-config <file>       Install Probe assertions for this exact recorded replay.
  --probe-output <file>       Write the exact replay's Probe snapshot sidecar.
  --skip-screenshot-events    Preserve event timing without taking in-page screenshots.
  --no-build                  Do not automatically install/build a non-runnable source root.
  --strict                    Fail on unknown events instead of warning.
  --help                      Show this help.
`);
}

function parseArgs(argv) {
  const args = {
    headed: false,
    browser: "chromium",
    port: 8080,
    path: "/index.html",
    timeScale: 1,
    outputDir: process.cwd(),
    strict: false
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`);
      return argv[++i];
    };
    if (a === "--help" || a === "-h") args.help = true;
    else if (a === "--trace") args.trace = next();
    else if (a === "--url") args.url = next();
    else if (a === "--root") args.root = next();
    else if (a === "--path") args.path = next();
    else if (a === "--port") args.port = Number(next());
    else if (a === "--headed") args.headed = true;
    else if (a === "--browser") args.browser = next();
    else if (a === "--time-scale") args.timeScale = Number(next());
    else if (a === "--output-dir") args.outputDir = next();
    else if (a === "--screenshot") args.screenshot = next();
    else if (a === "--video") args.video = next();
    else if (a === "--video-dir") args.videoDir = next();
    else if (a === "--record-audio") args.recordAudio = true;
    else if (a === "--show-pointer") args.showPointer = true;
    else if (a === "--probe-config") args.probeConfig = next();
    else if (a === "--probe-output") args.probeOutput = next();
    else if (a === "--skip-screenshot-events") args.skipScreenshotEvents = true;
    else if (a === "--no-build") args.noBuild = true;
    else if (a === "--strict") args.strict = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help) {
    usage();
    return;
  }
  if (!args.trace) throw new Error("--trace is required");
  if (!Number.isFinite(args.timeScale) || args.timeScale <= 0) {
    throw new Error("--time-scale must be a positive number");
  }
  if (args.video && args.videoDir) {
    throw new Error("use either --video or --video-dir, not both");
  }

  const trace = JSON.parse(await readFile(args.trace, "utf8"));
  validateTrace(trace);
  const probeConfig = args.probeConfig
    ? JSON.parse(await readFile(resolve(args.probeConfig), "utf8"))
    : null;
  if (probeConfig && !args.probeOutput) {
    throw new Error("--probe-config requires --probe-output");
  }

  let server;
  let url = args.url || trace.target?.url;
  if (args.root) {
    const prepared = await prepareGameRoot({
      root: args.root,
      path: args.path,
      autoBuild: !args.noBuild
    });
    server = await startStaticServer(prepared.runtimeRoot, args.port);
    const p = args.path.startsWith("/") ? args.path : `/${args.path}`;
    url = `${server.origin}${p}`;
  }
  if (!url) throw new Error("target URL missing: pass --url, --root, or trace.target.url");

  let playwright;
  try {
    playwright = await import("playwright");
  } catch (err) {
    throw new Error(
      "Playwright is not installed. Run `npm install` inside html_game_eval_harness first."
    );
  }
  if (args.browser !== "chromium") {
    throw new Error("only --browser chromium is currently supported");
  }

  const viewport = trace.viewport || {};
  const width = Number(viewport.width || 1280);
  const height = Number(viewport.height || 720);
  const outputDir = resolve(args.outputDir || process.cwd());
  await mkdir(outputDir, { recursive: true });

  const browser = await playwright.chromium.launch({
    headless: !args.headed,
    args: ["--autoplay-policy=no-user-gesture-required"]
  });
  const contextOptions = {
    viewport: { width, height },
    deviceScaleFactor: Number(viewport.deviceScaleFactor || 1)
  };
  const videoOutputPath = args.video
    ? resolveMaybe(outputDir, args.video)
    : args.videoDir
      ? join(resolve(args.videoDir), `${safeName(trace.name || "replay")}.webm`)
      : undefined;
  if (args.recordAudio && !videoOutputPath) {
    throw new Error("--record-audio requires --video or --video-dir");
  }
  const visualVideoPath = args.recordAudio && videoOutputPath
    ? `${videoOutputPath}.visual.webm`
    : videoOutputPath;
  const audioOutputPath = args.recordAudio && videoOutputPath
    ? `${videoOutputPath}.audio.webm`
    : undefined;
  if (videoOutputPath) {
    await mkdir(dirname(videoOutputPath), { recursive: true });
    contextOptions.recordVideo = {
      dir: dirname(visualVideoPath),
      size: { width, height }
    };
  }
  const context = await browser.newContext(contextOptions);
  const randomSeed = getRandomSeed(trace) ??
    trace.determinism?.probeSeed ??
    DEFAULT_DETERMINISM_SEED;
  const fixedEpochMs = Number(
    trace.determinism?.fixedEpochMs ?? DEFAULT_FIXED_EPOCH_MS
  );
  let page;
  let pageVideoStartMs;
  let pageAudioStartMs;
  let capturedAudio;
  let replayTimingRecorder;
  let replayComplete = false;
  let lastVirtualTimeMs = 0;

  if (args.recordAudio) {
    await installPageAudioCapture(context, () => {
      pageAudioStartMs = performance.now();
    });
  }

  try {
    if (trace.target?.resetStorage) {
      await context.clearCookies();
    }

    pageVideoStartMs = performance.now();
    if (videoOutputPath) {
      replayTimingRecorder = createReplayTimingRecorder({
        now: () => performance.now(),
        recordingStartMs: pageVideoStartMs,
        frameDurationMs: 1000 / Number(trace.timing?.fps || 60)
      });
      replayTimingRecorder.record(0, "recording_requested");
    }
    page = await context.newPage();
    replayTimingRecorder?.record(0, "page_created");
    await installDeterministicRuntime({
      context,
      page,
      seed: randomSeed,
      fixedEpochMs,
      adapterInitScript: trace.determinism?.adapterInitScript
    });
    if (probeConfig) {
      const assertionsByProbeId = Object.fromEntries(
        (probeConfig.probes || []).map((item) => [item.probeId, item.assertion])
      );
      await installTriggerProbeRuntime(context, { assertionsByProbeId });
    }
    console.log(
      `[replay] deterministic runtime seed=${JSON.stringify(String(randomSeed))} ` +
      `epoch=${fixedEpochMs}`
    );
    pageAudioStartMs = undefined;
    await page.goto(url, { waitUntil: trace.target?.waitUntil || "load" });

    if (trace.target?.readySelector) {
      await page.waitForSelector(trace.target.readySelector, {
        state: "visible",
        timeout: Number(trace.target.readyTimeoutMs || 15000)
      });
    }
    if (trace.target?.focusSelector) {
      await focusElement(page, trace.target.focusSelector);
    }
    if (args.showPointer) {
      await installReplayPointer(page);
    }
    replayTimingRecorder?.record(0, "replay_ready");
    const recordTimingAnchor = ({ virtualTimeMs, reason = "timeline_advance" }) => {
      lastVirtualTimeMs = Number(virtualTimeMs) || 0;
      replayTimingRecorder?.record(lastVirtualTimeMs, reason);
    };
    const timelineOptions = {
      wallClockPaced: Boolean(videoOutputPath || args.headed),
      timeScale: args.timeScale,
      onAdvance: ({ virtualTimeMs }) => recordTimingAnchor({ virtualTimeMs })
    };
    const startDelayMs = Number(trace.target?.startDelayMs || 0);
    if (startDelayMs > 0) {
      const startupTimeline = createTraceTimeline(page, trace, {
        ...timelineOptions,
        virtualOffsetMs: 0
      });
      await startupTimeline.advanceBy(startDelayMs);
    }

    await replayEvents(page, trace, {
      timeline: createTraceTimeline(page, trace, {
        ...timelineOptions,
        virtualOffsetMs: startDelayMs
      }),
      outputDir,
      strict: args.strict,
      skipScreenshotEvents: Boolean(args.skipScreenshotEvents),
      onTimingAnchor: recordTimingAnchor
    });

    if (probeConfig) {
      const snapshot = await readTriggerProbeSnapshot(page);
      const probeOutput = resolve(args.probeOutput);
      await mkdir(dirname(probeOutput), { recursive: true });
      await writeFile(probeOutput, `${JSON.stringify({
        version: REPLAY_PROBE_EVIDENCE_VERSION,
        complete: true,
        traceName: trace.name,
        replayExecutionId: probeConfig.replayExecutionId || null,
        videoPath: videoOutputPath || null,
        capturedAtVirtualMs: lastVirtualTimeMs,
        snapshot
      }, null, 2)}\n`);
      console.log(`[replay] probes: ${probeOutput} (${Object.keys(snapshot.records || {}).length} observed)`);
    }

    if (args.screenshot) {
      const out = resolveMaybe(outputDir, args.screenshot);
      await mkdir(dirname(out), { recursive: true });
      await page.screenshot({ path: out, fullPage: false });
    }
    replayTimingRecorder?.record(lastVirtualTimeMs, "replay_complete");
    replayComplete = true;
  } finally {
    try {
      if (args.recordAudio && page) {
        capturedAudio = await stopPageAudioCapture(page);
      }
      const video = page?.video?.();
      await context.close();
      if (video && visualVideoPath) {
        await video.saveAs(visualVideoPath);
        await video.delete().catch(() => {});
      }
      if (args.recordAudio && videoOutputPath && visualVideoPath && audioOutputPath) {
        await writeCapturedAudio(audioOutputPath, capturedAudio);
        const audioOffsetMs = Math.max(
          0,
          Number(pageAudioStartMs || pageVideoStartMs) - Number(pageVideoStartMs || 0)
        );
        await muxReplayAudio({
          visualPath: visualVideoPath,
          audioPath: audioOutputPath,
          outputPath: videoOutputPath,
          audioOffsetMs
        });
        if (!await fileHasAudio(videoOutputPath)) {
          throw new Error(`muxed replay has no audio stream: ${videoOutputPath}`);
        }
        const streams = await probeMediaStreams(videoOutputPath);
        const audio = streams.find((stream) => stream.codec_type === "audio");
        console.log(
          `[replay] audio: ${audio?.codec_name || "unknown"} ` +
          `${audio?.sample_rate || "unknown"}Hz, offset ${Math.round(audioOffsetMs)}ms`
        );
        if (capturedAudio.errors.length) {
          console.warn(`[replay] audio capture warning: ${capturedAudio.errors.join("; ")}`);
        }
        await rm(visualVideoPath, { force: true });
        await rm(audioOutputPath, { force: true });
      }
      if (video && videoOutputPath) {
        const durationMs = await probeMediaDurationMs(videoOutputPath);
        const timingArtifact = replayTimingRecorder && replayComplete
          ? replayTimingRecorder.build({ videoDurationMs: durationMs })
          : null;
        if (timingArtifact) {
          const timingPath = replayTimingSidecarPath(videoOutputPath);
          await writeFile(timingPath, `${JSON.stringify(timingArtifact, null, 2)}\n`);
          console.log(`[replay] timing: ${timingPath} (${timingArtifact.samples.length} anchors)`);
        }
        if (replayTimingRecorder && !replayComplete) {
          console.warn("[replay] timing sidecar omitted because replay did not complete");
        }
        console.log(`[replay] video: ${videoOutputPath}`);
      }
    } finally {
      await context.close().catch(() => {});
      await browser.close();
      await closeStaticServer(server?.server);
    }
  }
}

export function validateTrace(trace) {
  if (!trace || typeof trace !== "object") throw new Error("trace must be an object");
  if (trace.version !== 1) throw new Error("only trace version 1 is supported");
  if (!Array.isArray(trace.events)) throw new Error("trace.events must be an array");
  traceObservation(trace);
}

export function getRandomSeed(trace) {
  const seed = trace.target?.randomSeed ?? trace.randomSeed;
  if (seed == null || seed === "") return null;
  return seed;
}

export function createTraceTimeline(page, trace, {
  wallClockPaced = false,
  timeScale = 1,
  virtualOffsetMs = 0,
  onAdvance = null
} = {}) {
  const fps = Number(trace.timing?.fps || 60);
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new Error("trace timing.fps must be a positive number");
  }
  return new VirtualTimeline(page, {
    frameStepped: true,
    paced: wallClockPaced,
    timeScale,
    frameMs: 1000 / fps,
    virtualOffsetMs,
    onAdvance
  });
}

export async function replayEvents(page, trace, options) {
  const events = normalizeEvents(trace);
  const maxDurationMs = Number(trace.timing?.maxDurationMs || 0);
  const replayEndMs = traceTimelineEndMs(trace);
  if (maxDurationMs > 0 && replayEndMs > maxDurationMs) {
    throw new Error(`trace exceeds maxDurationMs=${maxDurationMs}`);
  }

  let pointer = { x: 0, y: 0 };
  for (const ev of events) {
    await options.timeline.advanceTo(ev.t);
    options.onTimingAnchor?.({
      virtualTimeMs: options.timeline.virtualTimeMs,
      reason: `event_before:${ev.type}`
    });
    try {
      pointer = await dispatchEvent(page, trace, ev, pointer, options);
    } catch (err) {
      if (options.strict) throw err;
      console.warn(`[replay] skipped event at ${ev.t}ms: ${err.message}`);
    }
    options.onTimingAnchor?.({
      virtualTimeMs: options.timeline.virtualTimeMs,
      reason: `event_after:${ev.type}`
    });
  }
  const observation = traceObservation(trace);
  if (observation) {
    console.log(
      `[replay] post-trigger observation ${observation.durationMs}ms ` +
      `through ${observation.endTimeMs}ms`
    );
    await options.timeline.advanceTo(observation.endTimeMs);
    options.onTimingAnchor?.({
      virtualTimeMs: options.timeline.virtualTimeMs,
      reason: "observation_end"
    });
  }
}

function normalizeEvents(trace) {
  const fps = Number(trace.timing?.fps || 60);
  return trace.events
    .map((ev, index) => {
      const t = ev.t != null ? Number(ev.t) : Number(ev.frame) * 1000 / fps;
      if (!Number.isFinite(t) || t < 0) {
        throw new Error(`event ${index} has invalid time`);
      }
      return { ...ev, t, _index: index };
    })
    .sort((a, b) => a.t - b.t || a._index - b._index);
}

async function dispatchEvent(page, trace, ev, pointer, options) {
  switch (ev.type) {
    case "wait":
      return pointer;
    case "marker":
      console.log(`[marker ${ev.t}ms] ${ev.label || ""}`);
      return pointer;
    case "screenshot": {
      if (options.skipScreenshotEvents) return pointer;
      const out = resolveMaybe(options.outputDir, ev.path || `screenshot-${Math.round(ev.t)}.png`);
      await mkdir(dirname(out), { recursive: true });
      await page.screenshot({ path: out, fullPage: false });
      return pointer;
    }
    case "pointer.move": {
      const p = await mapPoint(page, trace, ev);
      await movePointer(
        page,
        pointer,
        p,
        Number(ev.durationMs || 0),
        Number(ev.steps || 0),
        options.timeline
      );
      return p;
    }
    case "pointer.down": {
      const p = await mapPoint(page, trace, ev);
      await page.mouse.move(p.x, p.y);
      await page.mouse.down({ button: buttonName(ev.button) });
      return p;
    }
    case "pointer.up": {
      const p = await mapPoint(page, trace, ev);
      await page.mouse.move(p.x, p.y);
      await page.mouse.up({ button: buttonName(ev.button) });
      return p;
    }
    case "pointer.click": {
      const p = await mapPoint(page, trace, ev);
      await page.mouse.move(p.x, p.y);
      await page.mouse.down({ button: buttonName(ev.button) });
      await options.timeline.advanceBy(Number(ev.durationMs || 35));
      await page.mouse.up({ button: buttonName(ev.button) });
      return p;
    }
    case "wheel":
      await page.mouse.wheel(Number(ev.deltaX || 0), Number(ev.deltaY || 0));
      return pointer;
    case "key.down":
      await page.keyboard.down(keyName(ev));
      return pointer;
    case "key.up":
      await page.keyboard.up(keyName(ev));
      return pointer;
    case "key.press":
      await page.keyboard.down(keyName(ev));
      await options.timeline.advanceBy(Number(ev.durationMs || 35));
      await page.keyboard.up(keyName(ev));
      return pointer;
    default:
      throw new Error(`unknown event type ${JSON.stringify(ev.type)}`);
  }
}

async function movePointer(page, from, to, durationMs, steps, timeline) {
  if (!durationMs || durationMs <= 0) {
    await page.mouse.move(to.x, to.y);
    return;
  }
  const count = Math.max(1, steps || Math.ceil(durationMs / 16));
  for (let i = 1; i <= count; i++) {
    const r = i / count;
    const p = {
      x: from.x + (to.x - from.x) * r,
      y: from.y + (to.y - from.y) * r
    };
    await page.mouse.move(p.x, p.y);
    await timeline.advanceBy(durationMs / count);
  }
}

async function mapPoint(page, trace, ev) {
  const coords = trace.coordinates || { space: "viewport" };
  const x = Number(ev.x);
  const y = Number(ev.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error("pointer event requires numeric x/y");
  }
  if (coords.space === "element") {
    const selector = coords.selector || "canvas";
    const box = await page.locator(selector).boundingBox();
    if (!box) throw new Error(`cannot locate coordinate element: ${selector}`);
    const logicalW = Number(coords.width || trace.viewport?.width || box.width);
    const logicalH = Number(coords.height || trace.viewport?.height || box.height);
    return {
      x: box.x + x / logicalW * box.width,
      y: box.y + y / logicalH * box.height
    };
  }
  if (coords.space === "viewport" || !coords.space) {
    return { x, y };
  }
  throw new Error(`unknown coordinates.space ${coords.space}`);
}

export async function focusElement(page, selector) {
  await page.locator(selector).evaluate((el) => {
    if (el instanceof HTMLElement) {
      if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
      el.focus();
    }
  }).catch(async () => {
    await page.locator(selector).click({ position: { x: 1, y: 1 }, trial: false });
  });
}

export async function installReplayPointer(page) {
  await page.evaluate(() => {
    if (document.querySelector("[data-replay-pointer-root]")) return;

    const root = document.createElement("div");
    root.dataset.replayPointerRoot = "true";
    Object.assign(root.style, {
      position: "fixed",
      inset: "0",
      pointerEvents: "none",
      zIndex: "2147483647",
      overflow: "hidden",
      contain: "strict"
    });

    const trail = document.createElement("div");
    trail.dataset.replayPointerTrail = "true";
    const cursor = document.createElement("div");
    cursor.dataset.replayPointerCursor = "true";
    Object.assign(cursor.style, {
      position: "absolute",
      width: "18px",
      height: "18px",
      marginLeft: "-9px",
      marginTop: "-9px",
      borderRadius: "50%",
      border: "3px solid white",
      boxSizing: "border-box",
      background: "#1677ff",
      boxShadow: "0 0 0 2px rgba(0,0,0,.85), 0 0 8px rgba(0,0,0,.8)",
      display: "none"
    });
    root.append(trail, cursor);
    document.documentElement.append(root);

    let pressed = false;
    let trailCount = 0;
    const position = (element, x, y) => {
      element.style.left = `${x}px`;
      element.style.top = `${y}px`;
    };
    const addTrailPoint = (x, y) => {
      const dot = document.createElement("div");
      dot.dataset.replayPointerTrailPoint = "true";
      Object.assign(dot.style, {
        position: "absolute",
        left: `${x}px`,
        top: `${y}px`,
        width: "8px",
        height: "8px",
        marginLeft: "-4px",
        marginTop: "-4px",
        borderRadius: "50%",
        background: "#ff3b30",
        border: "1px solid white",
        boxSizing: "border-box",
        boxShadow: "0 0 0 1px rgba(0,0,0,.7)"
      });
      trail.append(dot);
      trailCount++;
      while (trailCount > 80 && trail.firstElementChild) {
        trail.firstElementChild.remove();
        trailCount--;
      }
    };

    window.addEventListener("mousemove", (event) => {
      cursor.style.display = "block";
      position(cursor, event.clientX, event.clientY);
      if (pressed) addTrailPoint(event.clientX, event.clientY);
    }, true);
    window.addEventListener("mousedown", (event) => {
      pressed = true;
      trail.replaceChildren();
      trailCount = 0;
      cursor.style.width = "24px";
      cursor.style.height = "24px";
      cursor.style.marginLeft = "-12px";
      cursor.style.marginTop = "-12px";
      cursor.style.background = "#ff3b30";
      position(cursor, event.clientX, event.clientY);
      addTrailPoint(event.clientX, event.clientY);
    }, true);
    window.addEventListener("mouseup", (event) => {
      if (pressed) addTrailPoint(event.clientX, event.clientY);
      pressed = false;
      cursor.style.width = "18px";
      cursor.style.height = "18px";
      cursor.style.marginLeft = "-9px";
      cursor.style.marginTop = "-9px";
      cursor.style.background = "#1677ff";
      position(cursor, event.clientX, event.clientY);
    }, true);
  });
}

function keyName(ev) {
  const key = ev.key ?? ev.keycode;
  if (!key) throw new Error("key event requires key");
  const raw = String(key);
  const aliases = {
    UP: "ArrowUp",
    DOWN: "ArrowDown",
    LEFT: "ArrowLeft",
    RIGHT: "ArrowRight",
    SPACE: "Space",
    ENTER: "Enter",
    ESCAPE: "Escape",
    CTRL: "Control"
  };
  return aliases[raw.toUpperCase()] || raw;
}

function buttonName(button) {
  const raw = String(button || "left").toLowerCase();
  if (["left", "right", "middle"].includes(raw)) return raw;
  throw new Error(`unsupported pointer button: ${button}`);
}

function resolveMaybe(base, p) {
  return resolve(base, p);
}

function safeName(name) {
  return String(name).replace(/[^a-z0-9_.-]+/gi, "_").slice(0, 80) || "replay";
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
  main().catch((err) => {
    console.error(`[replay] ${err.message}`);
    process.exit(1);
  });
}
