import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createChatCompletion } from "./api-client.mjs";
import { extractJsonObject } from "./contracts.mjs";
import {
  DEFAULT_DETERMINISM_SEED,
  DEFAULT_FIXED_EPOCH_MS,
  installDeterministicRuntime,
  readDeterminismSnapshot
} from "./deterministic-runtime.mjs";
import { prepareGameRoot } from "./game-preparer.mjs";
import { writeJson } from "./files.mjs";
import { closeStaticServer, startStaticServer } from "./static-server.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_PATH = join(HERE, "..", "skills", "game-determinism", "SKILL.md");
const DEFAULT_PROBE_MS = 1500;
const DEFAULT_VIEWPORT = { width: 1280, height: 720 };

export async function establishDeterministicRuntime({
  profile,
  sourceRoot,
  formattedSource,
  sourceSummary,
  runtimeRoot,
  url,
  path = "/index.html",
  port = 0,
  autoBuild = true,
  artifactDir,
  onCall,
  probe = probeDeterminism,
  createCompletion = createChatCompletion,
  probeMs = DEFAULT_PROBE_MS,
  seed = DEFAULT_DETERMINISM_SEED,
  fixedEpochMs = DEFAULT_FIXED_EPOCH_MS
}) {
  const outputDir = resolve(artifactDir || join(process.cwd(), "determinism"));
  await mkdir(outputDir, { recursive: true });
  const reportPath = join(outputDir, "report.json");
  let prepared;
  let serverHandle;
  let targetUrl = url;
  const report = {
    version: 1,
    status: "running",
    sourceRoot: resolve(sourceRoot),
    sourceSnapshot: sourceSummary,
    runtime: {
      seed: String(seed),
      fixedEpochMs: Number(fixedEpochMs),
      probeMs: Number(probeMs),
      viewport: DEFAULT_VIEWPORT,
      injectedApis: [
        "Math.random",
        "crypto.getRandomValues",
        "crypto.randomUUID",
        "Date",
        "performance",
        "setTimeout",
        "setInterval",
        "requestAnimationFrame"
      ]
    },
    initialProbe: null,
    adapter: null,
    repairedProbe: null
  };
  await writeJson(reportPath, report);

  try {
    if (!targetUrl) {
      prepared = await prepareGameRoot({
        root: runtimeRoot || sourceRoot,
        path,
        autoBuild
      });
      serverHandle = await startStaticServer(prepared.runtimeRoot, Number(port || 0));
      const urlPath = path.startsWith("/") ? path : `/${path}`;
      targetUrl = `${serverHandle.origin}${urlPath}`;
    }
    report.runtime.url = targetUrl;
    report.runtime.runtimeRoot = prepared?.runtimeRoot || null;

    report.initialProbe = await probe({
      url: targetUrl,
      seed,
      fixedEpochMs,
      probeMs,
      artifactDir: join(outputDir, "initial")
    });
    if (report.initialProbe.deterministic) {
      report.status = "passed";
      await writeJson(reportPath, report);
      return determinismResult(report, reportPath, null);
    }

    const skillPrompt = await readFile(SKILL_PATH, "utf8");
    const messages = [
      { role: "system", content: skillPrompt },
      {
        role: "user",
        content: [
          "The standard deterministic runtime was applied before page navigation, but two identical probes diverged.",
          "Diagnose the remaining source-supported nondeterminism and return the runtime adapter defined by the skill.",
          "",
          "AUTOMATIC PROBE REPORT:",
          JSON.stringify(report.initialProbe, null, 2),
          "",
          formattedSource
        ].join("\n")
      }
    ];
    const response = await createCompletion(
      profile,
      messages,
      "Determinism Adapter Agent"
    );
    let output = null;
    let parseError = null;
    try {
      output = extractJsonObject(response.text, "Determinism Adapter Agent response");
    } catch (error) {
      parseError = error.message;
    }
    const call = {
      stage: "determinism-adapter",
      input: {
        messages,
        probeReport: report.initialProbe,
        sourceSnapshot: sourceSummary
      },
      output,
      parseError,
      rawText: response.text,
      rawResponse: response.payload
    };
    if (onCall) await onCall(call);
    report.adapter = {
      invoked: true,
      output,
      parseError
    };
    await writeJson(reportPath, report);
    if (parseError) {
      return skipAfterAdapter(report, reportPath, `adapter response was invalid: ${parseError}`);
    }
    const adapterInitScript = typeof output?.adapterInitScript === "string"
      ? output.adapterInitScript.trim()
      : "";
    if (!adapterInitScript) {
      return skipAfterAdapter(
        report,
        reportPath,
        `determinism adapter was unavailable: ${formatLimitations(output?.limitations)}`
      );
    }

    try {
      report.repairedProbe = await probe({
        url: targetUrl,
        seed,
        fixedEpochMs,
        probeMs,
        adapterInitScript,
        artifactDir: join(outputDir, "repaired")
      });
    } catch (error) {
      return skipAfterAdapter(report, reportPath, `adapter probe failed: ${error.message}`);
    }
    if (!report.repairedProbe.deterministic) {
      return skipAfterAdapter(
        report,
        reportPath,
        "game remained nondeterministic after the runtime adapter"
      );
    }
    report.status = "passed-with-adapter";
    await writeJson(reportPath, report);
    return determinismResult(report, reportPath, adapterInitScript);
  } catch (error) {
    report.status = "failed";
    report.error = error.message;
    await writeJson(reportPath, report);
    const wrapped = new Error(
      `determinism check failed before target generation: ${error.message}`
    );
    wrapped.reportPath = reportPath;
    throw wrapped;
  } finally {
    await closeStaticServer(serverHandle?.server);
  }
}

