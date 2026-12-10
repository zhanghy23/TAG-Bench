#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import readline from 'node:readline';

export const TRACE_MODEL = 'gpt-5.6-sol';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const KEY_NAMES = ['TAG_BENCH_GENERATOR_KEY', 'TAG_BENCH_TRACE_KEY', 'TAG_BENCH_JUDGE_KEY'];
const sha = b => createHash('sha256').update(b).digest('hex');
const read = async f => JSON.parse(await fs.readFile(f, 'utf8'));
const exists = async f => Boolean(await fs.stat(f).catch(() => null));
const write = async (f, x) => {
  await fs.mkdir(path.dirname(f), {recursive: true});
  await fs.writeFile(f + '.new', JSON.stringify(x, null, 2) + '\n', {mode: 0o600});
  await fs.rename(f + '.new', f);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

export function evaluationModels(evaluation) {
  if (evaluation?.traceModel !== TRACE_MODEL) throw new Error('configuration: Trace model must remain ' + TRACE_MODEL);
  const valid = id => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,149}$/.test(id) && !id.startsWith('replace-with-');
  if (!valid(evaluation.judgeModel) || !valid(evaluation.imageReviewModel)) throw new Error('configuration: explicit user-selected video/visual and image-review model IDs required');
  return {traceModel: TRACE_MODEL, judgeModel: evaluation.judgeModel, imageReviewModel: evaluation.imageReviewModel};
}

export function evaluationRoutes(plan) {
  const e = plan.evaluation;
  const legacy = plan.schemaVersion === 1 ? e.baseUrl : undefined;
  const traceBaseUrl = e.traceBaseUrl || legacy, judgeBaseUrl = e.judgeBaseUrl || legacy;
  for (const url of [traceBaseUrl, judgeBaseUrl]) {
    if (!url) throw new Error('configuration: separate GPT-5.6-sol and user-selected Judge API routes required');
    const u = new URL(url);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error('configuration: unsafe evaluator Base URL');
  }
  return {traceBaseUrl, judgeBaseUrl};
}

export function evaluationEnvironment(cleanEnv, routes, command, keys, selectedModels) {
  const models = evaluationModels(selectedModels);
  const env = {...cleanEnv, NODE_OPTIONS: '--require ' + JSON.stringify(path.join(HERE, 'child_env_guard.cjs')),
    TRACE_AGENT_MODEL: models.traceModel, TRACE_AGENT_BASE_URL: routes.traceBaseUrl,
    VLM_JUDGE_MODEL: models.judgeModel, VLM_IMAGE_REVIEW_MODEL: models.imageReviewModel,
    VLM_JUDGE_BASE_URL: routes.judgeBaseUrl};
  // Even evaluator subprocesses receive only their own role's real credential.
  delete env[KEY_NAMES[0]]; delete env[KEY_NAMES[1]]; delete env[KEY_NAMES[2]];
  if (['trace', 'select-traces', 'replan-probes', 'instrument-llm', 'resolve-triggers', 'repair-traces'].includes(command)) env[KEY_NAMES[1]] = keys[KEY_NAMES[1]];
  if (['judge-final-suite', 'judge'].includes(command)) env[KEY_NAMES[2]] = keys[KEY_NAMES[2]];
  return env;
}

export function classifyFailure(message, stage) {
  if (/\b401\b|\b403\b|invalid.{0,15}(?:api.?key|router)|unauthoriz|forbidden/i.test(message)) return 'authentication';
  if (/\b404\b|no (?:available )?instance|model.{0,30}(?:not found|unavailable)|router.{0,30}(?:not found|invalid)/i.test(message)) return 'endpoint';
  if (/\b429\b|HTTP 5\d\d|rate.?limit|resource.?pool|QPM|capacity/i.test(message)) return 'capacity';
  if (/ENOSPC|disk.{0,10}full|no space left/i.test(message)) return 'disk';
  if (/ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|connection error|request failed|TimeoutError|aborted due to timeout/i.test(message)) return 'network';
  if (/configuration:|HTTP 400|missing.*API key|unsupported.{0,20}(?:parameter|argument)|ENOENT|EACCES|EPERM|permission denied|command not found|Executable doesn.t exist/i.test(message)) return 'configuration';
  if (stage === 'install') return 'dependency';
  if (stage === 'import') return 'input';
  if (stage === 'generate-game' && /contract|generated project|valid JSON|JSON object|finish_reason|no final stop/i.test(message)) return 'generation-contract';
  if (stage === 'build' && /Transform failed|error TS\d|SyntaxError|Unexpected token|Could not resolve|is not exported|failed to resolve import|no dist\/index.html/i.test(message)) return 'source-build';
  return 'evaluation';
}

