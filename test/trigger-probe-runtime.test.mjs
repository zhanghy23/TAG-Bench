import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import {
  TRIGGER_PROBE_GLOBAL,
  triggerProbeInitScript
} from "../src/trigger-probe-runtime.mjs";
import { evaluateProbeAssertion } from "../src/trigger-verifier.mjs";

test("online assertion evaluation is not limited by retained observations", () => {
  const probeId = "fixture:late-match";
  const assertion = {
    type: "expression_result",
    operator: "===",
    expected: true
  };
  const sandbox = {};
  runInNewContext(
    triggerProbeInitScript({
      targetProbeId: probeId,
      assertion
    }),
    sandbox
  );
  const probe = sandbox[TRIGGER_PROBE_GLOBAL];

  for (let index = 0; index < 600; index++) {
    probe("expression", probeId, false);
  }
  probe("expression", probeId, true);
  for (let index = 0; index < 25; index++) {
    probe("expression", probeId, false);
  }

  const record = probe.snapshot().records[probeId];
  const evaluation = evaluateProbeAssertion(assertion, record);

  assert.equal(record.count, 626);
  assert.equal(record.observations.length, 100);
  assert.equal(record.observationsTruncated, true);
  assert.equal(record.assertionEvaluation.evaluatedCount, 626);
  assert.equal(record.assertionEvaluation.passed, true);
  assert.equal(record.assertionEvaluation.matchedObservation.value, true);
  assert.equal(evaluation.passed, true);
  assert.equal(evaluation.evaluatedCount, 626);
  assert.equal(evaluation.matchedObservation.value, true);
});

test("online state-transition evaluation keeps the first matching transition", () => {
  const probeId = "fixture:transition";
  const assertion = {
    type: "state_transition",
    operator: "increased"
  };
  const sandbox = {};
  runInNewContext(
    triggerProbeInitScript({
      targetProbeId: probeId,
      assertion
    }),
    sandbox
  );
  const probe = sandbox[TRIGGER_PROBE_GLOBAL];

  probe("state", probeId, 2, "before");
  probe("state", probeId, 1, "after");
  probe("state", probeId, 1, "before");
  probe("state", probeId, 3, "after");
  probe("state", probeId, 3, "before");
  probe("state", probeId, 2, "after");

  const record = probe.snapshot().records[probeId];
  const evaluation = evaluateProbeAssertion(assertion, record);

  assert.equal(record.assertionEvaluation.evaluatedCount, 3);
  assert.deepEqual(
    JSON.parse(JSON.stringify(record.assertionEvaluation.matchedTransition)),
    { before: 1, after: 3 }
  );
  assert.equal(evaluation.passed, true);
});
