# HTML Game Eval Harness

A source-grounded evaluation harness for browser-native HTML games:

```text
requirements + game source -> comprehensive target planning -> scenario/trace/probe conversation -> trace-suite.json
trace suite + local game -> Playwright replay/record -> one WebM per trace
each WebM + rubric -> VLM Judge API -> one result per trace
```

Target planning preserves the v4-compatible `{"name":"...","targets":["..."]}`
contract. It first extracts targets from optional original generation
requirements, then runs a high-recall source scanner and nine focused LLM
rounds, audits global coverage, and semantically consolidates the result.
Each group of five targets then uses one continuous three-turn model
conversation to separate trigger state from expected outcome, generate traces,
and plan source-grounded probes. An optional fourth turn can apply the probe
plans to a separate source copy with validated, build-checked replacements.

## Stored Game Sources

Game source snapshots live under `games/<game-id>/source/`. The collection now includes Catculus plus four canvas-based js13kGames entries spanning an arena shooter, a first-person shooter, a 3D exploration game, and an action platformer. See `games/README.md` for pinned source revisions, renderer details, licenses, and development entry points. Generated `dist/`, installed dependencies, repository metadata, release archives, and prior replay artifacts are not stored in this source area.

## Requirements

- Node.js 18 or newer.
- Playwright installed in this project with `npm install`.
- A trace model exposed through an OpenAI-compatible `/chat/completions` API.
- A video-capable VLM whose chat API accepts a `video_url` content item containing a base64 data URL.

The API key is read from environment variables and is never required in the checked-in config.

## Configure

```bash
cd /Users/bytedance/Documents/gui_agent_test/html_game_eval_harness
cp config.example.json config.json

export TRACE_AGENT_API_KEY="..."
export TRACE_AGENT_MODEL="..."
export TRACE_AGENT_BASE_URL="https://your-endpoint/v1"

export VLM_JUDGE_API_KEY="..."
export VLM_JUDGE_MODEL="..."
export VLM_JUDGE_BASE_URL="https://your-endpoint/v1"

npm install
```

Environment variables override values in `config.json`. You may use different providers for the two agents.

## Source Input

Pass the unbuilt game source directory through `--source-root`. The harness includes readable HTML, JavaScript, TypeScript, CSS, shaders, build configuration, and documentation in a deterministic source snapshot. It skips dependencies, generated distributions, lockfiles, binary files, and minified bundles.

If the original prompt or specification used to generate the game is
available, pass it with `--requirements`. The file is read as plain text or
Markdown. Requirement-derived targets and source-derived targets are combined
before trace generation; omitting the option runs source-derived discovery
only.

The default snapshot limits are 600 KiB total and 160 KiB per file. They can be adjusted with `traceAgent.maxSourceBytes` and `traceAgent.maxSourceFileBytes` in the API config. This stage analyzes source only; it does not open or play the game.

For gateways that time out during long generations, set `traceAgent.stream` to
`true`. This requests an SSE response so intermediate output can keep the
connection active. It cannot override a gateway timeout that occurs before the
first response chunk.

## Run Each Stage

Generate targets only, stopping before trace and trigger generation:

```bash
node cli.mjs targets \
  --config config.json \
  --source-root games/catculus/source \
  --root games/catculus/source \
  --requirements games/catculus/requirements.md \
  --out runs/v5/catculus/targets.json
```

This command performs the deterministic runtime check, source scan, nine
category calls, and final target consolidation. It writes the v4-compatible
target object to the requested output and does not generate replay traces,
trigger specifications, instrumentation, or videos.

Generate and validate a Trace Suite:

```bash
node cli.mjs trace \
  --config config.json \
  --source-root games/catculus/source \
  --root games/catculus/source \
  --targets runs/v5/catculus/targets.json \
  --out runs/v5/catculus/trace-suite.json
```

Passing `--targets` reads an existing v4-compatible target plan and skips
requirement extraction, the nine-category source scan, and target
consolidation. Targets are processed sequentially in batches of five. Each
batch makes three calls with one retained user/assistant history:

1. Decompose every target into activation, trigger state, and VLM-judged
   expected outcome.
2. Generate one independent trace that only enters the trigger state.
3. Generate one source-grounded version 4 probe plan that chooses a closed
   `probeTemplate` and one exact anchor without asserting the expected outcome.

