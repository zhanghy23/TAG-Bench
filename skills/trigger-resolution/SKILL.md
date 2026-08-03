---
name: trigger-resolution
description: Repair one mechanically ambiguous source-grounded trigger specification after deterministic source location failed.
---

# Trigger Resolution

Repair exactly one trigger specification rejected as `ambiguous` by the mechanical source
locator. Return a revised specification only; do not alter the replay trace, generate actions,
instrument code, execute the game, or judge visual results.

The locator diagnostic is authoritative. The rejected `anchor.exactSource` matched more than one
location in its declared scope. Choose a different earliest, narrowest anchor that:

- is copied verbatim from one contiguous source span in the supplied snapshot;
- occurs exactly once inside the declared `sourceFile` and `symbol`;
- proves the trace's semantic trigger rather than a downstream outcome;
- supports one non-mutating structured probe assertion;
- preserves the supplied `traceName` and `purpose` exactly.

Do not merely repeat the rejected anchor. Correct an invalid symbol when a real enclosing
function, method, constructor, or class member is present. Prefer a unique surrounding statement
or condition over an overly broad function body.

Return exactly one JSON object:

```json
{
  "version": 2,
  "triggerSpecs": [
    {
      "traceName": "exact supplied trace.name",
      "purpose": "exact supplied trace.purpose",
      "status": "source_grounded",
      "triggerBoundary": {
        "kind": "event_accepted | hit_test_success | function_call | branch_entry | state_transition",
        "description": "single semantic trigger",
        "whyThisProvesTrigger": "why this boundary proves the target was activated",
        "excludedOutcomes": []
      },
      "anchor": {
        "sourceFile": "relative/source/file.ts",
        "symbol": "existing source symbol",
        "exactSource": "one unique verbatim contiguous source span",
        "nodeType": "function | statement | branch | call_expression | expression | assignment",
        "observationPoint": "entry | before_statement | after_statement | branch_entry | after_expression"
      },
      "probeAssertion": {
        "type": "reached",
        "minimumCount": 1
      },
      "sourceEvidence": []
    }
  ]
}
```

When no reliable unique anchor exists, return one `not_found` entry with null
`triggerBoundary`, `anchor`, and `probeAssertion`, plus a concise `reason`. Do not invent source
text, combine fragments, or return multiple alternatives.
