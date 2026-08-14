import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { verifyTraceTarget } from "../src/visual-trigger-verifier.mjs";

test("visual trigger judgment preserves source-probe coverage and adds its synthetic target", async () => {
  const outputDir = await mkdtemp(join(tmpdir(), "visual-trigger-"));
  const before = join(outputDir, "before.png");
  const after = join(outputDir, "after.png");
  await Promise.all([
    writeFile(before, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1])),
    writeFile(after, Buffer.from([0x89, 0x50, 0x4e, 0x47, 2]))
  ]);
  const trace = {
    version: 1,
    name: "toggle-autofire-off",
    purpose: "press F while autofire is enabled",
    coverage: ["target-027"],
    viewport: { width: 800, height: 600 },
    target: { randomSeed: "fixed" },
    timing: { maxDurationMs: 1000, postTriggerObservationMs: 100 },
    events: [
      { t: 100, type: "key.press", key: "f" },
      { t: 500, type: "key.down", key: "f" },
      { t: 500, type: "marker", label: "trigger state observation window" },
      { t: 600, type: "wait" }
    ]
  };
  const suite = {
    version: 3,
    traces: [trace],
    scenarios: [{
      targetId: "target-027",
      targetCondition: "Press F during active play while autofire is enabled.",
      activation: "Press F while AUTOFIRE ON is visible.",
      triggerState: { description: "The disabling F input is delivered." }
    }],
    probePlans: [{
      targetId: "target-027",
      traceName: trace.name,
      status: "visual_fallback",
      visualProbe: {
        triggerQuestion: "Was F delivered while AUTOFIRE ON was visible?",
        triggerEvidence: ["AUTOFIRE ON is visible"]
      }
    }],
    triggerSpecs: [{
      targetId: "target-027",
      traceName: trace.name,
      status: "visual_fallback",
      probeAssertion: null
    }]
  };
  const instrumentation = {
    entries: [{
      traceName: trace.name,
      status: "visual_fallback",
      probeId: null
    }]
  };
  let completionMessages;
  try {
    const verification = await verifyTraceTarget({
      profile: {},
      suite,
      instrumentation,
      traceNumber: 1,
      outputDir,
      verifySuite: async () => ({
        version: 1,
        summary: { total: 1, passed: 0, failed: 1 },
        passedProbeIds: ["source-probe-a"],
        failedProbeIds: [],
        results: [{
          index: 0,
          traceName: trace.name,
          status: "failed",
          reason: "visual trigger requires multimodal judgment",
          passedProbeIds: ["source-probe-a"],
          failedProbeIds: [],
          observedProbeIds: ["source-probe-a"],
          triggerScreenshotPaths: [before, after]
        }]
      }),
      createCompletion: async (_profile, messages) => {
        completionMessages = messages;
        const value = {
          version: 1,
          status: "pass",
          reason: "AUTOFIRE ON is visible before the harness-confirmed F input.",
          visibleEvidence: ["AUTOFIRE ON is visible"],
          actionEvidenceAccepted: true
        };
        return { text: JSON.stringify(value), payload: {} };
      }
    });

    assert.equal(verification.results[0].status, "passed");
    assert.deepEqual(
      verification.results[0].passedProbeIds,
      ["source-probe-a", "visual:target-027"]
    );
    assert.deepEqual(
      verification.passedProbeIds,
      ["source-probe-a", "visual:target-027"]
    );
    const promptText = completionMessages[1].content[0].text;
    assert.match(promptText, /harnessVerifiedExecuted/);
    assert.match(promptText, /"key": "f"/);
    assert.doesNotMatch(promptText, /AUTOFIRE OFF/);
    assert.equal(
      completionMessages[1].content.filter(
        (item) => item.type === "image_url"
      ).length,
      2
    );
  } finally {
    await rm(outputDir, { recursive: true, force: true });
  }
});