export async function streamGenerate({profile, messages, checkpoint, onProgress, fetchImpl = fetch, delay = sleep}) {
  let content = '', reasoning = 0, chunks = 0, lastError;
  const attempts = [];
  for (let round = 1; round <= profile.maxRounds; round++) {
    if (profile.signal?.aborted) throw new Error('interrupted by user');
    let finish = null, done = false;
    const controller = new AbortController(), deadline = AbortSignal.timeout(profile.timeoutMs);
    const abortRequest = () => controller.abort();
    deadline.addEventListener('abort', abortRequest, {once: true});
    profile.signal?.addEventListener('abort', abortRequest, {once: true});
    const requestMessages = content ? [...messages, {role: 'assistant', content},
      {role: 'user', content: 'Continue the previous JSON from the exact next character. Output only the continuation. Do not repeat any prefix, open a new object, add Markdown, or rewrite earlier content.'}] : messages;
    await onProgress({round, chunks, contentChars: content.length, reasoningChars: reasoning, action: content ? 'history-continuation' : 'initial'});
    try {
      const body = {...profile.extraBody, model: profile.model, messages: requestMessages,
        stream: true, response_format: {type: 'json_object'}, max_tokens: profile.maxTokens};
      if (profile.temperature != null) body.temperature = profile.temperature;
      const r = await fetchImpl(profile.baseUrl.replace(/\/$/, '') + '/chat/completions', {
        method: 'POST', headers: {'content-type': 'application/json', authorization: 'Bearer ' + profile.apiKey},
        body: JSON.stringify(body), signal: controller.signal});
      const logId = r.headers.get('x-tt-logid') || r.headers.get('x-request-id') || null;
      if (!r.ok) {
        // Never echo a gateway body; it can contain credentials or request headers.
        const err = new Error(`generation HTTP ${r.status}`);
        err.status = r.status;
        throw err;
      }
      if (!r.body) throw new Error('connection error: no response stream');
      const decoder = new TextDecoder();
      let pending = '', jsonFragment = '';
      const event = async line => {
        if (!line.startsWith('data:')) return;
        const data = line.slice(5).trim();
        if (!data) return;
        if (data === '[DONE]') {done = true; return;}
        jsonFragment += data;
        let d;
        try {d = JSON.parse(jsonFragment);} catch {return;}
        jsonFragment = '';
        chunks++;
        const choice = d.choices?.[0];
        if (choice?.finish_reason != null) finish = choice.finish_reason;
        const delta = choice?.delta ?? choice?.message ?? {};
        if (typeof delta.content === 'string') content += delta.content;
        if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content.length;
        if (/kimi[-_.]?k?2[.-]6/i.test(profile.model) && reasoning) throw new Error('configuration: Kimi reasoning observed despite thinking disabled');
        if (chunks % 200 === 0) {
          if (checkpoint) await checkpoint(content);
          await onProgress({round, chunks, contentChars: content.length, reasoningChars: reasoning, logId});
        }
      };
      for await (const bytes of r.body) {
        pending += decoder.decode(bytes, {stream: true});
        for (;;) {
          const i = pending.indexOf('\n');
          if (i < 0) break;
          const line = pending.slice(0, i).replace(/\r$/, ''); pending = pending.slice(i + 1);
          await event(line);
        }
      }
      pending += decoder.decode();
      if (pending.trim()) await event(pending.trim());
      if (jsonFragment) throw new Error('connection error: truncated SSE JSON');
      if (!done && !finish) throw new Error('connection error: stream ended without completion signal');
      attempts.push({round, finishReason: finish, doneSeen: done, chunks, contentChars: content.length, reasoningChars: reasoning, logId});
      if (checkpoint) await checkpoint(content);
      if (finish === 'length') {lastError = new Error('finish_reason=length without a final stop'); continue;}
      if (finish && finish !== 'stop') throw new Error('unsupported finish_reason=' + finish);
      if (!content) throw new Error('generated project has no JSON content');
      return {text: content, payload: {attempts, reasoningChars: reasoning}};
    } catch (e) {
      if (profile.signal?.aborted) throw new Error('interrupted by user');
      if (['AbortError', 'TimeoutError'].includes(e.name)) e = new Error('connection error: generation timeout');
      if (checkpoint) await checkpoint(content);
      lastError = e;
      await onProgress({round, chunks, contentChars: content.length, reasoningChars: reasoning, action: 'interrupted', reason: e.message});
      const category = classifyFailure(e.message, 'generate-game');
      if ([400, 401, 403, 404].includes(e.status) || /reasoning observed/.test(e.message)) throw e;
      if (category === 'generation-contract') throw e;
      if (round < profile.maxRounds) await delay(1500 * round);
    } finally {
      deadline.removeEventListener('abort', abortRequest);
      profile.signal?.removeEventListener('abort', abortRequest);
    }
  }
  throw lastError || new Error('generation connection error after bounded attempts');
}

