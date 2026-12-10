import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {classifyFailure, streamGenerate, evaluationRoutes, evaluationEnvironment, evaluationModels} from './run_benchmark.mjs';

const profile = {model: 'test-model', baseUrl: 'http://localhost/v1', apiKey: 'test-only',
  maxRounds: 3, timeoutMs: 1000, maxTokens: 1000, temperature: 1, extraBody: {}};
const messages = [{role: 'system', content: 'strict JSON'}, {role: 'user', content: 'requirements'}];
const chunk = (text, finish = null) => `data: ${JSON.stringify({choices: [{delta: {content: text}, finish_reason: finish}]})}\n\n`;
const response = text => new Response(text, {headers: {'content-type': 'text/event-stream'}});
const base = {profile, messages, onProgress() {}, delay: async () => {}};
const selected = {traceModel: 'gpt-5.6-sol', judgeModel: 'video-judge-fixture', imageReviewModel: 'image-judge-fixture'};

test('separate evaluation routes and stage-specific keys never cross providers', () => {
  const routes = evaluationRoutes({schemaVersion: 2, evaluation: {
    traceBaseUrl: 'https://gpt.fixture.invalid/v1', judgeBaseUrl: 'https://vision.fixture.invalid/v1'}});
  const keys = {TAG_BENCH_GENERATOR_KEY: 'generation-fixture', TAG_BENCH_TRACE_KEY: 'trace-fixture', TAG_BENCH_JUDGE_KEY: 'judge-fixture'};
  for (const stage of ['trace', 'select-traces', 'instrument-llm', 'replan-probes', 'repair-traces']) {
    const e = evaluationEnvironment({}, routes, stage, keys, selected);
    assert.equal(e.TRACE_AGENT_BASE_URL, routes.traceBaseUrl);
    assert.equal(e.TAG_BENCH_TRACE_KEY, keys.TAG_BENCH_TRACE_KEY);
    assert.equal(e.TAG_BENCH_JUDGE_KEY, undefined);
    assert.equal(e.TAG_BENCH_GENERATOR_KEY, undefined);
  }
  const judge = evaluationEnvironment({}, routes, 'judge-final-suite', keys, selected);
  assert.equal(judge.VLM_JUDGE_BASE_URL, routes.judgeBaseUrl);
  assert.equal(judge.VLM_JUDGE_MODEL, selected.judgeModel);
  assert.equal(judge.VLM_IMAGE_REVIEW_MODEL, selected.imageReviewModel);
  assert.equal(judge.TAG_BENCH_JUDGE_KEY, keys.TAG_BENCH_JUDGE_KEY);
  assert.equal(judge.TAG_BENCH_TRACE_KEY, undefined);
  for (const stage of ['replay', 'optimize-traces']) {
    const e = evaluationEnvironment({}, routes, stage, keys, selected);
    assert.equal(e.TAG_BENCH_TRACE_KEY, undefined); assert.equal(e.TAG_BENCH_JUDGE_KEY, undefined);
  }
});

test('judge IDs must be explicitly recorded, with no Seed fallback', () => {
  assert.deepEqual(evaluationModels(selected), selected);
  assert.throws(() => evaluationModels({traceModel: selected.traceModel}));
  assert.throws(() => evaluationModels({...selected, judgeModel: ''}));
  assert.throws(() => evaluationModels({...selected, imageReviewModel: 'replace-with-model'}));
  assert.throws(() => evaluationModels({...selected, traceModel: 'different-trace'}));
});

test('only v1 plans may reuse a legacy Base URL; v2 requires explicit routes', () => {
  assert.equal(evaluationRoutes({schemaVersion: 1, evaluation: {baseUrl: 'https://fixture.invalid/v1'}}).traceBaseUrl, 'https://fixture.invalid/v1');
  assert.throws(() => evaluationRoutes({schemaVersion: 2, evaluation: {baseUrl: 'https://fixture.invalid/v1'}}));
});

test('length continuation includes all assistant history without duplicating prefix', async () => {
  const calls = [];
  const result = await streamGenerate({...base, fetchImpl: async (_url, options) => {
    calls.push(JSON.parse(options.body));
    return calls.length === 1 ? response(chunk('{"a":', 'length')) : response(chunk('1}', 'stop') + 'data: [DONE]\n\n');
  }});
  assert.equal(result.text, '{"a":1}');
  assert.equal(calls[1].messages.at(-2).role, 'assistant');
  assert.equal(calls[1].messages.at(-2).content, '{"a":');
  assert.equal(calls[0].model, profile.model);
});

