---
name: trace-repair
description: Plan the shortest reliable source-grounded interaction path to a game trigger, review deterministic checkpoint images, and minimally repair a failed Trace over multiple rounds. Use when a generated HTML game Trace did not reach its final trigger probe and visual evidence is needed to correct coordinates, timing, action order, or game-stage progression without changing the target or game source.
---

# Trace Repair

Treat each review request as self-contained. Raw messages and images from earlier rounds are
intentionally not resent. The supplied CURRENT TRACE is the complete cumulative Trace produced
by the previous repair, and a compact summary may describe the immediately preceding round.
Treat the source trigger probe as the final authority and visual milestones as repair evidence.

## Invariants

- Never modify the submitted game source, trigger specification, probe assertion, purpose,
  coverage, Trace name, viewport, or coordinate system. A PLAN-stage
  `stateBootstrap.mode = "predecessor_checkpoint"` may only call one normal lifecycle entry and
  declaratively write upstream progression fields in an isolated instrumented-source copy. It
  must not construct target entities, write entity collections, or change type, position,
  velocity, size, health, cooldown, target timers, rules, limits, rendering, probes, or outcome
  logic. Never invent a replacement random-seed string; let the harness search and record seeds.
- Plan the shortest reliable path, not merely the path with the fewest clicks.
- Prefer deterministic actions that tolerate animation and avoid unnecessary random outcomes.
- Use only actions supported by the existing Trace format.
- Keep each Trace within 60 seconds.
- Treat marker labels as annotations, never as evidence that the game reached a state.
- Treat a fixed random seed as reproducibility for the complete action prefix, not as a promise
  that later randomized states survive an earlier action change. Changing inputs, revealed state,
  progress length, or timing can change later deterministic state.
- Require visible game evidence for every milestone. Do not use hidden fields as visual criteria.
- Once a milestone passes, preserve the action prefix that produced it unless later evidence
  proves that prefix prevents the final trigger.
- Diagnose the first failed milestone, then repair every consecutive action and milestone that
  is fully supported by the same supplied visual state. One repair may safely complete several
  milestones or game rounds.
- Do not declare completion unless every milestone passes and the final source probe passes.

## PLAN Stage

Read the source, failed Trace, trigger specification, instrumentation entry, and verification
result. First compare the failed Trace with the supplied probe-verified execution variants. A
donor is another replayed Trace whose probe vector proves that it reached useful prerequisite states.
Each donor includes matched state nodes derived from passed source probes plus stable candidate
action boundaries. Select a specific state node and one supplied boundary; do not infer a reusable
state merely from the donor name or its total probe count.
Some donors also contain a matched node whose `evidenceKind` is `executed_visual`. This is a
VLM-reviewed screenshot state from that exact deterministic replay, accompanied by its passed
probe vector. Select its supplied `stateNodeId` directly when the summary proves the needed
visible prerequisite; never invent a more convenient node id.
When `donorConfidence` is `probe_verified_partial`, the donor did not reach its own intended
target. Trust only its listed `passedProbeIds` and matched state nodes. Never infer that its
purpose, own target, or unlisted later state passed. Such a donor is still useful when a passed
probe proves the exact prerequisite needed by the current target.
Reuse only a donor from the current game/source revision and only through the last action that is
common to both paths. Reusing a state means replaying a verified donor action prefix from page
load with its viewport and deterministic seed; it never means transferring live browser memory.
The donor viewport may differ from the failed Trace viewport. In that case adopt the donor
viewport and its coordinates together exactly; never scale donor coordinates into the failed
Trace viewport.

Choose `current` when no donor is genuinely useful, `donor_full` when the complete donor Trace
ends at a safe prerequisite state, and `donor_prefix` when the paths must diverge before the donor
ends. For `donor_prefix`, return the inclusive `eventIndex` of the last reusable donor event.
Never choose a donor merely because it is long or passed many unrelated probes.

When PRIOR EXECUTED STATE images are attached, they are evidence from the current Trace's most
recent replay. If they visibly prove the next target-specific control or action, use
`bootstrap.mode = "append"`: keep events through `truncateAfterEventIndex` and append every safe
absolute-timestamp Trace event supported by those images. This continuation executes in repair
round 1, avoiding a replay that merely rediscovers the same state. Bootstrap append is valid only
with `reuseDecision.mode = "current"`; donor evidence and current-Trace images must never be mixed.

Derive the source prerequisites leading to the trigger. Convert them into at least 1
ordered visual milestones. There is no fixed upper limit; use as many milestones as the trigger
path needs. Milestones are evidence checkpoints, not a rule that each replay may repair only one.