The harness deterministically expands `probeTemplate` into `spanKind`,
`capture.mode`, and `assertion.type`. The default templates only record
function, branch, or statement reachability; value and transition templates
are reserved for trigger states that cannot be distinguished by reachability.
The suite stores `scenarios` and expanded version 4 `probePlans`, plus version
2 `triggerSpecs` derived for compatibility with existing instrumentation
commands. If a probe batch is invalid, the exact validator error is returned
to the same model conversation for up to two repair calls. Generation fails
after the third invalid response instead of silently dropping the batch.
If `--targets` is omitted, `trace` performs target planning first and
optionally accepts `--requirements`.

During the full pipeline, each scenario's `expectedOutcome` is passed to the
VLM with its replay video. The source probe proves only trigger-state entry and
is never presented as evidence that the expected outcome is correct.

To continue the same per-batch conversation with a fourth call that directly
instruments the seven closed templates, add an output root:

```bash
node cli.mjs trace \
  --config config.json \
  --source-root games/catculus/source \
  --root games/catculus/source \
  --targets runs/v5/catculus/targets.json \
  --out runs/v5/catculus/trace-suite-llm-instrumented.json \
  --llm-instrument-out-root runs/v5/catculus/llm-instrumented-source \
  --llm-instrument-report runs/v5/catculus/llm-instrumentation.json
```

The fourth call receives the accepted scenario, trace, and probe-plan history,
plus the latest instrumented source left by earlier batches. It returns minimal
exact replacements rather than whole files. The harness checks paths, unique
replacement anchors, stable marker pairs, all expected probe IDs, colliding
sites, non-nested expression wrappers, and a clean game build before applying
the patch to the persistent source copy. Validation or build failures are sent
back into the same conversation for at most two repair attempts.

Logical probes remain independent even when they use the same source location.
Completely identical plans share the same physical block or expression wrapper,
but the block records each unique probe ID so the existing verifier can still
report every target independently. The generated version 2 instrumentation
report is accepted by the existing `verify-triggers` command.

If the first three calls were already generated without fourth-stage
instrumentation, continue directly from their saved conversations:

```bash
node cli.mjs instrument-llm \
  --config config.json \
  --trace runs/v5/catculus/trace-suite-v4.json \
  --source-root games/catculus/source \
  --out-root runs/v5/catculus/llm-instrumented-source \
  --report runs/v5/catculus/llm-instrumentation.json
```

By default, the command looks beside `--trace` for
`probe-plan-batch-XX.input.json`, `.raw.txt`, and `.output.json` artifacts.
Use `--conversation-prefix` only when those files have a different prefix.
For each batch, the loader normalizes every saved probe-plan candidate,
including `repair-XX` attempts, and resumes from the highest attempt whose
plans exactly match the completed suite. It never calls the scenario, trace,
or probe-plan agents again. Use `--force` to replace an existing output root
when intentionally restarting fourth-stage instrumentation from batch one.

Instrument the generated trigger specifications into a separate source copy:

```bash
node cli.mjs instrument \
  --trace runs/v5/catculus/trace-suite.json \
  --source-root games/catculus/source \
  --out-root runs/v5/catculus/instrumented-source \
  --report runs/v5/catculus/instrumentation.json
```

Resolve deterministic instrumentation failures before replay verification:

```bash
node cli.mjs resolve-triggers \
  --config config.json \
  --targets runs/v5/catculus/targets.json \
  --trace runs/v5/catculus/trace-suite.json \
  --instrumentation-report runs/v5/catculus/instrumentation.json \
  --source-root games/catculus/source \
  --run-dir runs/v5/catculus/resolved-triggers \
  --max-rounds 2
```

This stage removes `skipped` entries from the target plan, Trace Suite, and
trigger-spec list at the same index. Each `ambiguous` entry is independently
sent back to the trace model with its locator diagnostic and source snapshot so
the model can choose a unique verbatim anchor. The complete retained suite is
then reinstrumented from the original source into a clean copy. Original target,
suite, instrumentation, and source files are not overwritten. The run directory
contains the resolved targets, suite, instrumentation report, source copy,
model-call artifacts, and an auditable resolution report.

Rank traces by automatically measured interaction difficulty and scheduled
replay length:

```bash
node cli.mjs rank-traces \
  --trace runs/v5/catculus/resolved-triggers/trace-suite.json \
  --out runs/v5/catculus/resolved-triggers/trace-ranking.json
```

