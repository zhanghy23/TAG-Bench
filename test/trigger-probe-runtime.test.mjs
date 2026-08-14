import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {
  TRIGGER_PROBE_GLOBAL,
  triggerProbeInitScript
} from "../src/trigger-probe-runtime.mjs";

test("runtime ignores unsupported operations", () => {
  const context = vm.createContext({ performance: { now: () => 100 } });
  vm.runInContext(triggerProbeInitScript({
    assertionsByProbeId: { logical: { type: "reached", minimumCount: 1 } }
  }), context);
  const api = context[TRIGGER_PROBE_GLOBAL];
  api("unsupported_operation", "logical");
  assert.equal(api.snapshot().records.logical, undefined);
  api("reached", "logical");
  assert.equal(api.snapshot().records.logical.assertionEvaluation.passed, true);
});
