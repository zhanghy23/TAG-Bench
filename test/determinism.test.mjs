import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildDeterminismInitScript,
  VirtualTimeline
} from "../src/deterministic-runtime.mjs";
import { establishDeterministicRuntime } from "../src/determinism-stage.mjs";

test("deterministic init script repeats the same Math.random stream for one seed", () => {
  const first = runRandomSequence("fixture-seed");
  const second = runRandomSequence("fixture-seed");
  const different = runRandomSequence("another-seed");

  assert.deepEqual(first, second);
  assert.notDeepEqual(first.values, different.values);
  assert.equal(first.snapshot.mathRandomCalls, 4);
});

test("Math.random call-site streams isolate gameplay entropy from cosmetic calls", () => {
  const sparseCosmetics = runPartitionedRandomSequence("partitioned-seed", 1);
  const noisyCosmetics = runPartitionedRandomSequence("partitioned-seed", 25);

  assert.deepEqual(sparseCosmetics.gameplay, noisyCosmetics.gameplay);
  assert.notDeepEqual(sparseCosmetics.cosmetic, noisyCosmetics.cosmetic);
});

test("virtual timeline advances browser time monotonically", async () => {
  const steps = [];
  const page = {
    clock: {
      runFor: async (duration) => steps.push(duration)
    }
  };
  const timeline = new VirtualTimeline(page);

  await timeline.advanceTo(100);
  await timeline.advanceBy(35);
  await timeline.advanceTo(120);
  await timeline.advanceTo(200);

  assert.deepEqual(steps, [100, 35, 65]);
  assert.equal(timeline.elapsedMs, 200);
});

test("frame-stepped timeline uses identical clock steps with and without wall pacing", async () => {
  const fastSteps = [];
  const pacedSteps = [];
  const fastPage = {
    clock: {
      runFor: async (duration) => fastSteps.push(duration)
    }
  };
  const pacedPage = {
    clock: {
      runFor: async (duration) => pacedSteps.push(duration)
    }
  };
  const options = {
    frameStepped: true,
    frameMs: 20
  };
  const fast = new VirtualTimeline(fastPage, options);
  const paced = new VirtualTimeline(pacedPage, {
    ...options,
    paced: true,
    timeScale: Infinity
  });

  await fast.advanceBy(55);
  await paced.advanceBy(55);

  assert.deepEqual(fastSteps, [20, 20, 15]);
  assert.deepEqual(pacedSteps, fastSteps);
  assert.equal(fast.elapsedMs, paced.elapsedMs);
});