This stage is deterministic and makes no model or browser calls. It assigns a
fixed cost to each interaction event, adds explicit contributions for trace
milestones and interaction-type diversity, and then sorts by difficulty score,
replay duration, and original trace number. The report preserves the original
suite order through `originalIndex` and `originalTraceNumber`; it does not
rewrite the Trace Suite or disturb trigger-spec and instrumentation alignment.

Replay one ranked trace while evaluating every instrumented trigger probe:

```bash
node cli.mjs verify-triggers \
  --trace runs/v5/catculus/resolved-triggers/trace-suite.json \
  --trace-numbers 125 \
  --instrumentation-report runs/v5/catculus/resolved-triggers/instrumentation.json \
  --root runs/v5/catculus/resolved-triggers/instrumented-source \
  --out runs/v5/catculus/resolved-triggers/verification-125.json \
  --output-dir runs/v5/catculus/resolved-triggers/verification-125-artifacts
```

The selected trace keeps its original one-based number and uses the existing
fixed-seed replay path. Its own probe still determines the trace-level
`passed`/`failed` result. In addition, each result includes `probeResults`,
`probeSummary`, `passedProbeIds`, and `failedProbeIds` for the complete
instrumented probe catalog, plus the raw records for every probe observed
during that replay.
This command does not repair traces or remove covered traces.

Run the complete difficulty-first adaptive selection loop:

```bash
node cli.mjs select-traces \
  --config config.json \
  --trace runs/v5/catculus/trace-suite-v4.json \
  --instrumentation-report runs/v5/catculus/llm-instrumentation.json \
  --source-root games/catculus/source \
  --root runs/v5/catculus/llm-instrumented-source \
  --run-dir runs/v5/catculus/trace-selection \
  --out runs/v5/catculus/selected-trace-suite.json \
  --max-rounds 3
```

The selector excludes non-instrumented entries, ranks the remaining traces
once, and processes them from hardest to easiest. Each selected replay executes
only one trace but evaluates the complete instrumented probe catalog. The
trace's own probe decides whether the trace is accepted. If it fails, the
existing trace-repair conversation and replay loop is invoked only for that
trace; a successful repair is then replayed once more against the complete
catalog before any coverage is credited.

All probes passed by the final accepted replay are assigned to that trace.
Lower-ranked traces whose own probes already have an owner are recorded as
`covered_without_replay` and never launch a browser. Coverage from an initial
failed replay or an unresolved repair is intentionally discarded because that
trace is not part of the final reproducible suite.

The run directory is checkpointed after every candidate:

```text
trace-ranking.json
selection-report.json
working-trace-suite.json
selected-trace-suite.json
selected-instrumentation.json
iterations/
```

If the process is interrupted after one or more candidates, rerun the same
command with `--resume`. The selector reloads `working-trace-suite.json`,
restores selected traces and coverage ownership from the report, and starts at
the first candidate that does not yet have a completed iteration. A fresh run
refuses to overwrite an existing selection report.

`selection-report.json` preserves the original trace number, probe, target,
scenario, coverage owner, every replay result path, and every repair report.
The selected Trace Suite keeps only accepted traces and expands each retained
trace's `coverage` array with every target assigned to it. Its aligned
`scenarios`, `probePlans`, and `triggerSpecs` retain the selected trace's own
entries; the complete cross-target scenario mapping remains in
`selection.coverageAssignments` and in the selection report. A final status of
`completed` means every instrumented probe has a selected trace owner.
`completed_with_uncovered` means the auditable outputs were written but one or
more probes still lack a passing trace. Skipped/non-instrumented entries are
reported separately and are not counted as uncovered.

## V6 Exact Final Trace Selection

After adaptive replay finishes, optimize all successful execution matrices into
the globally shortest final Trace Suite:

~~~bash
node cli.mjs optimize-traces \
  --trace runs/v5/catculus/trace-suite-v4.json \
  --selection-report runs/v5/catculus/trace-selection-v4-repair/selection-report.json \
  --instrumentation-report runs/v5/catculus/llm-instrumentation.json \
  --out runs/v6/catculus/final-trace-suite.json \
  --report runs/v6/catculus/final-selection-report.json \
  --instrumentation-out runs/v6/catculus/final-instrumentation.json
~~~

