---
name: trigger-spec
description: Classify every structured HTML game trigger condition and replay trace into one single probe, a missing requirement, or a condition that requires unsupported composite instrumentation.
---

# Trigger Specification

Return exactly one disposition for every supplied structured requirement and replay trace:

- `single_probe`: one source location and one of the seven closed templates can prove the complete
  trigger condition. This is the only disposition that proceeds to source instrumentation.
- `requirement_missing`: source inspection conclusively proves that the candidate game does not
  implement the requirement. This is a benchmark failure and receives no probe.
- `composite_required`: the game implements the requirement, but no single source location and no
  one closed template can prove its complete trigger. Multiple source observations would be needed.
  Report this limitation only; do not design, return, or instrument a composite probe.

Never return a visual fallback or any legacy disposition. Generate plans only; do not instrument,
execute, judge, or repair.

## Trigger, Not Outcome

Prove only that the replay entered `requirement.condition`. Never assert
`requirement.expectedOutcome`. Copy excluded visual, audio, animation, score, life, text, or other
downstream results into `triggerBoundary.excludedOutcomes` for `single_probe`.

Prefer the earliest, narrowest activation boundary that proves the complete condition: accepted
input, successful hit-test, branch entry, completed initiating call, lifecycle entry, or required
state transition.

## Seven Closed Single-Probe Templates

Every `single_probe` chooses exactly one template:

| `probeTemplate` | Harness expansion | Use when |
| --- | --- | --- |
| `function_reached` | function entry + reached | Entering a function proves the condition. |
| `branch_reached` | branch entry + reached | Entering a branch proves the condition. |
| `statement_before_reached` | before statement + reached | Arrival before the statement proves it. |
| `statement_after_reached` | after statement + reached | Statement completion proves it. |
| `expression_result` | wrapped expression result | The expression value distinguishes it. |
| `statement_state_value` | state value after statement | One side-effect-free value distinguishes it. |
| `statement_state_transition` | before/after around statement | One value transition distinguishes it. |

Prefer reached templates. A `statement_state_value` expression may be a side-effect-free boolean
conjunction, such as `this.state === "active" && enemy.origin === "splitter-child"`, when every term
is available at the same runtime source location. This remains one single probe.

Do not return `anchor.spanKind`, `capture`, or a typed assertion. The harness derives them.
Reached templates require `assertionParameters: null`.

For `expression_result`:

```json
{ "operator": "===", "expected": true }
```

For `statement_state_value`:

```json
{
  "expression": "sideEffectFreeValue",
  "operator": "===",
  "expected": true
}
```

For `statement_state_transition`:

```json
{ "expression": "sideEffectFreeValue", "operator": "changed" }
```

Allowed value operators are `===`, `!==`, `>`, `>=`, `<`, and `<=`. Transitions also allow
`changed`, `increased`, or `decreased`. Expressions must be side-effect-free and in scope.

## Exact Anchors

Each single probe has one mechanically locatable anchor:

- Copy `exactSource` verbatim from one contiguous span.
- It must occur exactly once in `sourceFile` and `symbol`.
- Normally use the syntax span acted on by the template. When that inner span is repeated, use the
  smallest unique enclosing syntax span containing exactly one intended inner span. Instrumentation
  still fires inside the intended callback or branch, not after merely registering it.
- Do not combine fragments, rewrite source, synthesize a new branch, or use line numbers.
- A repeated narrow callback is not grounds for `composite_required` when a unique enclosing
  registration, assignment, call, or statement identifies the intended runtime span.

## Three-State Decision

Choose in this order:

1. Can one anchor, including one safe conjunction or one transition, prove the complete trigger?
   Return `single_probe`.
2. Does the source conclusively omit the requirement? Return `requirement_missing` with concrete
   absence evidence and `finalDecision.requirementSatisfied=false`.
3. Otherwise, if the source implements the requirement but proving the complete trigger requires
   observations from more than one runtime location, return `composite_required` with implementation
   evidence and explicit attempted single-probe strategies.

Do not return a partial single probe that proves only one clause of the trigger. Do not describe
component anchors, ordered steps, correlation IDs, entity matching, or a composite implementation.

## Output

Return exactly one version 6 JSON object and no Markdown.

Single probe:

```json
{
  "version": 6,
  "probePlans": [{
    "targetId": "exact requirement.targetId",
    "traceName": "exact trace.name",
    "purpose": "exact trace.purpose",
    "status": "single_probe",
    "probeTemplate": "statement_state_value",
    "triggerBoundary": {
      "kind": "input_accepted",
      "description": "complete trigger boundary",
      "whyThisProvesTrigger": "why this one observation is sufficient",
      "excludedOutcomes": ["downstream expected result"]
    },
    "anchor": {
      "sourceFile": "src/main.ts",
      "symbol": "Game.bindInput",
      "exactSource": "verbatim statement"
    },
    "assertionParameters": {
      "expression": "this.state === 'active' && this.autoFire === true",
      "operator": "===",
      "expected": true
    },
    "sourceEvidence": []
  }]
}
```

Missing requirement:

```json
{
  "version": 6,
  "probePlans": [{
    "targetId": "exact id",
    "traceName": "exact name",
    "purpose": "exact purpose",
    "status": "requirement_missing",
    "probeTemplate": null,
    "triggerBoundary": null,
    "anchor": null,
    "assertionParameters": null,
    "sourceEvidence": [],
    "implementationEvidence": [{
      "sourceFile": "src/main.ts",
      "symbol": "inspected related symbol",
      "evidence": "concrete affirmative evidence of omission"
    }],
    "reason": "the requirement is not implemented",
    "finalDecision": { "requirementSatisfied": false }
  }]
}
```

Composite required but not supported:

```json
{
  "version": 6,
  "probePlans": [{
    "targetId": "exact id",
    "traceName": "exact name",
    "purpose": "exact purpose",
    "status": "composite_required",
    "probeTemplate": null,
    "triggerBoundary": null,
    "anchor": null,
    "assertionParameters": null,
    "sourceEvidence": [],
    "implementationEvidence": [{
      "sourceFile": "src/main.ts",
      "symbol": "implementation symbol",
      "evidence": "why the requirement is implemented"
    }],
    "attemptedSingleProbeStrategies": [
      "why the closest single anchor proves only part of the condition",
      "why no state-value conjunction or transition is available at one source location"
    ],
    "reason": "the complete trigger requires multiple source observations; composite instrumentation is not generated"
  }]
}
```