async function copySource(src, dst) {
  const walk = async (from, to) => {
    await fs.mkdir(to, {recursive: true});
    for (const e of await fs.readdir(from, {withFileTypes: true})) {
      if (['.git', 'node_modules', '.npm', '.cache', '.npmrc', '.yarnrc', '.yarnrc.yml'].includes(e.name) || e.name.startsWith('.env')) continue;
      if (e.isSymbolicLink()) throw new Error('import input contains symlink');
      if (e.isDirectory()) await walk(path.join(from, e.name), path.join(to, e.name));
      else if (e.isFile()) await fs.copyFile(path.join(from, e.name), path.join(to, e.name));
    }
  };
  await walk(src, dst);
}

async function validateImported(source, validateGeneratedProject) {
  const files = [];
  const walk = async (dir, prefix = '') => {
    for (const e of await fs.readdir(dir, {withFileTypes: true})) {
      if (['node_modules', '.git', 'dist', 'build', 'out'].includes(e.name)) continue;
      const rel = prefix + e.name;
      if (e.isDirectory()) await walk(path.join(dir, e.name), rel + '/');
      else if (e.isFile() && !['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml'].includes(e.name)) {
        files.push({path: rel, content: await fs.readFile(path.join(dir, e.name), 'utf8')});
      }
    }
  };
  await walk(source);
  validateGeneratedProject({version: 1, name: 'imported', files});
}

