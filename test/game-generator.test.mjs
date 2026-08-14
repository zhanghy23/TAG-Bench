import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  generateGameProject,
  validateGeneratedProject
} from "../src/game-generator.mjs";

const targetPlan = {
  version: 2,
  name: "fixture suite",
  description: "A compact puzzle game where the player completes one round.",
  targets: [
    {
      targetId: "target-001",
      condition: "The initial page setup completes.",
      expectedOutcome: "The game shows a title screen."
    },
    {
      targetId: "target-002",
      condition: "The player completes the round objective.",
      expectedOutcome: "The round enters its completed state."
    }
  ]
};

const project = {
  version: 1,
  name: "fixture-game",
  implementationNotes: "Canvas game with one TypeScript entry point.",
  files: [
    {
      path: "package.json",
      content: JSON.stringify({ scripts: { build: "node build.mjs" } })
    },
    { path: "index.html", content: "<canvas id=\"game\"></canvas>" },
    { path: "src/index.ts", content: "const game: string = 'ready';\nconsole.log(game);\n" }
  ]
};

test("generates a source-only TypeScript project from description and detailed targets", async () => {
  const parent = await mkdtemp(join(tmpdir(), "game-generator-"));
  const outputRoot = join(parent, "generated-source");
  let requestMessages;
  try {
    const output = await generateGameProject({
      profile: { model: "fixture-model" },
      targetPlan,
      outputRoot,
      systemPrompt: "fixture game generator prompt",
      createCompletion: async (_profile, messages, label) => {
        assert.equal(label, "Game Generation Agent");
        requestMessages = messages;
        return { text: JSON.stringify(project), payload: { fixture: true } };
      }
    });

    assert.match(requestMessages[1].content, /OVERALL GAME DESCRIPTION/);
    assert.match(requestMessages[1].content, /compact puzzle game/);
    assert.match(requestMessages[1].content, /DETAILED REQUIREMENTS \(2\)/);
    assert.match(requestMessages[1].content, /title screen/);
    assert.match(requestMessages[1].content, /initial page setup/);
    assert.equal(output.project.fileCount, 3);
    assert.deepEqual(output.project.typescriptFiles, ["src/index.ts"]);
    assert.equal(
      await readFile(join(outputRoot, "src", "index.ts"), "utf8"),
      project.files[2].content
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("rejects unsafe generated paths and incomplete project contracts", () => {
  assert.throws(
    () => validateGeneratedProject({
      ...project,
      files: [...project.files, { path: "../outside.ts", content: "" }]
    }),
    /escapes the output root/
  );
  assert.throws(
    () => validateGeneratedProject({
      ...project,
      files: project.files.filter((file) => !file.path.endsWith(".ts"))
    }),
    /TypeScript source file/
  );
});

test("does not overwrite an existing game source unless force is explicit", async () => {
  const parent = await mkdtemp(join(tmpdir(), "game-generator-existing-"));
  const outputRoot = join(parent, "generated-source");
  let completionCalls = 0;
  try {
    const options = {
      profile: { model: "fixture-model" },
      targetPlan,
      outputRoot,
      systemPrompt: "fixture game generator prompt",
      createCompletion: async () => {
        completionCalls++;
        return {
          text: JSON.stringify(project),
          payload: { fixture: true }
        };
      }
    };
    await generateGameProject(options);
    await assert.rejects(generateGameProject(options), /already exists/);
    assert.equal(completionCalls, 1);
    await generateGameProject({ ...options, force: true });
    assert.equal(completionCalls, 2);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
