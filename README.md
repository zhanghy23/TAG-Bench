# TAG-Bench

## 可移植 v8.3 模型评测

- **固定需求**：[40 款游戏目录](benchmarks/v8.3/catalog.json)和[完整需求 JSON](benchmarks/v8.3/targets/)，共 2108 条，逐字节复用此前正式评测的需求；[SHA-256 清单](benchmarks/v8.3/SHA256SUMS.txt)用于验证，不需要重新生成需求。
- **直接调用的 Skill**：[tag-bench-eval](skills/tag-bench-eval/SKILL.md)。将整个 `skills/tag-bench-eval/` 文件夹放入你的 `~/.codex/skills/`，在 Codex 调用 `$tag-bench-eval`，提供新生成模型的 ID 和 API Base URL。没有 Codex 时也可按 skill 文档执行 Python 命令。
- **单文件分发**：[下载完整 skill ZIP](packages/tag-bench-eval-v8.3.zip)，解压后的 `tag-bench-eval` 文件夹可直接安装；其中已包含全部 40 份需求及固定运行时。
- **评测模型**：Trace/Probe/repair/Wave2 固定用 `gpt-5.6-sol`；视频功能主判与 Rubric v2 画面评分由用户通过 `--judge-model` 明确指定，**不再默认 Seed**。图片复核可用同一模型，或通过 `--image-review-model` 另选；实际模型写入评分、CSV 和 HTML，不同 Judge 的分数不混作同口径成绩。
- **独立 API 配置**：`--trace-base-url` + GPT-5.6-sol Key 用于 Trace、Probe Plan、插桩、修复与 Wave2；`--judge-base-url` + 用户选择的 Judge Key 用于视频主判、图片复核和画面评分。两个地址可不同，Key 分别隐藏输入且必填，不默认共用；当前视频/图片 Judge 共享 Judge 连接。生成模型使用第三套 URL/Key，Replay 和选片优化不调用模型。未指定 Judge 时只在真实终端询问模型 ID，无交互终端则停止，不静默选择模型。
- **无需发布权限**：密钥通过用户终端隐藏输入，运行结束交付评分、逐项报告、原始视频/sidecar 和原始生成源码的 ZIP，不会推送结果到 GitHub 或 Demo。
- **已修复版本**：skill 内置 Harness 核心快照固定为 `e2bac5b202dcce488a3888b01b7b7231d69e2e79`（165 项原有测试通过），包含 Probe Plan、插桩重试耗尽和零覆盖兜底；新增分发/导出工具不修改原 Harness 逻辑。

当前 40 款用 Fight Back 替代 Solar Defence，排除 Cannonbolf/Market Street Tycoon。skill 包含可离线解包的需求与运行时快照；安装 npm、Playwright/Chromium、ffmpeg 后使用用户自己的 API 权限即可测试。仓库已公开，需求、skill 和安装包均可匿名下载，不需要原作者 GitHub 上传权限；运行评测仍需使用者自己有权使用的模型 API Key。

```bash
git clone --branch v8.3 --single-branch https://github.com/zhanghy23/TAG-Bench.git
```

以下为历史 Harness 命令说明，部分旧批次描述与默认模型仅供背景参考；**当前正式可移植流程以 skill 文档和其固定配置为准**。

A source-grounded evaluation harness for browser-native HTML games:

```text
mature game source -> overall game description + comprehensive detailed targets
detailed targets + generated game source -> scenario/trace/probe conversation -> trace-suite.json
trace suite + instrumented local game -> Playwright replay/record + same-run Probe sidecars
confirmed Probe time -> offline high-density decoded frames -> GPT-5.6-sol visual verdict
```

![Source-derived browser game benchmark pipeline](docs/figures/source-derived-browser-game-benchmark.png)

Target planning writes a Target Plan v2 object:

```json
{
  "version": 2,
  "name": "...",
  "description": "...",
  "targets": [
    {
      "targetId": "target-001",
      "condition": "one independently replayable trigger opportunity",
      "expectedOutcome": "the direct result judged later"
    }
  ]
}
```

Starting only from a mature game's source, it runs a high-recall source
scanner and nine focused LLM rounds, then semantically consolidates every
supported behavior. A genre-independent minimum-sufficient refinement pass
must explicitly retain or propose deletion for every raw target. It removes
peripheral workflows and redundant variants, can simplify optional detail out
of an otherwise core expected outcome, merges only exact-same-condition
outcomes, and forces every raw target to be classified as atomic or split into
distinct replay conditions. The final consolidation call also writes one
cohesive overall game description.
Together, `description` and `targets` form the trusted requirements document
for a downstream game-generation model; this stage does not validate the
mature reference game against those requirements.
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
- A video-capable primary VLM route using the v8.1 MP4 prompt contract.
- GPT-5.6-sol (or an explicitly compatible route) whose chat API accepts ordered
  `image_url` content items for second-pass review of primary-video failures.

The API key is read from environment variables and is never required in the checked-in config.

## Configure

```bash
cd /Users/bytedance/Documents/gui_agent_test/html_game_eval_harness
cp config.example.json config.json

export TRACE_AGENT_API_KEY="..."
export TRACE_AGENT_MODEL="..."
export TRACE_AGENT_BASE_URL="https://your-endpoint/v1"

export GAME_GENERATOR_API_KEY="..."
export GAME_GENERATOR_MODEL="..."
export GAME_GENERATOR_BASE_URL="https://your-endpoint/v1"

export VLM_JUDGE_API_KEY="..."
export VLM_JUDGE_MODEL="YOUR_VIDEO_JUDGE_MODEL"
export VLM_IMAGE_REVIEW_MODEL="YOUR_IMAGE_REVIEW_MODEL"
export VLM_JUDGE_BASE_URL="https://your-endpoint/v1"

npm install
```

Environment variables override values in `config.json`. You may use different providers for the two agents.

## Source Input

Pass the unbuilt game source directory through `--source-root`. The harness includes readable HTML, JavaScript, TypeScript, CSS, shaders, build configuration, and documentation in a deterministic source snapshot. It skips dependencies, generated distributions, lockfiles, binary files, and minified bundles.

Target generation uses the mature game source as its only product input. It
does not require an original prompt or a hand-written requirements document.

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
  --out runs/v5/catculus/targets.json
```

This command reads the mature source without building or running the game. It
performs the source scan, nine category calls, one final consolidation call,
and the two-round pruning/atomicity audit. It writes `version`, `name`, the
overall game `description`, and all structured detailed `targets` to the requested output.
It does not generate replay traces, trigger specifications, instrumentation,
or videos.

Generate a new TypeScript game from the trusted description and detailed
requirements:

```bash
node cli.mjs generate-game \
  --config config.json \
  --targets runs/v6/catculus/targets.json \
  --out-root games/generated-catculus/source
```

The game-generation provider is configured independently through the
`gameGenerator` profile or the `GAME_GENERATOR_API_KEY`,
`GAME_GENERATOR_MODEL`, and `GAME_GENERATOR_BASE_URL` environment variables.
The model receives the overall `description` and every detailed target in one
request. It must return a self-contained TypeScript project whose `npm run
build` command produces `dist/index.html`. Existing output directories are not
overwritten unless `--force` is supplied.

Generate and validate a Trace Suite:

```bash
node cli.mjs trace \
  --config config.json \
  --source-root games/catculus/source \
  --root games/catculus/source \
  --targets runs/v5/catculus/targets.json \
  --out runs/v5/catculus/trace-suite.json