test("determinism stage skips the adapter model when the standard probe passes", async () => {
  const root = await mkdtemp(join(tmpdir(), "determinism-pass-"));
  let completionCalls = 0;
  let probeOptions;
  try {
    const result = await establishDeterministicRuntime({
      profile: {},
      sourceRoot: root,
      formattedSource: "SOURCE FILE: index.html",
      sourceSummary: { includedFileCount: 1 },
      url: "http://fixture.test/index.html",
      artifactDir: join(root, "artifacts"),
      probe: async (options) => {
        probeOptions = options;
        return passingProbe();
      },
      createCompletion: async () => {
        completionCalls += 1;
        throw new Error("unexpected model call");
      }
    });

    assert.equal(result.report.status, "passed");
    assert.equal(result.runtime.adapterInitScript, null);
    assert.equal(completionCalls, 0);
    assert.equal(probeOptions.probeFps, 60);
    assert.equal(result.report.runtime.probeFps, 60);
    assert.equal(result.report.runtime.frameStepped, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("determinism stage invokes the skill model once and rechecks its adapter", async () => {
  const root = await mkdtemp(join(tmpdir(), "determinism-adapter-"));
  const probes = [];
  const calls = [];
  try {
    const result = await establishDeterministicRuntime({
      profile: {},
      sourceRoot: root,
      formattedSource: "SOURCE FILE: game.js\nconst rng = customRandom();",
      sourceSummary: { includedFileCount: 1 },
      url: "http://fixture.test/index.html",
      artifactDir: join(root, "artifacts"),
      probe: async (options) => {
        probes.push(options);
        return options.adapterInitScript
          ? passingProbe()
          : {
              deterministic: false,
              comparisons: { screenshot: false, entropy: true },
              runs: []
            };
      },
      createCompletion: async (_profile, messages) => {
        assert.match(messages[0].content, /name: game-determinism/);
        assert.match(messages[1].content, /AUTOMATIC PROBE REPORT:/);
        assert.match(messages[1].content, /SOURCE FILE: game\.js/);
        return {
          text: JSON.stringify({
            version: 1,
            diagnosis: "custom source PRNG",
            entropySources: [],
            adapterInitScript: "(() => { globalThis.__fixtureAdapter = true; })();",
            limitations: []
          }),
          payload: { id: "fixture-response" }
        };
      },
      onCall: (call) => calls.push(call)
    });

    assert.equal(result.report.status, "passed-with-adapter");
    assert.equal(probes.length, 2);
    assert.match(probes[1].adapterInitScript, /__fixtureAdapter/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].stage, "determinism-adapter");
    const persisted = JSON.parse(
      await readFile(join(root, "artifacts", "report.json"), "utf8")
    );
    assert.equal(persisted.status, "passed-with-adapter");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("determinism stage continues after one unsuccessful adapter attempt", async () => {
  const root = await mkdtemp(join(tmpdir(), "determinism-skip-"));
  let completionCalls = 0;
  try {
    const result = await establishDeterministicRuntime({
      profile: {},
      sourceRoot: root,
      formattedSource: "SOURCE FILE: game.js",
      sourceSummary: { includedFileCount: 1 },
      url: "http://fixture.test/index.html",
      artifactDir: join(root, "artifacts"),
      probe: async (options) => options.adapterInitScript
        ? { deterministic: false, comparisons: { screenshot: false, entropy: false }, runs: [] }
        : { deterministic: false, comparisons: { screenshot: false, entropy: true }, runs: [] },
      createCompletion: async () => {
        completionCalls += 1;
        return {
          text: JSON.stringify({
            version: 1,
            diagnosis: "not enough evidence",
            entropySources: [],
            adapterInitScript: "(() => {})();",
            limitations: []
          }),
          payload: {}
        };
      }
    });

    assert.equal(result.report.status, "skipped-after-adapter");
    assert.equal(result.runtime.adapterInitScript, null);
    assert.equal(completionCalls, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function runRandomSequence(seed) {
  const context = vm.createContext({});
  vm.runInContext(buildDeterminismInitScript({ seed }), context);
  const values = vm.runInContext(
    "[Math.random(), Math.random(), Math.random(), Math.random()]",
    context
  );
  const snapshot = vm.runInContext(
    "globalThis.__HTML_GAME_DETERMINISM__.snapshot()",
    context
  );
  return {
    values: Array.from(values),
    snapshot: { ...snapshot }
  };
}

function runPartitionedRandomSequence(seed, cosmeticCallsPerStep) {
  const context = vm.createContext({ cosmeticCallsPerStep });
  vm.runInContext(buildDeterminismInitScript({ seed }), context);
  vm.runInContext(`
    globalThis.gameplay = () => Math.random();
    globalThis.cosmetic = () => Math.random();
    globalThis.gameplayValues = [];
    globalThis.cosmeticValues = [];
    for (let step = 0; step < 4; step++) {
      gameplayValues.push(gameplay());
      for (let i = 0; i < cosmeticCallsPerStep; i++) cosmeticValues.push(cosmetic());
    }
  `, context);
  return {
    gameplay: Array.from(context.gameplayValues),
    cosmetic: Array.from(context.cosmeticValues)
  };
}

function passingProbe() {
  return {
    deterministic: true,
    comparisons: { screenshot: true, entropy: true },
    runs: []
  };
}
