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

test("online evaluation independently tracks assertions for multiple probes", () => {
  const sandbox = {};
  runInNewContext(
    triggerProbeInitScript({
      assertionsByProbeId: {
        "fixture:reached": {
          type: "reached",
          minimumCount: 2
        },
        "fixture:transition": {
          type: "state_transition",
          operator: "decreased"
        }
      }
    }),
    sandbox
  );
  const probe = sandbox[TRIGGER_PROBE_GLOBAL];

  probe("reached", "fixture:reached");
  probe("state", "fixture:transition", 4, "before");
  probe("state", "fixture:transition", 1, "after");
  probe("reached", "fixture:reached");
  probe("reached", "fixture:unconfigured");

  const records = probe.snapshot().records;
  assert.equal(records["fixture:reached"].assertionEvaluation.passed, true);
  assert.equal(records["fixture:reached"].assertionEvaluation.evaluatedCount, 2);
  assert.equal(records["fixture:transition"].assertionEvaluation.passed, true);
  assert.deepEqual(
    JSON.parse(JSON.stringify(
      records["fixture:transition"].assertionEvaluation.matchedTransition
    )),
    { before: 4, after: 1 }
  );
  assert.equal(records["fixture:unconfigured"].assertionEvaluation, null);
});
