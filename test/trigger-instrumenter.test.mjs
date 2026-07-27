import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { instrumentTriggerSpecs } from "../src/trigger-instrumenter.mjs";
import {
  TRIGGER_PROBE_GLOBAL,
  triggerProbeInitScript
} from "../src/trigger-probe-runtime.mjs";

test("uniquely locates anchors and inserts non-destructive probes into a source copy", async () => {
  const temp = await mkdtemp(join(tmpdir(), "trigger-instrumenter-"));
  const sourceRoot = join(temp, "source");
  const outputRoot = join(temp, "instrumented");
  await mkdir(sourceRoot, { recursive: true });
  const source = [
    "class Fixture {",
    "  constructor() {",
    "    this.ready = true;",
    "  }",
    "  update(value) {",
    "    if (value && this.canRun()) {",
    "      this.run();",
    "    }",
    "  }",
    "  canRun() { return this.ready; }",
    "  run() {}",
    "}",
    ""
  ].join("\n");
  await writeFile(join(sourceRoot, "game.js"), source, "utf8");

  const specs = [
    spec("constructor-entry", {
      exactSource: "constructor() {",
      nodeType: "function",
      observationPoint: "entry"
    }, { type: "reached", minimumCount: 1 }, "Fixture.constructor"),
    spec("outer-expression", {
      exactSource: "value && this.canRun()",
      nodeType: "expression",
      observationPoint: "after_expression"
    }, { type: "expression_result", operator: "===", expected: true }),
    spec("inner-expression-true", {
      exactSource: "this.canRun()",
      nodeType: "expression",
      observationPoint: "after_expression"
    }, { type: "expression_result", operator: "===", expected: true }),
    spec("inner-expression-false", {
      exactSource: "this.canRun()",
      nodeType: "expression",
      observationPoint: "after_expression"
    }, { type: "expression_result", operator: "===", expected: false }),
    spec("run-call", {
      exactSource: "this.run();",
      nodeType: "statement",
      observationPoint: "before_statement"
    }, { type: "reached", minimumCount: 1 })
  ];

  try {
    const report = await instrumentTriggerSpecs({
      sourceRoot,
      outputRoot,
      triggerSpecs: specs,
      typescript: null
    });
    assert.deepEqual(report.summary, { total: 5, instrumented: 5 });
    assert.equal(await readFile(join(sourceRoot, "game.js"), "utf8"), source);

    const instrumented = await readFile(join(outputRoot, "game.js"), "utf8");
    for (const entry of report.entries) {
      assert.match(instrumented, new RegExp(escapeRegExp(entry.probeId)));
    }
    assert.equal(count(instrumented, "this.canRun()"), 1);
    assert.match(instrumented, /\?\.\("expression", "002:outer-expression"/);
    assert.match(instrumented, /\?\.\("reached", "005:run-call"/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("probe runtime records reached and expression observations", () => {
  const sandbox = {};
  vm.runInNewContext(triggerProbeInitScript(), sandbox);
  const api = sandbox[TRIGGER_PROBE_GLOBAL];
  api("reached", "trace-a");
  assert.equal(api("expression", "trace-b", false), false);
  const snapshot = api.snapshot();
  assert.equal(snapshot.records["trace-a"].count, 1);
  assert.equal(snapshot.records["trace-b"].observations[0].value, false);
});

function spec(traceName, anchor, probeAssertion, symbol = "Fixture.update") {
  return {
    traceName,
    purpose: traceName,
    status: "source_grounded",
    triggerBoundary: {
      kind: "branch_entry",
      description: traceName,
      whyThisProvesTrigger: traceName,
      excludedOutcomes: []
    },
    anchor: {
      sourceFile: "game.js",
      symbol,
      ...anchor
    },
    probeAssertion,
    sourceEvidence: []
  };
}

function count(value, pattern) {
  return value.split(pattern).length - 1;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