The command makes no API calls and performs no new browser replay. It reads
every completed initial and post-repair verification matrix. A trace whose own
probe failed remains eligible for targets that its real replay did pass. The
optimization universe is the union of those passed probes; instrumented probes
that no execution passed and non-instrumented targets are recorded but excluded
from the optimization constraints.

V6 solves an exact duration-weighted set cover. The primary objective is minimum
total deterministic replay duration, followed by minimum trace count and a
stable candidate-id tie break. Zero-coverage and dominated candidates are
removed before an exact branch-and-bound search. The final suite contains an
evaluationCatalog for every covered target and a deterministic assignment from
each target to one retained trace. The final instrumentation artifact keeps
entries aligned to the retained traces plus evaluationEntries for the complete
covered probe catalog.

Replaying the V6 suite with verify-triggers evaluates every item in the
evaluationCatalog on every retained trace. The verification report includes
aggregate passedProbeIds, failedProbeIds, and probeCoverageSummary, which can be
checked before the final VLM scoring pass.

Replay every suite item against a local build and record deterministic WebM outputs:

```bash
node cli.mjs replay \
  --trace runs/demo/trace-suite.json \
  --root /absolute/path/to/game/dist \
  --path /index.html \
  --video-dir runs/demo/replays \
  --trace-dir runs/demo/traces \
  --headed
```

When `--root` is a source directory rather than a directly runnable site,
replay automatically detects a missing entry point or an HTML entry that loads
TypeScript/JSX. If `package.json` provides a `build` script, it installs
missing dependencies with `npm ci` (or `npm install` without a lockfile),
runs `npm run build`, and serves the resulting `dist/`, `build/`, or
`out/` directory. Pass `--no-build` to disable this preparation.

Judge the video:

```bash
node cli.mjs judge \
  --config config.json \
  --video runs/demo/replay.webm \
  --rubric examples/rubric.default.json \
  --out runs/demo/judge.json
```

## Run The Full Pipeline

```bash
node cli.mjs run \
  --config config.json \
  --source-root games/radius-raid/source \
  --requirements games/radius-raid/requirements.md \
  --root games/radius-raid/source \
  --path /index.html \
  --run-dir runs/radius-raid-001 \
  --headed
```

The run directory contains:

```text
trace-suite.json      validated v2 suite contract
trace-suite.raw.txt   original Trace Agent message
target-planning.json  final targets plus planning counts and empty categories
source-inventory.json scanner evidence grouped into nine source categories
trace-suite.json.targets-*
                      auditable requirement, category, and final audit/consolidation calls
traces/               split, independently replayable v1 traces
replays/              one WebM and final PNG per trace
judges/               one validated Judge result and raw response per trace
judge-suite.json      per-trace results without implicit score aggregation
manifest.json         stage status and artifact paths
```

## Contracts And Prompts

- `prompts/trace-agent.system.md`: exact trace event vocabulary and timing rules.
- `prompts/trace-scenario-agent.system.md`: target decomposition into trigger state and VLM outcome.
- `prompts/trace-target-agent.system.md`: multi-round comprehensive target discovery and consolidation rules.
- `skills/trigger-spec/SKILL.md`: version 4 closed probe-template, exact-anchor, and outcome-exclusion contract.
- `prompts/vlm-judge.system.md`: evidence-only video scoring rules.
- `schemas/trace.schema.json`: individual replay trace v1 JSON Schema.
- `schemas/trace-suite.schema.json`: multi-trace suite v2 JSON Schema.
- `schemas/judge-result.schema.json`: VLM Judge output.
- `examples/rubric.default.json`: initial weighted visible-quality rubric.

The runtime additionally rejects unsorted events, out-of-range coordinates, unsupported actions, unreleased held keys, omitted judge dimensions, out-of-range scores, and inconsistent weighted totals.

## Verify Without API Keys

```bash
npm test
npm run smoke
```

`npm run smoke` starts a local mock API, launches a small canvas fixture, generates two traces, records two real Playwright videos, judges each video, and verifies the v2 artifact contract.

## Current Boundary

Direct video payload syntax is not identical across every VLM provider. This MVP uses the common OpenAI-compatible content shape:

```json
{
  "type": "video_url",
  "video_url": { "url": "data:video/webm;base64,..." }
}
```

If a selected judge API only accepts uploaded file IDs, remote object URLs, or sampled images, add a provider adapter in `src/vlm-judge.mjs`; the rest of the pipeline and judge contract can stay unchanged.
