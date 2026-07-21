#!/usr/bin/env node
import { createServer } from "node:http";
import { readFile, stat, mkdir } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { extname, join, resolve, dirname, basename } from "node:path";
import { performance } from "node:perf_hooks";
import { prepareGameRoot } from "./game-preparer.mjs";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav"
};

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
    url = `http://127.0.0.1:${args.port}${p}`;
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
  if (videoOutputPath) {
    await mkdir(dirname(videoOutputPath), { recursive: true });
    contextOptions.recordVideo = {
      dir: dirname(videoOutputPath),
      size: { width, height }
    };
  }
  const context = await browser.newContext(contextOptions);
  const randomSeed = getRandomSeed(trace);
  if (randomSeed != null) {
    await context.addInitScript({ content: seededRandomInitScript(randomSeed) });
    console.log(`[replay] Math.random seeded with ${JSON.stringify(String(randomSeed))}`);
  }
  let page;

  try {
    if (trace.target?.resetStorage) {
      await context.clearCookies();
      const cleanupPage = await context.newPage();
      try {
        await cleanupPage.goto(url, { waitUntil: "domcontentloaded" });
        await cleanupPage.evaluate(() => {
          localStorage.clear();
          sessionStorage.clear();
        });
      } finally {
        await cleanupPage.close();
      }
    }

    page = await context.newPage();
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
    if (trace.target?.startDelayMs) {
      await sleep(Number(trace.target.startDelayMs));
    }

    await replayEvents(page, trace, {
      timeScale: args.timeScale,
      outputDir,
      strict: args.strict
    });

    if (args.screenshot) {
      const out = resolveMaybe(outputDir, args.screenshot);
      await mkdir(dirname(out), { recursive: true });
      await page.screenshot({ path: out, fullPage: false });
    }
  } finally {
    const video = page?.video?.();
    await context.close();
    if (video && videoOutputPath) {
      await video.saveAs(videoOutputPath);
      await video.delete().catch(() => {});
      console.log(`[replay] video: ${videoOutputPath}`);
    }
    await browser.close();
    if (server) await new Promise((resolveClose) => server.close(resolveClose));
  }
}

function validateTrace(trace) {
  if (!trace || typeof trace !== "object") throw new Error("trace must be an object");
  if (trace.version !== 1) throw new Error("only trace version 1 is supported");
  if (!Array.isArray(trace.events)) throw new Error("trace.events must be an array");
}

function getRandomSeed(trace) {
  const seed = trace.target?.randomSeed ?? trace.randomSeed;
  if (seed == null || seed === "") return null;
  return seed;
}

function seededRandomInitScript(seed) {
  return `
(() => {
  const seed = ${JSON.stringify(String(seed))};
  function hashString(str) {
    let h = 1779033703 ^ str.length;
    for (let i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
      h = h << 13 | h >>> 19;
    }
    return () => {
      h = Math.imul(h ^ h >>> 16, 2246822507);
      h = Math.imul(h ^ h >>> 13, 3266489909);
      return (h ^= h >>> 16) >>> 0;
    };
  }
  function mulberry32(a) {
    return () => {
      let t = a += 0x6D2B79F5;
      t = Math.imul(t ^ t >>> 15, t | 1);
      t ^= t + Math.imul(t ^ t >>> 7, t | 61);
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  const random = mulberry32(hashString(seed)());
  Object.defineProperty(Math, "random", {
    value: random,
    configurable: true,
    writable: true
  });
})();
`;
}

async function replayEvents(page, trace, options) {
  const events = normalizeEvents(trace);
  const maxDurationMs = Number(trace.timing?.maxDurationMs || 0);
  if (maxDurationMs > 0 && events.some((ev) => ev.t > maxDurationMs)) {
    throw new Error(`trace exceeds maxDurationMs=${maxDurationMs}`);
  }

  let pointer = { x: 0, y: 0 };
  const start = performance.now();
  for (const ev of events) {
    const target = start + ev.t / options.timeScale;
    await sleepUntil(target);
    try {
      pointer = await dispatchEvent(page, trace, ev, pointer, options);
    } catch (err) {
      if (options.strict) throw err;
      console.warn(`[replay] skipped event at ${ev.t}ms: ${err.message}`);
    }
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
      const out = resolveMaybe(options.outputDir, ev.path || `screenshot-${Math.round(ev.t)}.png`);
      await mkdir(dirname(out), { recursive: true });
      await page.screenshot({ path: out, fullPage: false });
      return pointer;
    }
    case "pointer.move": {
      const p = await mapPoint(page, trace, ev);
      await movePointer(page, pointer, p, Number(ev.durationMs || 0), Number(ev.steps || 0));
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
      await sleep(Number(ev.durationMs || 35));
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
      await sleep(Number(ev.durationMs || 35));
      await page.keyboard.up(keyName(ev));
      return pointer;
    default:
      throw new Error(`unknown event type ${JSON.stringify(ev.type)}`);
  }
}

async function movePointer(page, from, to, durationMs, steps) {
  if (!durationMs || durationMs <= 0) {
    await page.mouse.move(to.x, to.y);
    return;
  }
  const count = Math.max(1, steps || Math.ceil(durationMs / 16));
  const start = performance.now();
  for (let i = 1; i <= count; i++) {
    const r = i / count;
    const p = {
      x: from.x + (to.x - from.x) * r,
      y: from.y + (to.y - from.y) * r
    };
    await page.mouse.move(p.x, p.y);
    await sleepUntil(start + durationMs * r);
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

async function focusElement(page, selector) {
  await page.locator(selector).evaluate((el) => {
    if (el instanceof HTMLElement) {
      if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
      el.focus();
    }
  }).catch(async () => {
    await page.locator(selector).click({ position: { x: 1, y: 1 }, trial: false });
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

function sleep(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function sleepUntil(target) {
  while (true) {
    const remain = target - performance.now();
    if (remain <= 0) return;
    await sleep(Math.min(remain, 10));
  }
}

async function startStaticServer(root, port) {
  await stat(root);
  const server = createServer(async (req, res) => {
    try {
      const rawUrl = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = decodeURIComponent(rawUrl.pathname);
      const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const file = resolve(root, rel);
      if (!file.startsWith(root)) {
        res.writeHead(403);
        res.end("forbidden");
        return;
      }
      const st = await stat(file);
      if (st.isDirectory()) {
        res.writeHead(301, { Location: `${pathname.replace(/\/$/, "")}/index.html` });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": MIME[extname(file).toLowerCase()] || "application/octet-stream" });
      createReadStream(file).pipe(res);
    } catch {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise((resolveListen) => server.listen(port, "127.0.0.1", resolveListen));
  console.log(`[server] http://127.0.0.1:${port}/ -> ${root}`);
  return server;
}

main().catch((err) => {
  console.error(`[replay] ${err.message}`);
  process.exit(1);
});
