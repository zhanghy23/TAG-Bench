import test from "node:test";
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { collectSourceSnapshot, formatSourceSnapshot } from "../src/source-context.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

test("collects readable game source for the trace agent", async () => {
  const snapshot = await collectSourceSnapshot(join(HERE, "fixtures", "game"));
  assert.equal(snapshot.rootName, "game");
  assert.equal(snapshot.includedFileCount, 1);
  assert.equal(snapshot.files[0].path, "index.html");
  assert.match(snapshot.files[0].content, /<canvas/);
  assert.match(formatSourceSnapshot(snapshot), /SOURCE FILE: index\.html/);
});

test("rejects a missing source directory", async () => {
  await assert.rejects(
    collectSourceSnapshot(join(HERE, "fixtures", "missing")),
    /source root is not a directory/
  );
});