test('transport interruption with partial content resumes from checkpoint', async () => {
  let count = 0;
  const checkpoints = [];
  const result = await streamGenerate({...base, checkpoint: async x => checkpoints.push(x), fetchImpl: async () => {
    return ++count === 1 ? response(chunk('{"value":')) : response(chunk('true}', 'stop'));
  }});
  assert.equal(result.text, '{"value":true}');
  assert.equal(checkpoints[0], '{"value":');
});

test('zero-body errors retry the initial request, no invented assistant history', async () => {
  const calls = [];
  await streamGenerate({...base, fetchImpl: async (_url, options) => {
    calls.push(JSON.parse(options.body));
    if (calls.length === 1) throw new Error('connection error');
    return response(chunk('{}', 'stop'));
  }});
  assert.deepEqual(calls[1].messages, messages);
});

test('401 stops after one attempt without logging response credentials', async () => {
  let count = 0;
  await assert.rejects(streamGenerate({...base, fetchImpl: async () => {count++; return new Response('secret body', {status: 401});}}), /HTTP 401/);
  assert.equal(count, 1);
});

test('complete stop is returned as-is; no validation-error feedback regeneration', async () => {
  let count = 0;
  const r = await streamGenerate({...base, fetchImpl: async () => {count++; return response(chunk('invalid JSON', 'stop'));}});
  assert.equal(count, 1); assert.equal(r.text, 'invalid JSON');
});

test('transport retries are capped at three', async () => {
  let count = 0;
  await assert.rejects(streamGenerate({...base, fetchImpl: async () => {count++; throw new Error('connection error');}}));
  assert.equal(count, 3);
});

test('Kimi refuses reasoning despite disabled setting', async () => {
  let count = 0;
  await assert.rejects(streamGenerate({...base, profile: {...profile, model: 'kimi-k2.6', extraBody: {thinking: {type: 'disabled'}}}, fetchImpl: async () => {
    count++; return response('data: ' + JSON.stringify({choices: [{delta: {reasoning_content: 'not source'}}]}) + '\n\n');
  }}), /reasoning observed/);
  assert.equal(count, 1);
});

test('error classes do not confuse infrastructure with source failure', () => {
  assert.equal(classifyFailure('HTTP 401', 'trace'), 'authentication');
  assert.equal(classifyFailure('HTTP 429', 'generate-game'), 'capacity');
  assert.equal(classifyFailure('fetch failed', 'install'), 'network');
  assert.equal(classifyFailure('Transform failed: Unexpected token', 'build'), 'source-build');
  assert.equal(classifyFailure('generated project has no valid JSON object', 'generate-game'), 'generation-contract');
  assert.equal(classifyFailure('waitForSelector: canvas hidden timeout', 'replay'), 'evaluation');
});

test('evaluator retains its key but generated build children cannot inherit it', () => {
  const guard = fileURLToPath(new URL('./child_env_guard.cjs', import.meta.url));
  const script = `const {execFileSync}=require('node:child_process');
    if(!process.env.TAG_BENCH_TRACE_KEY)process.exit(8);
    const child=execFileSync(process.execPath,['-e','process.stdout.write(String(Boolean(process.env.TAG_BENCH_TRACE_KEY)))'],{env:process.env,encoding:'utf8'});
    process.stdout.write(child);`;
  const result = execFileSync(process.execPath, ['--require', guard, '-e', script], {
    env: {...process.env, TAG_BENCH_TRACE_KEY: 'test-only-not-a-real-key'}, encoding: 'utf8'});
  assert.equal(result, 'false');
});

test('user cancellation aborts a pending request without retries', async () => {
  const controller = new AbortController(); let count = 0;
  const task = streamGenerate({...base, profile: {...profile, signal: controller.signal},
    fetchImpl: async (_url, options) => {count++; return new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {name: 'AbortError'})), {once: true});
    });}});
  await new Promise(r => setTimeout(r, 5)); controller.abort();
  await assert.rejects(task, /interrupted by user/); assert.equal(count, 1);
});