Design the strategy to fit the supplied hard replay ceiling. Estimate the minimum, recommended,
and maximum number of whole cumulative Trace executions. Count a new execution only when the next
action depends on a genuinely unknown runtime image or random result; do not allocate one replay
per click, milestone, or game round. Classify the primary failure as one of
`deterministic_interaction`, `runtime_state_progress`, `random_dependency`,
`coordinate_or_timing`, or `probe_suspect`.

Use seed mode `keep` for every non-random failure. A reused donor begins with the donor's verified
seed, viewport, startup parameters, and chosen action prefix. Use `switch_if_exhausted` only when reaching
the source trigger actually depends on a randomized offer or layout. A seed-switch plan may use
at most 3 deterministic seed attempts. For `switch_if_exhausted`, always set `maxAttempts` to the
smaller of 3 and the supplied hard replay ceiling; the harness reserves those attempts even if a
model response requests fewer. Choose `maxPerSeed` as the number of executions normally
needed to observe the planned random horizon before considering a switch. It is a decision
threshold, not a hard stop: keep the current seed when the required offer is visible or measurable
progress continues. For a trigger that requires one specifically identified randomized option,
state, or layout, treat the first readable decision point as the random horizon: if it does not
contain the required outcome, request an immediate seed switch while unused seed attempts remain.
Do not spend several stages waiting for a later randomized decision on that seed merely because
ordinary progression can continue.
Do not assume a specific future objective, layout, randomized option, or hidden state unless
visible runtime evidence proves it.

### Test-only predecessor checkpoint

Use `stateBootstrap.mode = "predecessor_checkpoint"` only when the primary failure is
`runtime_state_progress` and normal replay would require impractically long legal progression.
It may skip the long prefix, but it must not set the trigger state itself. Decompose the target as
upstream prerequisite P, natural game transition E, and expected outcome O. The checkpoint may
set P only. The unchanged game must execute E after initialization, and the VLM evaluates O.

Choose the unique no-argument construction statement, such as `new Game();`, and return the same
expression as `constructorExpression`. Select one ordinary lifecycle method such as `startRun`.
Return only primitive-valued `writes` to upstream progression fields and `checks` that prove that
checkpoint. The harness generates the source insertion; you must not return JavaScript code.

Keep P internally coherent. If the lifecycle entry initializes cached or presentation-only fields
that describe an earlier progression value, either synchronize those fields to P or expire the
stale transient presentation. For example, after setting `run.level` to 9, also set a purely
descriptive `levelPopup.level` to 9 or set `levelPopup.time` to 0 so the replay never displays a
contradictory LEVEL 01 popup. Such consistency writes must only describe P; they must not create,
select, move, resize, or otherwise influence the target entity, transition E, or outcome O.

`initialEvents` completely replace the old menu/progression action list. Include a marker and a
short wait long enough for the original transition. When the original transition contains a
random spawn/type/offer, set `seedSearch.maxAttempts` above 1. The harness replays candidate seeds
and accepts only a seed for which the unchanged target probe naturally passes.

Never write `enemies`, `entities`, `bullets`, `pickups`, target type/kind, x/y, vx/vy, radius/size,
speed, hp/life/health, damage, color, child/split/spawn flags, entity cooldowns, or target fields.
Never call `makeEnemy`, `spawn`, collision/update/draw functions, or the target anchor. For a Grow
enemy target, setting a high level and the top-level next-spawn timer is allowed; creating a Grow
enemy or changing its velocity/radius is forbidden.

Use `stateBootstrap.mode = "none"` for coordinate/timing, deterministic interaction, random,
probe-suspect, and naturally short progression failures.

Each checkpoint time must be a deterministic millisecond timestamp within
`trace.timing.maxDurationMs`. Place it after the relevant action and animation delay. Source-only
planning may not know runtime tile values; express such milestones as visible states that the next
checkpoint image sequence can resolve.

Return exactly one JSON object:

