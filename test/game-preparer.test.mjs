import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareGameRoot } from "../src/game-preparer.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

test("keeps a directly runnable HTML root", async () => {
  const root = join(HERE, "fixtures", "game");
  const result = await prepareGameRoot({ root, path: "/index.html" });
  assert.equal(result.runtimeRoot, root);
  assert.equal(result.built, false);
});

test("runs an npm build and selects dist for a source-only root", async () => {
  const root = await mkdtemp(join(tmpdir(), "game-preparer-"));
  try {
    await mkdir(join(root, "node_modules"));
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ scripts: { build: "node build.mjs" } })
    );
    await writeFile(
      join(root, "build.mjs"),
      [
        "import { mkdir, writeFile } from 'node:fs/promises';",
        "await mkdir('dist', { recursive: true });",
        "await writeFile('dist/index.html', '<canvas></canvas>');"
      ].join("\n")
    );

    const result = await prepareGameRoot({ root, path: "/index.html" });
    assert.equal(result.runtimeRoot, join(root, "dist"));
    assert.equal(result.built, true);
    assert.equal(await readFile(join(result.runtimeRoot, "index.html"), "utf8"), "<canvas></canvas>");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runs a build when HTML references a missing local JavaScript bundle", async () => {
  const root = await mkdtemp(join(tmpdir(), "game-preparer-missing-bundle-"));
  const html = '<script type="module" src="./game.js"></script>';
  try {
    await mkdir(join(root, "node_modules"));
    await writeFile(join(root, "index.html"), html);
    await writeFile(
      join(root, "package.json"),
      JSON.stringify({ scripts: { build: "node build.mjs" } })
    );
    await writeFile(
      join(root, "build.mjs"),
      [
        "import { mkdir, writeFile } from 'node:fs/promises';",
        "await mkdir('dist', { recursive: true });",
        `await writeFile('dist/index.html', ${JSON.stringify(html)});`,
        "await writeFile('dist/game.js', 'globalThis.__built = true;');"
      ].join("\n")
    );

    const result = await prepareGameRoot({ root, path: "/index.html" });
    assert.equal(result.runtimeRoot, join(root, "dist"));
    assert.equal(result.built, true);
    assert.match(await readFile(join(result.runtimeRoot, "game.js"), "utf8"), /__built/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports a non-runnable root when automatic build is disabled", async () => {
  const root = await mkdtemp(join(tmpdir(), "game-preparer-no-build-"));
  try {
    await assert.rejects(
      prepareGameRoot({ root, path: "/index.html", autoBuild: false }),
      /automatic build is disabled/
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