function skipAfterAdapter(report, reportPath, reason) {
  report.status = "skipped-after-adapter";
  report.error = reason;
  return writeJson(reportPath, report).then(() =>
    determinismResult(report, reportPath, null)
  );
}

function formatLimitations(value) {
  if (Array.isArray(value)) return value.join("; ") || "no adapterInitScript";
  return value ? String(value) : "no adapterInitScript";
}

export async function probeDeterminism({
  url,
  seed = DEFAULT_DETERMINISM_SEED,
  fixedEpochMs = DEFAULT_FIXED_EPOCH_MS,
  probeMs = DEFAULT_PROBE_MS,
  adapterInitScript = null,
  artifactDir,
  viewport = DEFAULT_VIEWPORT
}) {
  const playwright = await import("playwright");
  const outputDir = resolve(artifactDir);
  await mkdir(outputDir, { recursive: true });
  const browser = await playwright.chromium.launch({ headless: true });
  const runs = [];
  try {
    for (let index = 0; index < 2; index++) {
      const context = await browser.newContext({
        viewport,
        deviceScaleFactor: 1
      });
      const page = await context.newPage();
      const consoleErrors = [];
      page.on("pageerror", (error) => consoleErrors.push(error.message));
      try {
        await installDeterministicRuntime({
          context,
          page,
          seed,
          fixedEpochMs,
          adapterInitScript
        });
        await page.goto(url, { waitUntil: "load" });
        await page.clock.runFor(Number(probeMs));
        const screenshot = await page.screenshot({ fullPage: false });
        const screenshotPath = join(outputDir, `run-${index + 1}.png`);
        await writeFile(screenshotPath, screenshot);
        runs.push({
          index: index + 1,
          screenshotPath,
          screenshotSha256: sha256(screenshot),
          entropy: await readDeterminismSnapshot(page),
          consoleErrors
        });
      } finally {
        await context.close();
      }
    }
  } finally {
    await browser.close();
  }

  const comparisons = {
    screenshot: runs[0].screenshotSha256 === runs[1].screenshotSha256,
    entropy: JSON.stringify(runs[0].entropy) === JSON.stringify(runs[1].entropy)
  };
  return {
    deterministic: comparisons.screenshot && comparisons.entropy,
    comparisons,
    runs
  };
}

function determinismResult(report, reportPath, adapterInitScript) {
  return {
    report,
    reportPath,
    runtime: {
      version: 1,
      strategy: "seeded-browser-runtime",
      probeSeed: report.runtime.seed,
      fixedEpochMs: report.runtime.fixedEpochMs,
      adapterInitScript: adapterInitScript || null,
      probe: report.repairedProbe || report.initialProbe
    }
  };
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}
