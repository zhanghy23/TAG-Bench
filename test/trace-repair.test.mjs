import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repairFailedTraces } from "../src/trace-repair.mjs";

test("repairs a failed trace in one continuous conversation", async () => {
  const root = await mkdtemp(join(tmpdir(), "trace-repair-"));
  try {
    const sourceRoot = join(root, "source");
    const outputDir = join(root, "repair");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(
      join(sourceRoot, "index.html"),
      "<button id=\"target\">Try</button>\n"
    );

    const originalTrace = fixtureTrace();
    const suite = {
      version: 3,
      name: "fixture",
      determinism: {
        probeSeed: "suite-seed",
        fixedEpochMs: 1704067200000
      },
      traces: [originalTrace],
      triggerSpecs: [{
        traceName: originalTrace.name,
        probeAssertion: { type: "reached", minimumCount: 1 }
      }]
    };
    const verification = {
      results: [{
        traceName: originalTrace.name,
        status: "failed",
        reason: "probe was not reached"
      }]
    };
    const instrumentation = {
      version: 1,
      instrumentedRoot: join(root, "instrumented"),
      entries: [{
        traceName: originalTrace.name,
        status: "instrumented",
        probeId: "probe-1"
      }]
    };
    const completionInputs = [];
    const responses = [
      planResponse(originalTrace.name),
      repairResponse(originalTrace),
      completeResponse(originalTrace.name)
    ];
    const createCompletion = async (_profile, messages) => {
      completionInputs.push(structuredClone(messages));
      const value = responses.shift();
      return {
        text: JSON.stringify(value),
        payload: { choices: [{ message: { content: JSON.stringify(value) } }] }
      };
    };
    const executed = [];
    const executeRound = async ({ trace, roundNumber, outputDir: roundDir }) => {
      executed.push(structuredClone(trace));
      const imagePath = join(roundDir, "checkpoint.png");
      await mkdir(roundDir, { recursive: true });
      await writeFile(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return {
        tracePath: null,
        videoPath: join(roundDir, "audit-only.webm"),
        imagePaths: [imagePath],
        finalProbe: roundNumber === 1
          ? { status: "failed", reason: "probe was not reached" }
          : { status: "passed", reason: "probe assertion passed" }
      };
    };

    const result = await repairFailedTraces({
      profile: {},
      sourceRoot,
      suite,
      verification,
      instrumentation,
      outputDir,
      maxRounds: 3,
      createCompletion,
      executeRound
    });

    assert.deepEqual(completionInputs.map((messages) => messages.length), [2, 4, 6]);
    assert.equal(completionInputs[2][2].role, "assistant");
    assert.equal(completionInputs[2][3].role, "user");
    for (const messages of completionInputs) {
      const contentParts = messages.flatMap((message) =>
        Array.isArray(message.content) ? message.content : []
      );
      assert.equal(contentParts.some((part) => part.type === "video_url"), false);
    }
    assert.equal(completionInputs[1][3].content[1].type, "image_url");
    assert.match(
      completionInputs[1][3].content[1].image_url.url,
      /^data:image\/png;base64,/
    );
    assert.equal(executed.length, 2);
    assert.equal(executed[0].events[0].x, 10);
    assert.equal(executed[1].events[0].x, 50);
    assert.equal(result.report.results[0].status, "completed");
    assert.equal(result.traceSuite.traces[0].name, originalTrace.name);
    assert.equal(result.traceSuite.traces[0].purpose, originalTrace.purpose);
    assert.equal(result.traceSuite.traces[0].target.randomSeed, "fixed-seed");
    assert.equal(result.traceSuite.traces[0].events[0].x, 50);

    const savedConversation = JSON.parse(
      await readFile(
        join(outputDir, "01-click-target", "conversation.json"),
        "utf8"
      )
    );
    assert.equal(savedConversation.length, 7);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function fixtureTrace() {
  return {
    version: 1,
    name: "click-target",
    purpose: "Reach the target",
    coverage: ["target"],
    viewport: { width: 800, height: 600, deviceScaleFactor: 1 },
    target: {
      path: "/index.html",
      randomSeed: "fixed-seed"
    },
    timing: { fps: 60, maxDurationMs: 5000 },
    events: [{ t: 1000, type: "pointer.click", x: 10, y: 10 }]
  };
}

function planResponse(traceName) {
  return {
    version: 1,
    stage: "plan",
    traceName,
    strategy: "Click the visible target",
    milestones: [
      milestone("ready", 500),
      milestone("clicked", 1500)
    ]
  };
}

function repairResponse(originalTrace) {
  return {
    version: 1,
    stage: "review_and_repair",
    traceName: originalTrace.name,
    milestoneResults: [
      { id: "ready", status: "pass", evidence: "Target is visible" },
      { id: "clicked", status: "fail", evidence: "Pointer missed the target" }
    ],
    firstFailedMilestoneId: "clicked",
    diagnosis: "The click coordinate is outside the target",
    outcome: "repair",
    repairedTrace: {
      ...originalTrace,
      name: "must-not-change",
      purpose: "must not change",
      target: { ...originalTrace.target, randomSeed: "must-not-change" },
      events: [{ t: 1000, type: "pointer.click", x: 50, y: 50 }]
    },
    nextMilestones: null
  };
}

function completeResponse(traceName) {
  return {
    version: 1,
    stage: "review_and_repair",
    traceName,
    milestoneResults: [
      { id: "ready", status: "pass", evidence: "Target is visible" },
      { id: "clicked", status: "pass", evidence: "Target changed visibly" }
    ],
    firstFailedMilestoneId: null,
    diagnosis: "The corrected click reaches the target",
    outcome: "complete",
    repairedTrace: null,
    nextMilestones: null
  };
}

function milestone(id, t) {
  return {
    id,
    description: `${id} state`,
    sourceBasis: `${id} source condition`,
    actionGoal: `${id} action`,
    checkpoint: { t },
    visiblePassCriteria: [`${id} is visible`],
    visibleFailCriteria: [`${id} is absent`]
  };
}
