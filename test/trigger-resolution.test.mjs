import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { instrumentTriggerSpecs } from "../src/trigger-instrumenter.mjs";
import { resolveTriggerFailures } from "../src/trigger-resolution.mjs";

test("deletes skipped traces, repairs ambiguous anchors, and reinstruments from source", async () => {
  const temp = await mkdtemp(join(tmpdir(), "trigger-resolution-"));
  const sourceRoot = join(temp, "source");
  const initialRoot = join(temp, "initial");
  const resolvedRoot = join(temp, "resolved");
  const source = [
    "function first() { start(); }",
    "function second() { start(); }",
    ""
  ].join("\n");
  await mkdir(sourceRoot, { recursive: true });
  await writeFile(join(sourceRoot, "game.js"), source, "utf8");

  const targetPlan = {
    name: "fixture targets",
    targets: ["start through the first path", "unsupported visual style"]
  };
  const traces = [
    trace("ambiguous-trace", "enter the first start path", "target-001"),
    trace("skipped-trace", "enter the visual style context", "target-002")
  ];
  const suite = {
    version: 2,
    name: "fixture suite",
    scenarios: [
      scenario("target-001", targetPlan.targets[0]),
      scenario("target-002", targetPlan.targets[1])
    ],
    traces,
    triggerSpecs: [
      sourceGroundedSpec("ambiguous-trace", traces[0].purpose, {
        sourceFile: "game.js",
        symbol: "missing",
        exactSource: "start();",
        nodeType: "statement",
        observationPoint: "before_statement"
      }),
      {
        traceName: "skipped-trace",
        purpose: traces[1].purpose,
        status: "not_found",
        triggerBoundary: null,
        anchor: null,
        probeAssertion: null,
        sourceEvidence: [],
        reason: "no source-grounded trigger"
      }
    ],
    probePlans: [
      probePlan(
        "target-001",
        sourceGroundedSpec("ambiguous-trace", traces[0].purpose, {
          sourceFile: "game.js",
          symbol: "missing",
          exactSource: "start();",
          nodeType: "statement",
          observationPoint: "before_statement"
        })
      ),
      {
        targetId: "target-002",
        traceName: "skipped-trace",
        purpose: traces[1].purpose,
        status: "not_found",
        triggerBoundary: null,
        anchor: null,
        capture: null,
        assertion: null,
        sourceEvidence: [],
        reason: "no source-grounded trigger"
      }
    ]
  };

  try {
    const initial = await instrumentTriggerSpecs({
      sourceRoot,
      outputRoot: initialRoot,
      triggerSpecs: suite.triggerSpecs,
      typescript: null
    });
    assert.deepEqual(initial.summary, {
      total: 2,
      ambiguous: 1,
      skipped: 1
    });

    const requests = [];
    const calls = [];
    const output = await resolveTriggerFailures({
      profile: {
        maxSourceBytes: 10000,
        maxSourceFileBytes: 10000
      },
      targetPlan,
      suite,
      instrumentation: initial,
      sourceRoot,
      outputRoot: resolvedRoot,
      maxRounds: 2,
      systemPrompt: "repair one ambiguous trigger",
      createCompletion: async (_profile, messages) => {
        requests.push(messages);
        const repaired = sourceGroundedSpec(
          "ambiguous-trace",
          traces[0].purpose,
          {
            sourceFile: "game.js",
            symbol: "first",
            exactSource: "function first() { start(); }",
            nodeType: "function",
            observationPoint: "entry"
          }
        );
        return {
          text: JSON.stringify({ version: 2, triggerSpecs: [repaired] }),
          payload: { fixture: true }
        };
      },
      onCall: (call) => calls.push(call)
    });

    assert.equal(requests.length, 1);
    assert.equal(calls.length, 1);
    assert.match(requests[0][1].content, /MECHANICAL LOCATOR DIAGNOSTIC/);
    assert.match(requests[0][1].content, /has 2 matches/);
    assert.deepEqual(output.targetPlan.targets, [targetPlan.targets[0]]);
    assert.deepEqual(
      output.traceSuite.traces.map((item) => item.name),
      ["ambiguous-trace"]
    );
    assert.deepEqual(
      output.traceSuite.scenarios.map((item) => item.targetId),
      ["target-001"]
    );
    assert.deepEqual(
      output.traceSuite.probePlans.map((item) => item.targetId),
      ["target-001"]
    );
    assert.equal(
      output.traceSuite.probePlans[0].anchor.exactSource,
      "function first() { start(); }"
    );
    assert.deepEqual(output.instrumentation.summary, {
      total: 1,
      instrumented: 1
    });
    assert.equal(output.report.status, "completed");
    assert.equal(output.report.removed[0].traceName, "skipped-trace");
    assert.equal(output.report.repairs[0].status, "repaired");
    assert.equal(await readFile(join(sourceRoot, "game.js"), "utf8"), source);
    const instrumented = await readFile(join(resolvedRoot, "game.js"), "utf8");
    assert.match(instrumented, /001:ambiguous-trace/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

function trace(name, purpose, targetId) {
  return {
    version: 1,
    name,
    purpose,
    coverage: [targetId],
    events: []
  };
}

function scenario(targetId, originalTarget) {
  return {
    targetId,
    originalTarget,
    activation: "fixture activation",
    triggerState: {
      description: "fixture trigger state",
      whyThisIsTheTrigger: "fixture"
    },
    expectedOutcome: {
      description: originalTarget,
      judge: "vlm"
    },
    traceGoal: "enter fixture trigger state",
    mustNotValidateInTrace: [originalTarget],
    sourceEvidence: []
  };
}

function probePlan(targetId, spec) {
  return {
    targetId,
    traceName: spec.traceName,
    purpose: spec.purpose,
    status: spec.status,
    triggerBoundary: spec.triggerBoundary,
    anchor: {
      sourceFile: spec.anchor.sourceFile,
      symbol: spec.anchor.symbol,
      exactSource: spec.anchor.exactSource,
      spanKind: "statement"
    },
    capture: {
      mode: "before_statement"
    },
    assertion: spec.probeAssertion,
    sourceEvidence: spec.sourceEvidence
  };
}

function sourceGroundedSpec(traceName, purpose, anchor) {
  return {
    traceName,
    purpose,
    status: "source_grounded",
    triggerBoundary: {
      kind: "function_call",
      description: purpose,
      whyThisProvesTrigger: purpose,
      excludedOutcomes: []
    },
    anchor,
    probeAssertion: {
      type: "reached",
      minimumCount: 1
    },
    sourceEvidence: []
  };
}
