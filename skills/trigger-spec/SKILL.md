---
name: trigger-spec
description: Derive source-grounded, mechanically locatable probe plans for HTML game replay traces. Use after target scenarios and replay traces have been generated, when each trace must be mapped to one exact source anchor and one closed probe template that proves entry into the trigger state without judging the expected outcome.
---

# Trigger Specification

Map every supplied scenario and replay trace to exactly one trigger boundary, one exact source
anchor, and one closed `probeTemplate`. Generate plans only; do not instrument code, execute
traces, judge results, repair actions, or produce visual verification plans.

## Separate Trigger From Outcome

Choose the earliest, narrowest boundary that proves the replay entered `scenario.triggerState`:

- Use accepted input or successful hit-test entry for an interaction trigger.
- Use branch entry for a rule or mechanic trigger.
- Use a completed call statement for behavior initiated through a helper.
- Use a lifecycle boundary for page, scene, round, or entity initialization.
- Use a value or transition template only when reaching a location cannot distinguish the
  required trigger state.

Reaching the trigger is sufficient even if downstream code later produces a wrong result.
Never assert `scenario.expectedOutcome`. Copy excluded visual, audio, animation, score, life,
text, or other downstream results into `triggerBoundary.excludedOutcomes`.

## Choose One Closed Template

Choose exactly one template from this table. Never invent a template and never return
`spanKind`, `capture`, or a typed assertion; the harness derives those fields deterministically.

| `probeTemplate` | Harness expansion | Use when |
| --- | --- | --- |
| `function_reached` | `function + function_entry + reached` | Entering the function proves the trigger. |
| `branch_reached` | `branch + branch_entry + reached` | Entering the selected branch proves the trigger. |
| `statement_before_reached` | `statement + before_statement + reached` | Arrival immediately before the statement proves the trigger. |
| `statement_after_reached` | `statement + after_statement + reached` | Completion of the statement proves the trigger. Prefer this for function-call or assignment statements. |
| `expression_result` | `expression + wrap_expression + expression_result` | Only the anchored expression's evaluated result distinguishes the trigger. |
| `statement_state_value` | `statement + after_statement + state_value` | A side-effect-free in-scope value after the statement distinguishes the trigger. |
| `statement_state_transition` | `statement + around_statement + state_transition` | A before/after state change across one statement distinguishes the trigger. |

Prefer the first four reached templates. Use the last three only when source-location reachability
alone is insufficient.

Examples:

- A scheduled `hop(...)` call was initiated: `statement_after_reached`.
- A damage branch was entered: `branch_reached`.
- A predicate must evaluate to `true`: `expression_result`.
- A state must change across one assignment: `statement_state_transition`.

## Return One Exact Anchor

`anchor` is a machine-location contract:

- Return exactly one primary anchor for each source-grounded trace.
- Copy `anchor.exactSource` verbatim from one contiguous source span.
- The exact text must identify one syntax span and occur exactly once inside the specified
  `sourceFile` and `symbol`.
- Never combine fragments, rewrite source, derive a synthetic condition, or use line numbers as
  a substitute for exact text.
- Match the source shape required by the selected template: complete function, branch,
  statement, or expression.
- For `expression_result`, return only the expression and omit its trailing semicolon.
- Evidence may cite several locations, but only `anchor` designates the capture site.

## Supply Parameters Only For Advanced Templates

Set `assertionParameters` to `null` for all reached templates.

For `expression_result`, return:

```json
{
  "operator": "===",
  "expected": true
}
```

For `statement_state_value`, return:

```json
{
  "expression": "sideEffectFreeValue",
  "operator": "===",
  "expected": "required trigger-state value"
}
```

For `statement_state_transition`, return:

```json
{
  "expression": "sideEffectFreeValue",
  "operator": "changed"
}
```

Allowed value operators are `===`, `!==`, `>`, `>=`, `<`, and `<=`. Transition templates may
also use `changed`, `increased`, or `decreased`; omit `expected` for those three operators.
Every expression must be side-effect-free and in scope at the capture site.

## Source Grounding

- Cite only existing paths, symbols, expressions, states, and call sites.
- Do not assume the trace succeeds.
- Return `not_found` rather than a compound, non-unique, outcome-dependent, or
  non-instrumentable anchor.
- Preserve `targetId`, `traceName`, and `purpose` exactly and preserve input order.

## Output

Return exactly one version 4 JSON object and no Markdown:

```json
{
  "version": 4,
  "probePlans": [
    {
      "targetId": "exact scenario.targetId",
      "traceName": "exact trace.name",
      "purpose": "exact trace.purpose",
      "status": "source_grounded",
      "probeTemplate": "statement_after_reached",
      "triggerBoundary": {
        "kind": "input_accepted | hit_test_success | function_call | branch_entry | lifecycle_entry | state_transition",
        "description": "single trigger boundary",
        "whyThisProvesTrigger": "why the selected template and anchor prove triggerState entry",
        "excludedOutcomes": ["downstream expected outcome excluded from probe validation"]
      },
      "anchor": {
        "sourceFile": "relative/source/file.ts",
        "symbol": "existing function, method, class, or state symbol",
        "exactSource": "one verbatim contiguous source span"
      },
      "assertionParameters": null,
      "sourceEvidence": [
        {
          "sourceFile": "relative/source/file.ts",
          "symbol": "existing symbol",
          "evidence": "why the anchor proves triggerState entry"
        }
      ]
    }
  ]
}
```

For no reliable anchor, return:

```json
{
  "targetId": "exact scenario.targetId",
  "traceName": "exact trace.name",
  "purpose": "exact trace.purpose",
  "status": "not_found",
  "probeTemplate": "not_found",
  "triggerBoundary": null,
  "anchor": null,
  "assertionParameters": null,
  "sourceEvidence": [],
  "reason": "concise explanation"
}
```

Before returning, verify that every plan uses one listed template, every reached template has
`assertionParameters: null`, every advanced template has the required parameters, and the plan
count and order exactly match the supplied scenarios and traces.