async function main(planFile) {
  const plan = await read(planFile), pinned = await read(path.join(HERE, '../assets/pinned.json'));
  const routes = evaluationRoutes(plan);
  const models = evaluationModels(plan.evaluation);
  if (plan.harnessCommit !== pinned.harnessCommit) throw new Error('configuration: Harness version mismatch');
  for (const [f, expected] of Object.entries(pinned.files)) {
    if (sha(await fs.readFile(path.join(plan.harnessRoot, f))) !== expected) throw new Error('configuration: modified Harness ' + f);
  }
  for (const g of plan.games) if (!/^[a-z0-9][a-z0-9-]*$/.test(g.id) || sha(await fs.readFile(g.targets)) !== g.sha256) throw new Error('input: changed targets/game');
  const root = path.resolve(plan.runDir);
  if (await exists(root)) throw new Error('run directory already exists; refusing overwrite');
  for (const key of KEY_NAMES.slice(1)) if (!process.env[key]) throw new Error('configuration: required hidden API key missing');
  if (plan.games.some(g => !g.sourceRoot) && !process.env[KEY_NAMES[0]]) throw new Error('configuration: generator key missing');
  await fs.mkdir(root, {recursive: true, mode: 0o700});
  await write(path.join(root, 'run-plan.json'), plan);
  const manifest = {schemaVersion: 1, runId: path.basename(root), harnessCommit: pinned.harnessCommit,
    model: plan.generator.model, evaluation: {...models, ...routes}, startedAt: new Date().toISOString(), status: 'running',
    games: plan.games.map(g => ({id: g.id, targetsSha256: g.sha256, status: 'not-started', generationRegenerated: !g.sourceRoot}))};
  const update = () => write(path.join(root, 'manifest.json'), manifest);
  await update();
  const publicConfig = {
    traceAgent: {baseUrl: routes.traceBaseUrl, apiKeyEnv: KEY_NAMES[1], model: models.traceModel,
      temperature: 0.1, maxTokens: 12000, maxRetries: 30, retryBaseDelayMs: 1500, timeoutMs: 180000, stream: true, jsonMode: true},
    judge: {baseUrl: routes.judgeBaseUrl, apiKeyEnv: KEY_NAMES[2], model: models.judgeModel,
      imageReviewModel: models.imageReviewModel, temperature: 0, maxTokens: 6000, maxRetries: 30,
      retryBaseDelayMs: 1500, timeoutMs: 180000, jsonMode: true},
    gameGenerator: {model: plan.generator.model, baseUrl: plan.generator.baseUrl, apiKeyEnv: KEY_NAMES[0]}};
  const configPath = path.join(root, 'public-config.json'); await write(configPath, publicConfig);
  const secrets = KEY_NAMES.map(k => process.env[k]).filter(Boolean);
  const redact = x => secrets.reduce((s, key) => s.split(key).join('[REDACTED]'), String(x));
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/KEY|TOKEN|SECRET|PASSWORD|AUTH|COOKIE/i.test(k)));
  const {generateGameProject, validateGeneratedProject} = await import(pathToFileURL(path.join(plan.harnessRoot, 'src/game-generator.mjs')));
  let active = null, interrupted = false;
  const generationAbort = new AbortController();
  const cancel = () => {interrupted = true; generationAbort.abort(); if (active) {try {process.kill(process.platform === 'win32' ? active.pid : -active.pid, 'SIGTERM');} catch {active.kill('SIGTERM');}}};
  process.on('SIGINT', cancel); process.on('SIGTERM', cancel);
  for (const [index, game] of plan.games.entries()) {
    if (interrupted) break;
    const item = manifest.games[index], dir = path.join(root, 'games', game.id), source = path.join(dir, 'game-source');
    await fs.mkdir(dir, {recursive: true});
    await fs.copyFile(game.targets, path.join(dir, 'targets.json'));
    const started = Date.now(), timing = {runId: manifest.runId, gameId: game.id, modelId: plan.generator.model,
      generationRegenerated: !game.sourceRoot, status: 'running', startedAt: new Date().toISOString(), stages: []};
    item.status = 'running'; await update();
    let current = 'input';
    const log = async text => {const s = redact(text); process.stdout.write(`[${game.id}] ${s}\n`); await fs.appendFile(path.join(dir, 'pipeline.log'), s + '\n');};
    const stage = async (name, fn) => {
      if (interrupted) throw new Error('interrupted by user');
      current = name; item.stage = name; await update(); await fs.writeFile(path.join(dir, 'stage.status'), name + '\n');
      const st = {stage: name, startedAt: new Date().toISOString()}, begin = Date.now(); timing.stages.push(st);
      await log('STAGE ' + name);
      try {await fn(); st.status = 'completed'; st.exitCode = 0;}
      catch (e) {st.status = 'failed'; st.exitCode = 1; throw e;}
      finally {st.finishedAt = new Date().toISOString(); st.durationMs = Date.now() - begin;
        await write(path.join(dir, 'run-timing.json'), timing);
        await fs.appendFile(path.join(dir, 'stage-timing.tsv'), `${name}\t${st.durationMs}\t${st.status}\n`);}
    };
    const command = (exe, args, cwd, env) => new Promise((accept, reject) => {
      const child = spawn(exe, args, {cwd, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe']}); active = child;
      const lines = [], readers = [], logging = [];
      for (const stream of [child.stdout, child.stderr]) {
        const reader = readline.createInterface({input: stream}); readers.push(reader);
        reader.on('line', line => {const text = redact(line); lines.push(text); if (lines.length > 80) lines.shift(); logging.push(log(text));});
      }
      child.on('error', e => {active = null; reject(e);});
      child.on('close', async (code, signal) => {active = null; await Promise.all(logging); for (const r of readers) r.close();
        if (code === 0) accept(); else reject(new Error(`${exe} exit=${code} signal=${signal || 'none'}: ${lines.join('\n').slice(-16000)}`));});
    });
    const cli = (args) => command(process.execPath, [path.join(plan.harnessRoot, 'cli.mjs'), ...args], plan.harnessRoot,
      evaluationEnvironment(cleanEnv, routes, args[0], process.env, models));
    const f = name => path.join(dir, name);
    try {
      if (game.sourceRoot) {
        await stage('import', async () => {
          if (sha(await fs.readFile(game.sourceTargets)) !== game.sha256) throw new Error('import input target mismatch');
          await copySource(game.sourceRoot, source); await validateImported(source, validateGeneratedProject);
        });
      } else {
        await stage('generate-game', async () => {
          const output = await generateGameProject({profile: plan.generator, targetPlan: await read(f('targets.json')), outputRoot: source,
            createCompletion: async (_profile, messages) => streamGenerate({profile: {...plan.generator, apiKey: process.env[KEY_NAMES[0]], signal: generationAbort.signal}, messages,
              checkpoint: text => fs.writeFile(f('generation.partial.txt'), text, {mode: 0o600}),
              onProgress: event => log('GENERATOR ' + JSON.stringify(event))})});
          await write(f('game-source.generation.json'), {version: 1, model: plan.generator.model, project: output.project,
            specification: output.specification, transport: output.rawResponse});
        });
      }
      await stage('install', () => command(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund'], source, cleanEnv));
      await stage('build', async () => {await command(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], source, cleanEnv);
        if (!await exists(path.join(source, 'dist/index.html'))) throw new Error('source build produced no dist/index.html');});
      await stage('trace', () => cli(['trace', '--config', configPath, '--source-root', source, '--root', source,
        '--targets', f('targets.json'), '--out', f('trace-suite.json'), '--llm-instrument-out-root', f('instrumented-source'), '--llm-instrument-report', f('instrumentation.json'), '--port', '0']));
      await stage('select-traces', () => cli(['select-traces', '--config', configPath, '--trace', f('trace-suite.json'), '--instrumentation-report', f('instrumentation.json'),
        '--source-root', source, '--root', f('instrumented-source'), '--run-dir', f('trace-selection'), '--out', f('selected-trace-suite.json'), '--repair-waves', '1', '--repair-rounds-per-wave', '5', '--port', '0']));
      await stage('optimize-traces', () => cli(['optimize-traces', '--trace', f('trace-suite.json'), '--selection-report', f('trace-selection/selection-report.json'),
        '--instrumentation-report', f('instrumentation.json'), '--out', f('final-trace-suite.json'), '--report', f('final-trace-selection.json'), '--instrumentation-out', f('final-instrumentation.json')]));
      await stage('replay', () => cli(['replay', '--trace', f('final-trace-suite.json'), '--root', f('instrumented-source'), '--path', '/index.html', '--port', '0', '--output-dir', f('final-replay'),
        '--video-dir', f('final-replay/videos'), '--trace-dir', f('final-replay/traces'), '--screenshot-dir', f('final-replay/screenshots'), '--show-pointer']));
      await stage('judge-video-and-image', () => cli(['judge-final-suite', '--config', configPath, '--trace', f('final-trace-suite.json'), '--selection-report', f('final-trace-selection.json'),
        '--video-dir', f('final-replay/videos'), '--run-dir', f('final-judge'), '--out', f('final-vlm-report.json')]));
      await stage('validate-report', () => command('python3', [path.join(HERE, 'tag_bench.py'), 'verify-report', '--game-dir', dir, '--manifest', path.join(root, 'manifest.json')], plan.harnessRoot, cleanEnv));
      const report = await read(f('final-vlm-report.json'));
      if (report.status !== 'completed' || report.model !== models.judgeModel) throw new Error('evaluation: invalid final report');
      item.status = timing.status = 'completed'; await fs.writeFile(f('.benchmark-complete'), new Date().toISOString() + '\n');
      await fs.writeFile(f('stage.status'), 'complete\n');
    } catch (e) {
      item.status = timing.status = 'failed'; item.failedStage = timing.failedStage = current;
      item.error = redact(e.message); item.failureCategory = interrupted ? 'interrupted' : classifyFailure(e.message, current);
      await log('MODEL_FAILED ' + JSON.stringify({stage: current, category: item.failureCategory, reason: item.error}));
      await fs.writeFile(f('.benchmark-failed'), JSON.stringify({stage: current, category: item.failureCategory}) + '\n');
      if (['authentication', 'endpoint', 'capacity', 'network', 'disk', 'configuration', 'dependency', 'input', 'interrupted'].includes(item.failureCategory)) manifest.status = 'blocked';
    } finally {
      timing.finishedAt = new Date().toISOString(); timing.totalDurationMs = Date.now() - started;
      await write(f('run-timing.json'), timing); await update();
    }
    if (manifest.status === 'blocked') break;
  }
  manifest.status = interrupted ? 'blocked' : manifest.status === 'blocked' ? 'blocked' : 'completed';
  manifest.finishedAt = new Date().toISOString(); await update();
  process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel);
  console.log('BATCH_FINAL ' + JSON.stringify({runDir: root, status: manifest.status, completed: manifest.games.filter(g => g.status === 'completed').length, failed: manifest.games.filter(g => g.status === 'failed').length}));
  return manifest.status === 'blocked' ? 90 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const i = process.argv.indexOf('--plan');
  if (i < 0 || !process.argv[i + 1]) {console.error('usage: node run_benchmark.mjs --plan plan.json'); process.exitCode = 2;}
  else main(process.argv[i + 1]).then(code => {process.exitCode = code;}).catch(e => {
    const message = KEY_NAMES.reduce((s, k) => process.env[k] ? s.split(process.env[k]).join('[REDACTED]') : s, e.message);
    console.error('TAG_BENCH_ERROR: ' + message); process.exitCode = 2;
  });
}
