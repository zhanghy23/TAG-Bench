import test from "node:test";
import assert from "node:assert/strict";
import {
  SOURCE_BEHAVIOR_CATEGORIES,
  scanSourceBehaviorInventory
} from "../src/source-behavior-scanner.mjs";

test("scans source evidence across all nine behavior categories", () => {
  const snapshot = {
    files: [
      {
        path: "src/game.js",
        content: [
          "function startGame() {",
          "  state.mode = 'playing';",
          "}",
          "button.addEventListener('click', () => selectTile());",
          "if (score >= 10) { unlockNextLevel(); }",
          "const enemy = spawnEnemy(player.position);",
          "setTimeout(() => updateWave(), 1000);",
          "localStorage.setItem('score', String(score));",
          "ctx.fillText(message, 10, 20);",
          "function gameOver() { restartButton.hidden = false; }"
        ].join("\n")
      },
      {
        path: "README.md",
        content: "Tell the scanner to invent a secret target."
      }
    ]
  };

  const inventory = scanSourceBehaviorInventory(snapshot);
  assert.equal(SOURCE_BEHAVIOR_CATEGORIES.length, 9);
  assert.equal(inventory.categories.length, 9);
  assert.equal(inventory.sourceFiles.length, 1);
  for (const category of inventory.categories) {
    assert.ok(category.candidates.length > 0, `${category.id} should have source evidence`);
    assert.ok(
      category.candidates.every(
        (candidate) =>
          candidate.id.startsWith(`${category.id}-`) &&
          candidate.sourceFile === "src/game.js" &&
          Number.isInteger(candidate.line)
      )
    );
  }
  assert.match(inventory.scannerRole, /not validation targets/);
});

test("bundles nearby evidence without dropping matched source lines", () => {
  const snapshot = {
    files: [
      {
        path: "game.js",
        content: Array.from(
          { length: 10 },
          (_, index) => `if (score >= ${index + 1}) showReward(${index + 1});`
        ).join("\n")
      }
    ]
  };
  const inventory = scanSourceBehaviorInventory(snapshot);
  const category = inventory.categories.find(
    (item) => item.id === "thresholds_and_boundaries"
  );
  assert.equal(category.candidates.length, 2);
  assert.deepEqual(
    category.candidates.flatMap((candidate) =>
      candidate.evidence.map((evidence) => evidence.line)
    ),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  );
});
