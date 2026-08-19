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
      content: JSON.stringify({
        type: "module",
        scripts: { build: "vite build" },
        devDependencies: { typescript: "5.6.3", vite: "5.4.21" }
      })
    },
    { path: "index.html", content: "<canvas id=\"game\"></canvas>" },
    { path: "tsconfig.json", content: JSON.stringify({ compilerOptions: {} }) },
    { path: "src/main.ts", content: "const game: string = 'ready';\nconsole.log(game);\n" }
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
    assert.equal(output.project.fileCount, 4);
    assert.deepEqual(output.project.typescriptFiles, ["src/main.ts"]);
    assert.equal(
      await readFile(join(outputRoot, "src", "main.ts"), "utf8"),
      project.files[3].content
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
  assert.throws(
    () => validateGeneratedProject({
      ...project,
      files: [...project.files, { path: "node_modules/pkg/index.js", content: "" }]
    }),
    /forbidden directory/
  );
});

test("ignores generated build output when a complete source project is present", () => {
  const validated = validateGeneratedProject({
    ...project,
    files: [
      ...project.files,
      { path: "dist/index.html", content: "<script src=\"./assets/app.js\"></script>" },
      { path: "dist/assets/app.js", content: "globalThis.__built = true;" }
    ]
  });

  assert.deepEqual(validated.files, project.files);
  assert.deepEqual(validated.ignoredBuildFiles, [
    "dist/index.html",
    "dist/assets/app.js"
  ]);
});

test("build output HTML cannot replace the root source entry", () => {
  assert.throws(
    () => validateGeneratedProject({
      ...project,
      files: project.files
        .filter((file) => file.path !== "index.html")
        .concat({ path: "dist/index.html", content: "<canvas></canvas>" })
    }),
    /root index\.html/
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
