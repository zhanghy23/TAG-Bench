import { createServer } from "node:http";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { runPipeline } from "../src/pipeline.mjs";
import { writeJson } from "../src/files.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const temp = await mkdtemp(join(tmpdir(), "html-game-harness-smoke-"));
const runDir = join(temp, "run");
let apiServer;

try {
  apiServer = createServer(handleApiRequest);
  await listen(apiServer);
  const apiPort = apiServer.address().port;
  const gamePort = await reservePort();
  const configPath = await writeJson(join(temp, "config.json"), {
    traceAgent: {
      baseUrl: `http://127.0.0.1:${apiPort}/v1`,
      apiKey: "mock-key",
      model: "mock-trace",
      jsonMode: true
    },
    judge: {
      baseUrl: `http://127.0.0.1:${apiPort}/v1`,
      apiKey: "mock-key",
      model: "mock-judge",
      jsonMode: true
    }
  });
  const config = await loadConfig(configPath);
  const sourceRoot = join(HERE, "fixtures", "game");
  const rubric = {
    name: "smoke rubric",
    dimensions: [
      { id: "playability", min: 0, max: 10, weight: 0.5, criteria: "Visible interaction" },
      { id: "responsiveness", min: 0, max: 10, weight: 0.5, criteria: "Visible response" }
    ]
  };

  const result = await runPipeline({
    config,
    sourceRoot,
    rubric,
    options: {
      root: join(HERE, "fixtures", "game"),
      path: "/index.html",
      port: gamePort,
      runDir
    }
  });
  if (result.replays.length !== 2) throw new Error("expected two replay artifacts");
  for (const replay of result.replays) {
    const video = await stat(replay.video);
    if (video.size <= 0) throw new Error(`smoke video is empty: ${replay.video}`);
  }
  if (result.judgeSuite.results.length !== 2) throw new Error("expected two judge results");
  if (result.judgeSuite.results.some((entry) => entry.result.overallScore !== 80)) {
    throw new Error("unexpected mock judge score");
  }
  console.log(`[smoke] completed two replay videos at ${runDir}`);
} finally {
  if (apiServer) await new Promise((resolveClose) => apiServer.close(resolveClose));
  await rm(temp, { recursive: true, force: true });
}

async function handleApiRequest(request, response) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const isJudge = body.model === "mock-judge";
  const systemPrompt = body.messages?.[0]?.content || "";
  const isTargetPlanner = systemPrompt.includes("Trace Target Planner");
  if (isJudge) {
    const videoPart = body.messages?.[1]?.content?.find((part) => part.type === "video_url");
    if (!videoPart?.video_url?.url?.startsWith("data:video/webm;base64,")) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "missing video payload" } }));
      return;
    }
  } else if (
    !isTargetPlanner &&
    !body.messages?.some(
      (message) =>
        message.role === "user" &&
        typeof message.content === "string" &&
        message.content.includes("SOURCE FILE: index.html")
    )
  ) {
    response.writeHead(400, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: "missing source snapshot" } }));
    return;
  }
  const content = isJudge
    ? mockJudgeResult()
    : isTargetPlanner
      ? mockTargetPlannerResult(body.messages)
      : mockTraceSuite();
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }));
}

function mockTargetPlannerResult(messages) {
  const userPrompt = [...messages]
    .reverse()
    .find((message) => message.role === "user")?.content || "";
  if (userPrompt.includes("ROUND TYPE: FINAL GLOBAL AUDIT AND CONSOLIDATION")) {
    return {
      name: "smoke-fixture-suite",
      targets: ["right movement", "left movement"]
    };
  }
  return { targets: [] };
}

function mockTraceSuite() {
  return {
    version: 2,
    name: "smoke-fixture-suite",
    traces: [
      mockTrace("smoke-move-right", "right movement", ["entry flow", "movement"], "ArrowRight"),
      mockTrace("smoke-move-left", "left movement", ["alternate control"], "ArrowLeft")
    ]
  };
}

function mockTrace(name, purpose, coverage, key) {
  return {
    version: 1,
    name,
    purpose,
    coverage,
    viewport: { width: 640, height: 360, deviceScaleFactor: 1 },
    target: {
      waitUntil: "load",
      readySelector: "canvas",
      focusSelector: "canvas",
      startDelayMs: 100,
      resetStorage: true,
      randomSeed: name
    },
    coordinates: { space: "element", selector: "canvas", width: 640, height: 360 },
    timing: { unit: "ms", fps: 60, maxDurationMs: 1500 },
    events: [
      { t: 100, type: "pointer.click", button: "left", x: 320, y: 180, durationMs: 35 },
      { t: 300, type: "key.down", key },
      { t: 1000, type: "key.up", key },
      { t: 1200, type: "marker", label: "movement demonstrated" }
    ]
  };
}

function mockJudgeResult() {
  return {
    version: 1,
    verdict: "pass",
    overallScore: 80,
    dimensions: [
      { id: "playability", score: 8, evidence: "Game starts at about 0.2s.", issues: [] },
      { id: "responsiveness", score: 8, evidence: "Square moves after input.", issues: [] }
    ],
    timelineEvidence: [
      { startMs: 100, endMs: 1200, observation: "Start and movement are visible." }
    ],
    blockingIssues: [],
    insufficientEvidence: [],
    confidence: 0.9,
    summary: "The visible core loop responds correctly."
  };
}

async function reservePort() {
  const server = createServer();
  await listen(server);
  const port = server.address().port;
  await new Promise((resolveClose) => server.close(resolveClose));
  return port;
}

function listen(server) {
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
}
