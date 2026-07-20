# HTML Game Eval Harness

A minimal three-stage harness for browser-native HTML games:

```text
game source -> source snapshot -> Trace Agent API -> trace.json
trace.json + local game -> Playwright replay/record -> replay.webm
replay.webm + rubric -> VLM Judge API -> judge.json
```

This first version deliberately has no browser exploration loop, trace ranking, coverage search, or retry policy. The Trace Agent analyzes a bounded snapshot of the supplied game source and converts its findings into the replay schema; the Judge evaluates only the recorded video.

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
cd "/Users/bytedance/Documents/gui agent test/html_game_eval_harness"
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

The default snapshot limits are 600 KiB total and 160 KiB per file. They can be adjusted with `traceAgent.maxSourceBytes` and `traceAgent.maxSourceFileBytes` in the API config. This stage analyzes source only; it does not open or play the game.

## Run Each Stage

Generate and validate one trace:

```bash
node cli.mjs trace \
  --config config.json \
  --source-root games/radius-raid/source \
  --out runs/demo/trace.json
```

Replay against a local build and record deterministic WebM output:

```bash
node cli.mjs replay \
  --trace runs/demo/trace.json \
  --root /absolute/path/to/game/dist \
  --path /index.html \
  --video runs/demo/replay.webm \
  --headed
```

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
  --root games/radius-raid/source \
  --path /index.html \
  --run-dir runs/radius-raid-001 \
  --headed
```

The run directory contains:

```text
trace.json          validated replay contract
trace.raw.txt       original Trace Agent message
replay.webm         browser recording
final.png           final replay frame
judge.json          validated score and evidence
judge.raw.txt       original Judge message
manifest.json       stage status and artifact paths
```

## Contracts And Prompts

- `prompts/trace-agent.system.md`: exact trace event vocabulary and timing rules.
- `prompts/vlm-judge.system.md`: evidence-only video scoring rules.
- `schemas/trace.schema.json`: replay trace JSON Schema.
- `schemas/judge-result.schema.json`: VLM Judge output.
- `examples/rubric.default.json`: initial weighted visible-quality rubric.

The runtime additionally rejects unsorted events, out-of-range coordinates, unsupported actions, unreleased held keys, omitted judge dimensions, out-of-range scores, and inconsistent weighted totals.

## Verify Without API Keys

```bash
npm test
npm run smoke
```

`npm run smoke` starts a local mock API, launches a small canvas fixture, generates a trace, records a real Playwright video, sends that video to the mock judge endpoint, and verifies the final artifact contract.

## Current Boundary

Direct video payload syntax is not identical across every VLM provider. This MVP uses the common OpenAI-compatible content shape:

```json
{
  "type": "video_url",
  "video_url": { "url": "data:video/webm;base64,..." }
}
```

If a selected judge API only accepts uploaded file IDs, remote object URLs, or sampled images, add a provider adapter in `src/vlm-judge.mjs`; the rest of the pipeline and judge contract can stay unchanged.
