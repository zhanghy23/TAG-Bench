# HTML Game Eval Harness

A source-grounded evaluation harness for browser-native HTML games:

```text
requirements + game source -> comprehensive target planning -> Trace Agent API -> trace-suite.json
trace suite + local game -> Playwright replay/record -> one WebM per trace
each WebM + rubric -> VLM Judge API -> one result per trace
```

Target planning preserves the v4-compatible `{"name":"...","targets":["..."]}`
contract. It first extracts targets from optional original generation
requirements, then runs a high-recall source scanner and nine focused LLM
rounds, audits global coverage, and semantically consolidates the result. The
existing trace generation, trigger specification, instrumentation,
verification, and repair contracts remain unchanged.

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
  --source-root games/radius-raid/source \
  --requirements games/radius-raid/requirements.md \
  --out runs/demo/trace-suite.json
```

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
- `prompts/trace-target-agent.system.md`: multi-round comprehensive target discovery and consolidation rules.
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