```json
{
  "version": 1,
  "stage": "plan",
  "traceName": "unchanged trace name",
  "strategy": "shortest reliable trigger path",
  "reuseDecision": {
    "mode": "current",
    "donorVariantId": null,
    "stateNodeId": null,
    "cutoff": null,
    "reason": "no verified donor reaches a compatible prerequisite state"
  },
  "bootstrap": {
    "mode": "none",
    "basis": "no prior executed image proves a safe next action",
    "truncateAfterEventIndex": null,
    "events": []
  },
  "stateBootstrap": {
    "mode": "predecessor_checkpoint",
    "reason": "legal level-nine spawning would require impractically long play from the menu",
    "fixtureId": "level-9-next-spawn",
    "sourceFile": "src/main.ts",
    "exactSource": "new Game();",
    "constructorExpression": "new Game()",
    "lifecycleMethod": "startRun",
    "writes": [
      { "path": "run.level", "value": 9 },
      { "path": "run.levelKills", "value": 0 },
      { "path": "run.threshold", "value": 53 },
      { "path": "levelPopup.time", "value": 0 },
      { "path": "spawnTimer", "value": 0 }
    ],
    "checks": [
      { "path": "screen", "operator": "===", "value": "playing" },
      { "path": "run.level", "operator": "===", "value": 9 },
      { "path": "spawnTimer", "operator": "===", "value": 0 }
    ],
    "initialEvents": [
      { "t": 100, "type": "marker", "label": "predecessor checkpoint; normal spawn begins" },
      { "t": 4000, "type": "wait" }
    ],
    "seedSearch": { "maxAttempts": 48 },
    "forbiddenChanges": [
      "do not change level limits or spawn formulas",
      "do not call spawn or makeEnemy directly",
      "do not create or modify the target entity",
      "do not invoke the target probe or expected visual result"
    ]
  },
  "failureClass": "runtime_state_progress",
  "executionBudget": {
    "min": 2,
    "recommended": 4,
    "maximum": 6,
    "maxPerSeed": 6
  },
  "seedPolicy": {
    "mode": "keep",
    "maxAttempts": 1,
    "reason": "the trigger path does not depend on a random offer"
  },
  "milestones": [
    {
      "id": "stable_snake_case_id",
      "description": "state that must be reached",
      "sourceBasis": "source prerequisite represented by this state",
      "actionGoal": "what the Trace must do",
      "checkpoint": { "t": 1500 },
      "visiblePassCriteria": ["specific visible evidence"],
      "visibleFailCriteria": ["specific wrong-state evidence"]
    }
  ]
}
```

Do not return a full repaired Trace during PLAN. A bootstrap contains only a compact event patch
grounded in the attached prior-state images. A stateBootstrap contains only a declarative audited
predecessor checkpoint and its complete post-checkpoint event list.

For donor reuse, the only valid shapes are:

```json
{"mode":"current","donorVariantId":null,"stateNodeId":null,"cutoff":null,"reason":"..."}
{"mode":"donor_full","donorVariantId":"variant-id","stateNodeId":"probe:...","cutoff":null,"reason":"..."}
{"mode":"donor_prefix","donorVariantId":"variant-id","stateNodeId":"probe:...","cutoff":{"eventIndex":12},"reason":"..."}
```

## REVIEW_AND_REPAIR Stage

Inspect the attached checkpoint images in milestone order, followed by the final replay image.
Use the supplied final-probe result as non-visual evidence. Identify the first failed milestone
and explain the visible evidence.

If a repair is needed, prefer a compact `tracePatch`: retain events through its inclusive
`truncateAfterEventIndex`, remove stale later inputs, and append the complete next batch of
absolute-timestamp events. Use a full `repairedTrace` only when the change cannot be expressed as
one prefix plus replacement suffix. Make the smallest action, coordinate, or timing changes
required to reach the failed milestone. Preserve all invariants. Update milestone checkpoint
times only when repaired timing requires it.
Continue beyond the failed milestone whenever the same supplied images prove the next actions.
Stop only at the next state whose correct action genuinely requires a new runtime image.

When a required named choice is visibly present, the repair must act on it now: report its label,
side/region, and center coordinates in the diagnosis, append the matching click, and continue with
all subsequent actions supported by the same image. Returning a Trace that merely stops again on
that choice screen is invalid progress.

Before proposing a repair, reconstruct the current visible state from the attached images. In the
diagnosis, explicitly state the checkpoint used and every visible value that controls the next
action, such as the current objective, chosen inputs and their aggregate, health/resources, or
randomized choices. Use `unknown` for anything that is not legible. Never copy a runtime value or
randomized choice from a marker label, previous summary, plan assumption, or earlier round when
the current images do not prove it.

Return exactly one JSON object:

```json
{
  "version": 1,
  "stage": "review_and_repair",
  "traceName": "unchanged trace name",
  "milestoneResults": [
    {
      "id": "milestone id",
      "status": "pass",
      "evidence": "visible evidence from the supplied artifacts"
    }
  ],
  "firstFailedMilestoneId": null,
  "diagnosis": "concise causal diagnosis",
  "progress": {
    "completedMilestoneIds": ["milestone id"],
    "completedGameRounds": 2,
    "stateSummary": "specific visible state reached in this replay",
    "advancedSincePrevious": true
  },
  "seedDecision": {
    "action": "keep",
    "reason": "the current seed is still making measurable progress"
  },
  "outcome": "complete",
  "tracePatch": null,
  "repairedTrace": null,
  "nextMilestones": null
}
```

