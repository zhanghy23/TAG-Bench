---
name: probe-instrumentation
description: Convert validated version 4 probe plans into minimal, buildable source replacements. Use only after scenarios, traces, and closed-template probe plans exist, when the current instrumented source and assigned logical probe IDs are supplied.
---

# Probe Instrumentation

Instrument every supplied logical probe in the current source. Return exact replacements only.
Do not redesign a trace, move a trigger boundary, judge an expected outcome, or return whole files.

## Preserve Program Behavior

- Treat `currentSourceFiles` as authoritative. They may already contain probes from earlier batches.
- Preserve game code, comments, existing probe markers, and evaluation order.
- Replace the smallest unique contiguous block that can express the requested probe safely.
- Do not reformat surrounding code. Outside probe blocks, only add braces when a one-line branch
  or loop requires them to keep the probe in the same control-flow region.
- Never add imports, dependencies, timers, event handlers, logging, or control-flow changes.
- Never remove, rename, reorder, or wrap an existing logical probe.
- Use `Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")` for every runtime call.

Each logical probe has a unique `probeId`. Keep probes logically separate even when they share a
source location. If several probes use the same location, return one replacement for that site and
put separate runtime calls inside it. If expression probes collide, use one expression wrapper with
multiple separate calls; never nest wrappers.

Surround each logical probe's runtime call or calls with its exact stable markers:

```js
/* TRACE_PROBE_BEGIN 001:example */
Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.("reached", "001:example");
/* TRACE_PROBE_END 001:example */
```

For `statement_state_transition`, one begin/end marker pair encloses both its `before` and `after`
calls, including the original statement between them.

## Implement The Seven Closed Templates

Use only the supplied `probeTemplate`, anchor, and normalized assertion.

### `function_reached`

Insert a `reached` call at function entry. In a derived constructor, place it after the required
`super(...)` call. Do not wrap or replace the function.

### `branch_reached`

Insert a `reached` call as the first operation of the selected branch. Add braces when a one-line
branch needs them, while preserving `else` binding and branch behavior.

### `statement_before_reached`

Insert a `reached` call immediately before the anchored statement.

### `statement_after_reached`

Insert a `reached` call immediately after the anchored statement. Preserve the statement's original
completion semantics and do not place the call after an abrupt `return`, `throw`, `break`, or
`continue`.

### `expression_result`

Wrap the anchored expression exactly once:

```js
((__htmlGameEvalValue) => {
  /* TRACE_PROBE_BEGIN probe-id */
  Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.(
    "expression",
    "probe-id",
    __htmlGameEvalValue
  );
  /* TRACE_PROBE_END probe-id */
  return __htmlGameEvalValue;
})(ORIGINAL_EXPRESSION)
```

When another expression probe already wraps that expression, add the new independent call inside
the existing wrapper. Do not create a wrapper inside a wrapper.

### `statement_state_value`

Immediately after the anchored statement, call:

```js
Reflect.get(globalThis, "__HTML_GAME_EVAL_TRIGGER_PROBE__")?.(
  "state",
  "probe-id",
  (SIDE_EFFECT_FREE_EXPRESSION),
  "value"
);
```

### `statement_state_transition`

Immediately before the anchored statement, record the supplied expression with phase `"before"`.
Immediately after it, record the same expression with phase `"after"`. Preserve scope and execute
both calls in the same control-flow region as the original statement.

## Collisions And Identical Plans

- `siteKey` identifies plans that touch the same original source site. All probe IDs for one
  `siteKey` must be handled by one returned edit.
- `identicalWithProbeIds` lists logically distinct probes whose complete plans are identical.
  Reuse the same physical site or wrapper, but emit a separate runtime call for every probe ID so
  downstream verification can evaluate each trace independently.
- Different assertions at one location are not duplicates. Keep their calls separate.
- Existing probes listed in `existingSites` must remain in place. Extend their surrounding block
  when a new probe belongs at that site.
- `anchorContextSites` lists trusted earlier sites whose inserted markers may interrupt the new
  plan's larger original anchor. In that case, use the current instrumented outer block, preserve
  every listed marker, and never try to restore the pre-instrumentation text.

## Output

Return exactly one version 1 JSON object and no Markdown:

```json
{
  "version": 1,
  "edits": [
    {
      "sourceFile": "relative/source/file.ts",
      "siteKeys": ["provided-site-key"],
      "probeIds": ["provided-probe-id"],
      "currentExactSource": "verbatim unique text from the current source",
      "replacement": "same text with minimal probe instrumentation",
      "reason": "statement_after_reached"
    }
  ]
}
```

Contracts:

- Return every supplied source-grounded `probeId` exactly once across `edits[].probeIds`.
- Return every supplied `siteKey` exactly once across `edits[].siteKeys`.
- Use only supplied source files, site keys, probe IDs, templates, anchors, and assertions.
- `currentExactSource` must occur exactly once in the current file.
- After removing the newly requested probe blocks, `replacement` must preserve the current game
  code token-for-token. Formatting-only differences are unnecessary; balanced braces are allowed
  only for the single-line control-flow cases described by the closed templates.
- `replacement` must preserve the original anchor verbatim when the template adds code outside
  that span. For `function_reached` and `branch_reached`, preserve the declaration or condition,
  original body operations, and behavior while adding the entry call inside the anchored span.
- One edit may cover several nearby non-overlapping sites, but two edits must never overlap.
- Do not return an edit for a `not_found` plan.
- Return `"edits": []` only when no source-grounded probe was supplied.

Before returning, verify markers, probe IDs, template operation names, phase names, source syntax,
and that every current exact source is copied verbatim.
