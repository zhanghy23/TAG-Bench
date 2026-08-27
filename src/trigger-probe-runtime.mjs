export const TRIGGER_PROBE_GLOBAL = "__HTML_GAME_EVAL_TRIGGER_PROBE__";

export function triggerProbeInitScript({
  targetProbeId = null,
  assertion = null,
  assertionsByProbeId = null
} = {}) {
  const normalizedAssertions = {};
  for (const [probeId, probeAssertion] of Object.entries(assertionsByProbeId || {})) {
    if (probeAssertion) normalizedAssertions[String(probeId)] = probeAssertion;
  }
  if (targetProbeId != null && assertion) {
    normalizedAssertions[String(targetProbeId)] = assertion;
  }
  const globalName = JSON.stringify(TRIGGER_PROBE_GLOBAL);
  const config = JSON.stringify({
    assertionsByProbeId: normalizedAssertions
  });
  return `(() => {
    const config = ${config};
    const records = Object.create(null);
    const maxObservations = 100;
    const retainedInitialObservations = 25;
    let sequence = 0;
    const safeValue = (value) => {
      if (value == null || ["string", "number", "boolean"].includes(typeof value)) return value;
      try {
        return JSON.parse(JSON.stringify(value));
      } catch {
        return String(value);
      }
    };
    const deepEqual = (left, right) => {
      if (Object.is(left, right)) return true;
      if (typeof left !== typeof right || left == null || right == null) return false;
      if (Array.isArray(left) || Array.isArray(right)) {
        return Array.isArray(left) && Array.isArray(right) &&
          left.length === right.length &&
          left.every((value, index) => deepEqual(value, right[index]));
      }
      if (typeof left !== "object") return false;
      const leftKeys = Object.keys(left).sort();
      const rightKeys = Object.keys(right).sort();
      return leftKeys.length === rightKeys.length &&
        leftKeys.every(
          (key, index) =>
            key === rightKeys[index] &&
            deepEqual(left[key], right[key])
        );
    };
    const compare = (actual, operator, expected) => {
      if (operator === "===") return deepEqual(actual, expected);
      if (operator === "!==") return !deepEqual(actual, expected);
      if (operator === ">") return actual > expected;
      if (operator === ">=") return actual >= expected;
      if (operator === "<") return actual < expected;
      if (operator === "<=") return actual <= expected;
      return false;
    };
    const compareTransition = (transition, assertion) => {
      if (assertion.operator === "changed") {
        return !deepEqual(transition.before, transition.after);
      }
      if (assertion.operator === "increased") {
        return transition.after > transition.before;
      }
      if (assertion.operator === "decreased") {
        return transition.after < transition.before;
      }
      return compare(transition.after, assertion.operator, assertion.expected);
    };
    const updateAssertion = (item, observation, assertion) => {
      const evaluation = item.assertionEvaluation;
      if (!evaluation || !assertion) return;

      if (assertion.type === "reached") {
        evaluation.evaluatedCount = item.count;
        if (!evaluation.passed && item.count >= Number(assertion.minimumCount || 1)) {
          evaluation.passed = true;
          evaluation.matchedObservation = observation;
          evaluation.matchedSequence = observation.sequence;
        }
        return;
      }

      if (
        assertion.type === "expression_result" &&
        observation.kind === "expression_result"
      ) {
        evaluation.evaluatedCount++;
        if (
          !evaluation.passed &&
          compare(observation.value, assertion.operator, assertion.expected)
        ) {
          evaluation.passed = true;
          evaluation.matchedObservation = observation;
          evaluation.matchedSequence = observation.sequence;
        }
        return;
      }

      if (
        assertion.type === "state_value" &&
        observation.kind === "state" &&
        observation.phase === "value"
      ) {
        evaluation.evaluatedCount++;
        if (
          !evaluation.passed &&
          compare(observation.value, assertion.operator, assertion.expected)
        ) {
          evaluation.passed = true;
          evaluation.matchedObservation = observation;
          evaluation.matchedSequence = observation.sequence;
        }
        return;
      }

      if (assertion.type === "state_transition" && observation.kind === "state") {
        if (observation.phase === "before") {
          item.pendingStateBefore = observation;
          return;
        }
        if (observation.phase === "after" && item.pendingStateBefore) {
          const transition = {
            before: item.pendingStateBefore.value,
            after: observation.value
          };
          item.pendingStateBefore = null;
          evaluation.evaluatedCount++;
          if (
            !evaluation.passed &&
            compareTransition(transition, assertion)
          ) {
            evaluation.passed = true;
            evaluation.matchedTransition = {
              ...transition,
              afterObservation: observation
            };
            evaluation.matchedObservation = observation;
            evaluation.matchedSequence = observation.sequence;
          }
        }
      }
    };
    const retainObservation = (item, observation) => {
      if (item.observations.length < maxObservations) {
        item.observations.push(observation);
        return;
      }
      item.observations.splice(retainedInitialObservations, 1);
      item.observations.push(observation);
      item.observationsTruncated = true;
    };
    const record = (id, kind, value, phase) => {
      const key = String(id);
      const assertion = config.assertionsByProbeId[key] || null;
      const item = records[key] || (records[key] = {
        id: key,
        count: 0,
        firstSequence: null,
        lastSequence: null,
        observations: [],
        observationsTruncated: false,
        assertionEvaluation: assertion
          ? {
              type: assertion.type,
              passed: false,
              evaluatedCount: 0,
              matchedObservation: null,
              matchedTransition: null,
              matchedSequence: null
            }
          : null
      });
      if (!Object.prototype.hasOwnProperty.call(item, "pendingStateBefore")) {
        Object.defineProperty(item, "pendingStateBefore", {
          value: null,
          writable: true,
          enumerable: false
        });
      }
      const current = ++sequence;
      item.count++;
      if (item.firstSequence == null) item.firstSequence = current;
      item.lastSequence = current;
      const observation = {
        sequence: current,
        kind,
        phase: phase || null,
        atMs: typeof performance !== "undefined" ? performance.now() : Date.now(),
        value: safeValue(value)
      };
      retainObservation(item, observation);
      updateAssertion(item, observation, assertion);
    };
    const api = (operation, id, value, phase) => {
      if (operation === "reached") record(id, "reached", true, null);
      else if (operation === "expression") record(id, "expression_result", value, null);
      else if (operation === "state") record(id, "state", value, phase);
      return value;
    };
    Object.assign(api, {
      version: 1,
      reached(id) {
        return api("reached", id);
      },
      expression(id, value) {
        return api("expression", id, value);
      },
      state(id, phase, value) {
        return api("state", id, value, phase);
      },
      reset() {
        for (const key of Object.keys(records)) delete records[key];
        sequence = 0;
      },
      snapshot() {
        return {
          version: 1,
          sequence,
          records: JSON.parse(JSON.stringify(records))
        };
      }
    });
    Object.defineProperty(globalThis, ${globalName}, {
      value: api,
      configurable: true
    });
  })();`;
}

export async function installTriggerProbeRuntime(context, options = {}) {
  await context.addInitScript({ content: triggerProbeInitScript(options) });
}

export async function readTriggerProbeSnapshot(page) {
  return page.evaluate((globalName) => {
    const api = globalThis[globalName];
    return api?.snapshot?.() || { version: 1, sequence: 0, records: {} };
  }, TRIGGER_PROBE_GLOBAL);
}