```

Passing `--targets` reads a Target Plan v2 and skips
requirement extraction, the nine-category source scan, and target
consolidation/refinement. Legacy string-only target plans remain readable for
existing runs, but newly generated plans always use `condition` and
`expectedOutcome`. Targets are processed sequentially in batches of five. Each
batch makes three calls with one retained user/assistant history:

1. Decompose every target into activation, trigger state, and VLM-judged
   expected outcome.
2. Generate one independent trace that only enters the trigger state.
3. Classify each requirement as a source probe, visual fallback, or unmet
   implementation. A source probe chooses a closed `probeTemplate` and one
   exact anchor without asserting the expected outcome.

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
  --show-pointer \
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

After `optimize-traces` and a suite replay, evaluate every target whose probe was
reached by each final selected video with a multimodal judge. A target may be
judged in multiple videos, and it passes when at least one video demonstrates
its expected outcome:

```bash
node cli.mjs replay \
  --trace runs/v6/catculus/final-trace-suite.json \
  --root runs/v5/catculus/llm-instrumented-source \
  --path /index.html \
  --port 0 \
  --output-dir runs/v6/catculus/final-replay \
  --video-dir runs/v6/catculus/final-replay/videos \
  --trace-dir runs/v6/catculus/final-replay/traces \
  --screenshot-dir runs/v6/catculus/final-replay/screenshots \
  --record-audio \
  --show-pointer

VLM_JUDGE_MODEL=YOUR_VIDEO_JUDGE_MODEL node cli.mjs judge-final-suite \
  --trace runs/v6/catculus/final-trace-suite.json \
  --selection-report runs/v6/catculus/final-selection-report.json \
  --video-dir runs/v6/catculus/final-replay/videos \
  --run-dir runs/v6/catculus/final-vlm-judge \
  --out runs/v6/catculus/final-vlm-report.json \
  --resume
```

`--record-audio` injects a page-level recorder before the game loads, captures
both HTML media music and Web Audio sound effects, and muxes an Opus track into
the Playwright WebM. The replay fails loudly if the requested final file has no
audio stream. Temporary visual-only and audio-only files are removed after a
successful mux.

`judge-final-suite` first converts WebM replays to H.264/AAC MP4 and submits the
full video with the v8.1 prompt. It preserves an optional audio stream and records
audio codec metadata in each judge input. Only targets that fail across every
primary-video judgment receive a second pass: GPT-5.6-sol reviews target-specific
images selected from the same replay by exact decoded-frame PTS around the Probe
time. A target passes when either the primary video judgment or its image review
passes; both raw judgments and the decision source remain in the report. A passed
source probe authoritatively establishes trigger-state entry but does not make the
expected outcome pass; either judge evaluates only the subsequent visible result.
Target-level aggregation also uses logical OR across videos. The final
score is `passed / all requirements * 100`. A separate dynamic addition uses
the deduplicated union of `composite_required` targets and Wave 2
`replay_trace_issue` targets that did not already pass. Both values are reported
to two decimals as `base (+dynamic)`; no visual-quality score is computed.
Primary artifacts are kept under `--run-dir/video-primary`, image-review artifacts
under `--run-dir/image-review`, and merged results under `--run-dir/results`.
`--resume` reuses already validated artifacts from both stages.
To avoid router timeouts from large structured responses, one video is evaluated
in sequential batches of at most 12 targets. Each batch is persisted under
`--run-dir/batches`, so `--resume` also continues inside a partially judged video.

Use `--show-pointer` for behavior-validation videos whose result depends on a
click, hold, or drag path. The replay adds a page-level, high-contrast cursor;
while a button is held it turns red and leaves a short red trail. The overlay
uses `pointer-events: none`, so it cannot change hit testing or game input. It is
opt-in so clean presentation-only recordings remain unchanged.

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

Direct video payload syntax is not identical across every VLM provider. The primary pass uses the common OpenAI-compatible content shape:

```json
{
  "type": "video_url",
  "video_url": { "url": "data:video/mp4;base64,..." }
}
```

The fallback review uses ordered `image_url` items. If a selected primary judge only accepts uploaded file IDs or remote object URLs, add a provider adapter while preserving the two-stage decision contract.
