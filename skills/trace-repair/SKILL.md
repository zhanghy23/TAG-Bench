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

- Never modify game source, the trigger specification, probe assertion, purpose, coverage,
  Trace name, or random seed.
- Plan the shortest reliable path, not merely the path with the fewest clicks.
- Prefer deterministic actions that tolerate animation and avoid unnecessary random outcomes.
- Use only actions supported by the existing Trace format.
- Keep each Trace within 60 seconds.
- Treat marker labels as annotations, never as evidence that the game reached a state.
- Require visible game evidence for every milestone. Do not use hidden fields as visual criteria.
- Once a milestone passes, preserve the action prefix that produced it unless later evidence
  proves that prefix prevents the final trigger.
- Repair the first failed milestone only. Do not redesign already working later-independent
  behavior.
- Do not declare completion unless every milestone passes and the final source probe passes.

## PLAN Stage

Read the source, failed Trace, trigger specification, instrumentation entry, and verification
result. Derive the source prerequisites leading to the trigger. Convert them into at least 2
ordered visual milestones. There is no fixed upper limit; use as many milestones as the trigger
path needs.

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

Do not return a repaired Trace during PLAN.

## REVIEW_AND_REPAIR Stage

Inspect the attached checkpoint images in milestone order, followed by the final replay image.
Use the supplied final-probe result as non-visual evidence. Identify the first failed milestone
and explain the visible evidence.

If a repair is needed, return the full replacement Trace. It must include every earlier action
that should remain as well as all new or corrected actions for the next replay. Make the smallest
action, coordinate, or timing changes required to reach the failed milestone. Preserve all
invariants. Update milestone checkpoint times only when the repaired event timing requires it.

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
  "outcome": "complete",
  "repairedTrace": null,
  "nextMilestones": null
}
```

Allowed milestone statuses are `pass`, `fail`, `uncertain`, and `not_checked`. After the first
`fail` or `uncertain`, mark later milestones `not_checked`.

Allowed outcomes:

- `complete`: every milestone is `pass` and the final probe is `passed`.
- `repair`: return a full `repairedTrace`; optionally return a complete replacement
  `nextMilestones` array using the PLAN milestone schema.
- `blocked`: visual evidence is insufficient or the source and runtime evidence conflict; do not
  fabricate a repair.

## Repair Discipline

- Use the checkpoint image sequence to determine the actual game stage, not the intended marker
  label.
- If an input misses a visible control, adjust coordinates to the visible control center.
- If an input occurs before a visible state is ready, add or extend deterministic waiting time.
- If random board values make a planned path resolve too early, choose a visible adjacent path
  whose displayed values avoid the premature trigger.
- If the replay reaches an incorrect terminal state, repair the earliest action sequence that
  caused that state.
- Keep the same viewport and coordinate system unless the failed milestone is specifically a
  layout target.
- Preserve `target.randomSeed` exactly.