Allowed milestone statuses are `pass`, `fail`, `uncertain`, and `not_checked`. After the first
`fail` or `uncertain`, mark later milestones `not_checked`.

Allowed outcomes:

- `complete`: every milestone is `pass` and the final probe is `passed`.
- `repair`: return either a compact `tracePatch` (preferred) or a full `repairedTrace`, and
  optionally return a complete replacement `nextMilestones` array using the PLAN milestone
  schema. Exactly one of `tracePatch` or `repairedTrace` is sufficient. A patch has this shape:

```json
{
  "mode": "append",
  "basis": "visible evidence supporting this next action batch",
  "truncateAfterEventIndex": 67,
  "events": [
    { "t": 15800, "type": "pointer.click", "button": "left", "x": 810, "y": 700 },
    { "t": 16600, "type": "marker", "label": "next unknown state observation" },
    { "t": 17000, "type": "wait" }
  ]
}
```
- `blocked`: use only when source constraints prove the trigger unreachable within the Trace
  format/duration, or every executable deterministic alternative is exhausted and documented.
  A desired randomized option missing from one offer, an unreadable target, an unknown later state, or
  a need to continue to another offer is not blocked. When unused deterministic seed attempts
  remain, return `repair` with `seedDecision.action` set to `switch`; otherwise gather the next
  executable state on the final seed.

Allowed seed decisions are `keep` and `switch`. Use `switch` only with a `repair` outcome and only
when the PLAN seed policy permits it. A switch means the returned full replacement Trace is a
fresh, internally consistent path for the next deterministic seed episode; remove downstream
clicks that assumed the old random sequence. The harness chooses and then fixes the new seed.

## Repair Discipline

- Use the checkpoint image sequence to determine the actual game stage, not the intended marker
  label.
- After changing any action before a runtime-generated objective or randomized choice, invalidate
  every downstream assumption derived from the old prefix. Preserve only actions proven valid for
  the new prefix; stop unsafe speculative inputs and place a checkpoint at the newly observable
  state.
- For games whose action requires combining visible items or values, verify in the diagnosis that
  the inputs satisfy the game's visible structural constraints, calculate the aggregate exactly,
  compare it with the displayed objective, and confirm any tolerated error is safe with visible
  resources. Do not invent hidden or illegible values.
- Correct the first failed milestone, then include every additional action that is safe and fully
  supported by the same visible state. Complete multiple milestones and multiple game rounds in
  one replacement Trace whenever their inputs are visible or deterministically derivable. Do not
  spend a replay on a single exploratory click when the current image proves a complete adjacent
  path or visible control sequence.
- Use the supplied remaining-replay count. With two or fewer future executions, combine all
  currently evidenced safe progress, remove stale downstream inputs, and checkpoint the next
  genuinely unknown state.
- When a specifically required randomized state is absent from a readable decision point, switch seeds
  immediately while the PLAN permits another deterministic seed attempt. Return a fresh,
  internally consistent Trace that stops at that seed's first readable offer; do not preserve
  downstream inputs tied to the old outcome. Only after all allowed seed attempts have been used
  may the final seed choose a visible low-risk fallback and progress toward a later decision point.
  Prefer reversible or repeatable fallbacks when source evidence supports them. Do not claim that
  one fixed seed makes the required randomized outcome impossible.
- If an input misses a visible control, adjust coordinates to the visible control center.
- If an input occurs before a visible state is ready, add or extend deterministic waiting time.
- If random board values make a planned path resolve too early, choose a visible adjacent path
  whose displayed values avoid the premature trigger.
- If the replay reaches an incorrect terminal state, repair the earliest action sequence that
  caused that state.
- Keep the same viewport and coordinate system unless the failed milestone is specifically a
  layout target.
- Supported event types are exactly `wait`, `marker`, `pointer.move`, `pointer.down`,
  `pointer.up`, `pointer.click`, `wheel`, `key.down`, `key.up`, and `key.press`. Never emit
  `resize`, `viewport.resize`, DOM calls, scripts, or invented action types.
- For every named visible choice, state the visible label and side/region in the diagnosis and
  verify that the click coordinate lies in that same region.
- If the current visible state satisfies the trigger prerequisites but the source probe remains
  unreached across otherwise valid alternatives, classify the issue as probe-suspect rather than
  repeatedly redesigning the interaction path.
