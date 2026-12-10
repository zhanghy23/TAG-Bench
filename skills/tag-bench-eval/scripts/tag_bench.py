#!/usr/bin/env python3
"""Portable setup, hidden credential entry, validation and evidence ZIP export."""
import argparse
import csv
import datetime as dt
import getpass
import hashlib
import html
import io
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
from urllib.parse import urlsplit
import zipfile

SKILL = Path(__file__).resolve().parents[1]
ASSETS = SKILL / 'assets'
TRACE_MODEL = 'gpt-5.6-sol'
KEY_NAMES = ['TAG_BENCH_GENERATOR_KEY', 'TAG_BENCH_TRACE_KEY', 'TAG_BENCH_JUDGE_KEY']
INFRA = {'authentication', 'endpoint', 'capacity', 'network', 'disk', 'configuration', 'dependency', 'input'}


def read(path):
    return json.loads(Path(path).read_text(encoding='utf-8'))


def write(path, obj):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def digest(data):
    return hashlib.sha256(data).hexdigest()


def file_digest(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def now():
    return dt.datetime.now(dt.timezone.utc).strftime('%Y%m%dT%H%M%SZ')


def safe_id(value):
    if not isinstance(value, str) or not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,110}', value):
        raise ValueError('unsafe game/run identifier')
    return value


def endpoint(url):
    p = urlsplit(url)
    if p.scheme not in ('http', 'https') or not p.hostname or p.username or p.password or p.query or p.fragment:
        raise ValueError('Base URL must be http(s), without credentials, query or fragment')
    return url.rstrip('/')


def model_id(value, label):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/@-]{0,149}', value) or value.startswith('replace-with-'):
        raise ValueError(label + ' requires an explicit model ID')
    return value


def evaluation_models(evaluation):
    if evaluation.get('traceModel') != TRACE_MODEL:
        raise ValueError('Trace model must remain ' + TRACE_MODEL)
    return {'traceModel': TRACE_MODEL,
            'judgeModel': model_id(evaluation.get('judgeModel'), 'video/visual judge'),
            'imageReviewModel': model_id(evaluation.get('imageReviewModel'), 'image review')}


def evaluation_urls(evaluation, schema_version=2):
    """Legacy v1 can share a URL, never a credential; v2 requires both routes."""
    legacy = evaluation.get('baseUrl') if schema_version == 1 else None
    trace = evaluation.get('traceBaseUrl') or legacy
    judge = evaluation.get('judgeBaseUrl') or legacy
    if not trace or not judge:
        raise ValueError('set separate traceBaseUrl (GPT-5.6-sol) and judgeBaseUrl (user-selected judges)')
    return endpoint(trace), endpoint(judge)


def assert_no_secrets(data):
    s = data.decode('utf-8', errors='ignore') if isinstance(data, bytes) else str(data)
    patterns = [r'-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----',
                r'\b(?:sk|rk)-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}', r'\bgh[pousr]_[A-Za-z0-9]{30,}',
                r'(?i)bearer\s+[A-Za-z0-9._-]{20,}',
                r'(?i)["\']?(?:api[_-]?key|access[_-]?token|password|secret)["\']?\s*[:=]\s*["\'][A-Za-z0-9_+/=-]{16,}["\']']
    if any(re.search(p, s) for p in patterns):
        raise ValueError('suspected credential: export/configuration blocked (value not displayed)')


def contained(root, rel):
    root = Path(root).resolve()
    path = root / rel
    if path.is_symlink() or not path.resolve().is_relative_to(root):
        raise ValueError('symlink or path escape rejected: ' + str(rel))
    return path


def pin():
    return read(ASSETS / 'pinned.json')


def verify_harness(root):
    for name, expected in pin()['files'].items():
        p = contained(root, name)
        if not p.is_file() or digest(p.read_bytes()) != expected:
            raise ValueError('pinned Harness mismatch: ' + name)


def prepare(work):
    work = Path(work).resolve()
    for name, dest in [('harness-v8.3.zip', 'harness'), ('benchmark-v8.3.zip', 'benchmark')]:
        data = (ASSETS / name).read_bytes()
        if digest(data) != pin()['archives'][name]:
            raise ValueError('bundled archive hash mismatch')
        root = work / dest
        if root.exists():
            raise ValueError('destination exists; will not overwrite: ' + str(root))
        root.mkdir(parents=True)
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            for item in z.infolist():
                target = contained(root, item.filename)
                if item.is_dir():
                    target.mkdir(parents=True, exist_ok=True)
                else:
                    target.parent.mkdir(parents=True, exist_ok=True)
                    target.write_bytes(z.read(item))
    verify_harness(work / 'harness')
    print('Prepared pinned Harness and 40 frozen targets at', work)


def init_plan(a):
    work = a.workspace.resolve()
    shared = getattr(a, 'evaluation_base_url', None)
    trace = getattr(a, 'trace_base_url', None)
    judge = getattr(a, 'judge_base_url', None)
    if shared and (trace or judge):
        raise ValueError('use --trace-base-url/--judge-base-url OR the legacy --evaluation-base-url, not both')
    if shared:
        print('Deprecated --evaluation-base-url shares only the URL. Trace and user-selected Judge still require separate key entry.', file=sys.stderr)
    trace_url, judge_url = evaluation_urls({'traceBaseUrl': trace or shared, 'judgeBaseUrl': judge or shared})
    judge_model = getattr(a, 'judge_model', None)
    if not judge_model:
        if not sys.stdin.isatty():
            raise ValueError('provide --judge-model; no default video/visual judge is selected')
        judge_model = input('请输入视频主判/画面评分模型 ID（无默认值）: ').strip()
    judge_model = model_id(judge_model, 'video/visual judge')
    image_model = model_id(getattr(a, 'image_review_model', None) or judge_model, 'image review')
    catalog = read(work / 'benchmark/catalog.json')
    wanted = [g['id'] for g in catalog['games']] if a.games == 'all' else a.games.split(',')
    if len(wanted) != len(set(wanted)) or set(wanted) - {g['id'] for g in catalog['games']}:
        raise ValueError('unknown or duplicate game selection')
    model = a.model.strip()
    if not model or len(model) > 150 or any(c.isspace() for c in model):
        raise ValueError('exact model ID required')
    kimi = bool(re.search(r'kimi[-_.]?k?2[.-]6', model, re.I))
    games = []
    for g in catalog['games']:
        if g['id'] not in wanted:
            continue
        item = {**g, 'targets': str(work / 'benchmark' / g['targets'])}
        if a.import_root:
            item['sourceRoot'] = str(a.import_root.resolve() / g['id'] / 'game-source')
            item['sourceTargets'] = str(a.import_root.resolve() / g['id'] / 'targets.json')
        games.append(item)
    plan = {'schemaVersion': 3, 'harnessCommit': pin()['harnessCommit'],
            'harnessRoot': str(work / 'harness'),
            'runDir': str(work / 'runs' / (re.sub(r'[^A-Za-z0-9._-]', '-', model) + '-' + now())),
            'generator': {'model': model, 'baseUrl': endpoint(a.generator_base_url or (trace_url if a.import_root else '')),
                          'temperature': 0.6 if kimi else 1, 'maxTokens': 128000,
                          'timeoutMs': 1800000, 'maxRounds': 3,
                          'extraBody': {'thinking': {'type': 'disabled'}} if kimi else {}},
            'evaluation': {'traceModel': TRACE_MODEL, 'judgeModel': judge_model, 'imageReviewModel': image_model,
                           'traceBaseUrl': trace_url, 'judgeBaseUrl': judge_url}, 'games': games}
    out = work / 'plan.json'
    if out.exists():
        raise ValueError('plan.json already exists; choose another workspace or rename it explicitly')
    write(out, plan)
    print(out)


def validate_plan(path, tools=False):
    raw = Path(path).read_bytes()
    assert_no_secrets(raw)
    p = json.loads(raw)
    def reject_key_fields(x):
        if isinstance(x, dict):
            for k, v in x.items():
                if k.lower().replace('_', '') in {'apikey', 'accesstoken', 'authorization', 'password', 'secret'}:
                    raise ValueError('plan must not contain credential fields')
                reject_key_fields(v)
        elif isinstance(x, list):
            for v in x: reject_key_fields(v)
    reject_key_fields(p)
    if p.get('schemaVersion') not in (1, 2, 3) or p.get('harnessCommit') != pin()['harnessCommit']:
        raise ValueError('unknown plan or Harness version')
    evaluation_models(p['evaluation'])
    endpoint(p['generator']['baseUrl'])
    evaluation_urls(p['evaluation'], p['schemaVersion'])
    gen = p['generator']
    if not 1 <= int(gen['maxRounds']) <= 3 or not 1000 <= int(gen['timeoutMs']) <= 1800000:
        raise ValueError('generation round/timeout bounds exceeded')
    if not 1 <= int(gen['maxTokens']) <= 128000:
        raise ValueError('generation token bound exceeded')
    if set(gen.get('extraBody', {})) & {'model', 'messages', 'stream', 'max_tokens', 'temperature'}:
        raise ValueError('extraBody cannot replace core generation fields')
    verify_harness(p['harnessRoot'])
    with zipfile.ZipFile(ASSETS / 'benchmark-v8.3.zip') as z:
        catalog = {g['id']: g for g in json.loads(z.read('catalog.json'))['games']}
    seen = set()
    if not p['games']:
        raise ValueError('empty game selection')
    for g in p['games']:
        safe_id(g['id'])
        if g['id'] in seen or g['id'] not in catalog or g['sha256'] != catalog[g['id']]['sha256']:
            raise ValueError('unknown/duplicate/modified fixed game: ' + g['id'])
        seen.add(g['id'])
        raw = Path(g['targets']).read_bytes()
        if digest(raw) != g['sha256'] or len(json.loads(raw)['targets']) != g['targetCount']:
            raise ValueError('fixed targets mismatch: ' + g['id'])
        if g.get('sourceRoot'):
            if digest(Path(g['sourceTargets']).read_bytes()) != g['sha256']:
                raise ValueError('imported source used different targets: ' + g['id'])
            if not Path(g['sourceRoot']).is_dir():
                raise ValueError('missing imported source')
    if tools:
        for exe in ['node', 'npm', 'ffmpeg', 'ffprobe']:
            if not shutil.which(exe):
                raise ValueError('missing prerequisite: ' + exe)
        node = int(subprocess.check_output(['node', '-p', 'process.versions.node.split(".")[0]'], text=True))
        if node < 18:
            raise ValueError('Node.js >=18 required')
        if not (Path(p['harnessRoot']) / 'node_modules/playwright').is_dir():
            raise ValueError('run npm ci and install Playwright Chromium first')
    return p


def validate_report(report, ids, expected_evaluation):
    expected = evaluation_models(expected_evaluation)
    s, t = report['score'], report['targets']
    if report.get('status') != 'completed' or report.get('model') != expected['judgeModel']:
        raise ValueError('not a completed user-selected-judge report')
    review = report.get('review', {})
    if review.get('primaryModel') != expected['judgeModel'] or review.get('imageReviewModel') != expected['imageReviewModel']:
        raise ValueError('Judge model mismatch')
    results = t['results']
    actual = [x['targetId'] for x in results]
    if len(actual) != len(set(actual)) or set(actual) != set(ids):
        raise ValueError('target result catalog mismatch')
    sets = {status: {x['targetId'] for x in results if x['status'] == status} for status in ['pass', 'fail', 'dynamic']}
    if set.union(*sets.values()) != set(ids):
        raise ValueError('unknown target disposition')
    for status, key in [('pass', 'passedTargetIds'), ('fail', 'failedTargetIds'), ('dynamic', 'dynamicTargetIds')]:
        indexed = t[key]
        if len(indexed) != len(set(indexed)) or set(indexed) != sets[status]:
            raise ValueError('redundant target index contradicts results')
    n, passed, dynamic = len(ids), len(sets['pass']), len(sets['dynamic'])
    if s['denominator'] != n or s['passed'] != passed or s['dynamic'] != dynamic:
        raise ValueError('score target counts disagree')
    for k, expected in [('base', 100 * passed / n), ('dynamicAddition', 100 * dynamic / n), ('potential', 100 * (passed + dynamic) / n)]:
        if abs(s[k] - expected) > 0.011:
            raise ValueError('invalid score arithmetic')
    if s.get('display') != f"{s['base']:.2f} (+{s['dynamicAddition']:.2f})":
        raise ValueError('score display contradicts numeric score')
    v = report.get('visualQuality')
    if v is not None:
        if v.get('rubricVersion') != 2 or v['videosScored'] != len(report['videos']):
            raise ValueError('Rubric/version/video count mismatch')
        if not 0 <= v['score'] <= 100 or any(not 0 <= v[k] <= 50 for k in ['technicalPresentationAverage', 'renderingStyleAverage']):
            raise ValueError('invalid visual score')
        if abs(v['score'] - v['technicalPresentationAverage'] - v['renderingStyleAverage']) > 0.031:
            raise ValueError('visual components contradict total')
    elif report['videos']:
        raise ValueError('missing visual score for judged videos')
    return s, v


def zero_coverage_score(selection, ids):
    if selection.get('status') != 'completed' or selection.get('sourceSelectionStatus') != 'completed' or selection['summary'].get('coverableTargets') != 0:
        raise ValueError('not a complete zero-coverage selection')
    cov = selection['coverage']
    got = [x['targetId'] for x in cov]
    if len(got) != len(set(got)) or set(got) != set(ids):
        raise ValueError('incomplete zero-coverage classification')
    allowed = {'code_issue', 'skip_unmet', 'replay_trace_issue', 'excluded'}
    if any(x['status'] not in allowed for x in cov):
        raise ValueError('unresolved classification cannot be scored')
    dynamic = sum(x['status'] in {'replay_trace_issue', 'excluded'} for x in cov)
    addition = round(100 * dynamic / len(ids) + 1e-9, 2)
    return {'denominator': len(ids), 'passed': 0, 'dynamic': dynamic, 'base': 0,
            'dynamicAddition': addition, 'potential': addition, 'display': f'0.00 (+{addition:.2f})'}


def export_run(run_dir, output=None, secrets=()):
    root = Path(run_dir).resolve()
    manifest = read(root / 'manifest.json')
    if manifest.get('harnessCommit') != pin()['harnessCommit']:
        raise ValueError('invalid run provenance')
    models = evaluation_models(manifest['evaluation'])
    out = Path(output).resolve() if output else root.parent / (root.name + '-results-' + now() + '.zip')
    if out.exists() or out.is_relative_to(root):
        raise ValueError('archive must be new and outside run directory')
    out.parent.mkdir(parents=True, exist_ok=True)
    files, rows = {}, []

    def add(src, dest, redact=False):
        if not src.is_file():
            return
        if src.is_symlink() or not src.resolve().is_relative_to(root):
            raise ValueError('export path escaped run directory')
        if src.suffix in {'.webm', '.mp4', '.png', '.jpg', '.jpeg', '.woff', '.woff2', '.ico', '.ogg', '.wav', '.mp3', '.wasm'}:
            files[dest] = src
            return
        data = src.read_bytes()
        text = data.decode('utf-8', errors='strict')
        if redact:
            for key in secrets:
                if key:
                    text = text.replace(key, '[REDACTED]')
        assert_no_secrets(text)
        data = text.encode()
        files[dest] = data

    files['manifest.json'] = (json.dumps(manifest, ensure_ascii=False, indent=2) + '\n').encode()
    add(root / 'run-plan.json', 'run-plan.json')
    with zipfile.ZipFile(ASSETS / 'benchmark-v8.3.zip') as z:
        frozen = {g['id']: g for g in json.loads(z.read('catalog.json'))['games']}
    manifest_ids = [g['id'] for g in manifest['games']]
    if len(manifest_ids) != len(set(manifest_ids)):
        raise ValueError('duplicate game in manifest')
    for game in manifest['games']:
        gid = safe_id(game['id'])
        if gid not in frozen or game['targetsSha256'] != frozen[gid]['sha256']:
            raise ValueError('manifest does not reference frozen targets: ' + gid)
        folder = contained(root, 'games/' + gid)
        issues, score, visual = [], None, None
        status = game['status']
        row = {'game': gid, 'model': manifest['model'], 'status': status,
               'failedStage': game.get('failedStage'), 'failureCategory': game.get('failureCategory'),
               'reason': game.get('error'), 'score': None, 'visualQuality': None,
               'videoCount': 0, 'timing': None, 'artifactIssues': issues}
        raw = (folder / 'targets.json').read_bytes() if (folder / 'targets.json').exists() else None
        ids = []
        if raw is not None:
            if digest(raw) != game['targetsSha256']:
                raise ValueError('run targets changed: ' + gid)
            ids = [x['targetId'] for x in json.loads(raw)['targets']]
        if status in {'running', 'not-started'}:
            if status == 'running':
                issues.append('active game omitted to avoid copying changing evidence')
            add(folder / 'targets.json', f'games/{gid}/targets.json')
            rows.append(row)
            continue
        if status == 'completed':
            try:
                if not ids or not (folder / '.benchmark-complete').is_file():
                    raise ValueError('missing completion marker/targets')
                timing = read(folder / 'run-timing.json')
                if timing.get('status') != 'completed' or timing.get('runId') != manifest['runId'] or timing.get('modelId') != manifest['model']:
                    raise ValueError('completion timing/model mismatch')
                score, visual = validate_report(read(folder / 'final-vlm-report.json'), ids, manifest['evaluation'])
            except (ValueError, KeyError, FileNotFoundError, TypeError) as e:
                row['status'] = 'unscored'
                issues.append('report_validation: ' + str(e))
        elif status == 'failed' and ids:
            cat = game.get('failureCategory')
            if cat in {'generation-contract', 'source-build'}:
                score = {'denominator': len(ids), 'passed': 0, 'dynamic': 0, 'base': 0,
                         'dynamicAddition': 0, 'potential': 0, 'display': '0.00 (+0.00)'}
                row['status'] = 'fallback-scored'
            elif game.get('failedStage') == 'replay' and cat not in INFRA:
                try:
                    score = zero_coverage_score(read(folder / 'final-trace-selection.json'), ids)
                    row['status'] = 'fallback-scored'
                    row['reason'] = 'Replay failed; base/dynamic derived from complete structured zero-coverage classification. No Judge visual score.'
                except (ValueError, KeyError, FileNotFoundError):
                    row['status'] = 'unscored'
            else:
                row['status'] = 'unscored'
        if (folder / 'run-timing.json').is_file():
            row['timing'] = read(folder / 'run-timing.json')
        row['score'], row['visualQuality'] = score, visual
        for name in ['targets.json', 'run-timing.json', 'game-source.generation.json', 'generation.partial.txt', 'stage.status',
                     'trace-suite.json', 'final-trace-suite.json', 'final-trace-selection.json',
                     'instrumentation.json', 'final-instrumentation.json', 'final-vlm-report.json',
                     '.benchmark-complete', '.benchmark-failed', 'pipeline.log']:
            add(folder / name, f'games/{gid}/{name}', redact=name == 'pipeline.log')
        for sub in ['final-replay/videos', 'final-judge/video-primary/mp4']:
            directory = folder / sub
            if not directory.exists():
                continue
            for f in sorted(directory.iterdir()):
                if f.is_file() and f.suffix in {'.mp4', '.webm', '.json'}:
                    add(f, f'games/{gid}/{sub}/{f.name}')
        vids = sorted(list((folder / 'final-replay/videos').glob('*.webm')) + list((folder / 'final-replay/videos').glob('*.mp4')))
        row['videoCount'] = len(vids)
        for v in vids:
            for ext in ['.timing.json', '.probes.json']:
                if not Path(str(v) + ext).is_file():
                    issues.append('missing sidecar: ' + v.name + ext)
        if visual and len(vids) != visual['videosScored']:
            issues.append('Replay video count differs from final report')
        source = folder / 'game-source'
        if source.exists():
            for f in sorted(source.rglob('*')):
                rel = f.relative_to(source)
                if any(x in {'.git', 'node_modules', '.cache', '.npm'} for x in rel.parts):
                    continue
                if f.name.startswith('.env') or f.name in {'config.json', '.npmrc', '.yarnrc', '.yarnrc.yml'}:
                    continue
                if f.is_file():
                    add(f, f'games/{gid}/game-source/{rel.as_posix()}')
        if score and row['status'] == 'fallback-scored':
            files[f'games/{gid}/derived-score.json'] = (json.dumps(row, ensure_ascii=False, indent=2) + '\n').encode()
        rows.append(row)
    scored = [r for r in rows if r['score'] is not None]
    visual_rows = [r for r in rows if r['visualQuality'] is not None]
    means = {k: round(sum(r['score'][k] for r in scored) / len(scored) + 1e-9, 2) if scored else None
             for k in ['base', 'dynamicAddition', 'potential']}
    aggregate = {'policy': 'unweighted macro mean across selected games; dynamic is not passed; null scores are never imputed as zero',
                 'judgeComparability': 'compare runs only with matching recorded judge models and evaluation protocol',
                 'plannedGames': len(rows), 'scoredGames': len(scored), 'unscoredGames': len(rows) - len(scored),
                 'scoredSubsetMacro': means,
                 'finalSelectedGamesMacro': means if len(scored) == len(rows) else None,
                 'complete40GameScore': len(rows) == len(scored) == 40,
                 'visualScoredGames': len(visual_rows),
                 'visualMeanAvailableGames': round(sum(r['visualQuality']['score'] for r in visual_rows) / len(visual_rows) + 1e-9, 2) if visual_rows else None}
    summary = {'benchmark': 'TAG-Bench', 'version': 'v8.3', 'harnessCommit': manifest['harnessCommit'],
               'evaluation': manifest['evaluation'], 'batchStatus': manifest['status'],
               'partial': manifest['status'] != 'completed' or any(r['status'] not in {'completed', 'fallback-scored'} or r['artifactIssues'] for r in rows),
               'aggregate': aggregate, 'results': rows}
    files['scores.json'] = (json.dumps(summary, ensure_ascii=False, indent=2) + '\n').encode()
    buf = io.StringIO(newline='')
    columns = ['game', 'model', 'traceModel', 'judgeModel', 'imageReviewModel', 'status', 'base', 'dynamicAddition', 'potential', 'passed', 'denominator', 'dynamic', 'visual', 'technical', 'rendering', 'videoCount', 'totalMs', 'failedStage', 'reason']
    writer = csv.DictWriter(buf, fieldnames=columns)
    writer.writeheader()
    cards = []
    for r in rows:
        s, v = r['score'] or {}, r['visualQuality'] or {}
        record = {k: r.get(k) for k in ['game', 'model', 'status', 'videoCount', 'failedStage', 'reason']}
        record.update(models)
        record.update({k: s.get(k) for k in ['base', 'dynamicAddition', 'potential', 'passed', 'denominator', 'dynamic']})
        record.update(visual=v.get('score'), technical=v.get('technicalPresentationAverage'), rendering=v.get('renderingStyleAverage'), totalMs=(r['timing'] or {}).get('totalDurationMs'))
        record = {k: ("'" + x if isinstance(x, str) and x.startswith(('=', '+', '-', '@')) else x) for k, x in record.items()}
        writer.writerow(record)
        links = [f'<a href="{html.escape(n, quote=True)}">{html.escape(Path(n).name)}</a>' for n in files if n.startswith('games/' + r['game'] + '/final-replay/videos/') and n.endswith(('.mp4', '.webm'))]
        cards.append('<tr>' + ''.join('<td>' + html.escape(str(x)) + '</td>' for x in [r['game'], r['status'], s.get('display', 'unscored'), v.get('score', '—')]) + '<td>' + '<br>'.join(links) + '</td></tr>')
    files['scores.csv'] = ('\ufeff' + buf.getvalue()).encode()
    headline = ('Selected-games final macro' if aggregate['finalSelectedGamesMacro'] else 'Partial scored-subset macro') + ': ' + str(means) + f"; scored {len(scored)}/{len(rows)}; visual mean {aggregate['visualMeanAvailableGames']} across {len(visual_rows)} available games."
    judge_label = f"Trace: {models['traceModel']}; video/visual judge: {models['judgeModel']}; image review: {models['imageReviewModel']}. Compare only matching Judge configurations."
    files['summary.html'] = ('<!doctype html><meta charset="utf-8"><title>TAG-Bench results</title><style>body{font:16px system-ui;margin:32px}table{border-collapse:collapse}td,th{padding:10px;border:1px solid #ccc}td{vertical-align:top}</style><h1>TAG-Bench v8.3</h1><p>' + html.escape(judge_label) + '</p><p>' + html.escape(headline) + '</p><p>Parenthesized additions are dynamic, not passed points. Null scores are not zero. See scores.json for timings, failures and artifact issues. Partial: ' + str(summary['partial']) + '</p><table><tr><th>Game</th><th>Status</th><th>Functional (+dynamic)</th><th>Visual</th><th>Original videos</th></tr>' + ''.join(cards) + '</table>').encode()
    for name, data in files.items():
        assert_no_secrets(name)
        if not isinstance(data, Path):
            assert_no_secrets(data)
    files['SHA256SUMS.txt'] = ''.join((file_digest(data) if isinstance(data, Path) else digest(data)) + '  ' + name + '\n' for name, data in sorted(files.items())).encode()
    # Never create a misleading half-written final archive.
    with zipfile.ZipFile(out, 'x', zipfile.ZIP_DEFLATED, allowZip64=True) as z:
        for name, data in sorted(files.items()):
            if isinstance(data, Path): z.write(data, name)
            else: z.writestr(name, data)
    checksum = file_digest(out)
    out.with_suffix('.zip.sha256').write_text(checksum + '  ' + out.name + '\n')
    print(json.dumps({'archive': str(out), 'sha256': checksum, 'games': len(rows), 'partial': summary['partial']}, ensure_ascii=False))
    return summary, out


def prompt_keys(p, prompt=getpass.getpass):
    """Three roles, independent entry. Empty Judge input must never reuse Trace."""
    models = evaluation_models(p['evaluation'])
    keys = {}
    if any(not g.get('sourceRoot') for g in p['games']):
        keys[KEY_NAMES[0]] = prompt('被测游戏生成模型 API Key（输入不可见）: ').strip()
        if not keys[KEY_NAMES[0]]:
            raise ValueError('generation key required')
    keys[KEY_NAMES[1]] = prompt('GPT-5.6-sol API Key（Trace/Probe Plan/插桩/修复/Wave2，输入不可见）: ').strip()
    if not keys[KEY_NAMES[1]]:
        raise ValueError('GPT-5.6-sol Trace key required')
    keys[KEY_NAMES[2]] = prompt(f"Judge API Key（视频/画面: {models['judgeModel']}；图片复核: {models['imageReviewModel']}，输入不可见，必填）: ").strip()
    if not keys[KEY_NAMES[2]]:
        raise ValueError('Judge key required for the user-selected models; it is not inherited from the GPT-5.6-sol key')
    return keys


def run(a):
    p = validate_plan(a.plan, tools=True)
    if Path(p['runDir']).exists():
        raise ValueError('run directory exists: no implicit overwrite or restart')
    if not sys.stdin.isatty():
        raise ValueError('run requires a real user terminal for hidden key input; use the supplied terminal/tmux command')
    trace_url, judge_url = evaluation_urls(p['evaluation'], p['schemaVersion'])
    models = evaluation_models(p['evaluation'])
    print('GPT-5.6-sol API Base URL:', trace_url)
    print('用户选择的视频/画面模型:', models['judgeModel'])
    print('用户选择的图片复核模型:', models['imageReviewModel'])
    print('Judge API Base URL:', judge_url)
    keys = prompt_keys(p)
    env = {k: v for k, v in os.environ.items() if k not in KEY_NAMES}
    env.update(keys)
    try:
        proc = subprocess.Popen(['node', str(SKILL / 'scripts/run_benchmark.mjs'), '--plan', str(a.plan.resolve())], env=env)
        try:
            rc = proc.wait()
        except KeyboardInterrupt:
            print('Stopping safely; waiting for current worker to flush its manifest...')
            proc.send_signal(signal.SIGINT)
            try:
                rc = proc.wait(timeout=30)
            except subprocess.TimeoutExpired:
                print('Worker still stopping; use export later for a partial snapshot. No artifacts deleted.')
                return 130
        if (Path(p['runDir']) / 'manifest.json').is_file():
            export_run(p['runDir'], secrets=list(keys.values()))
        return rc
    finally:
        keys.clear()
        for k in KEY_NAMES:
            env.pop(k, None)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest='command', required=True)
    q = sub.add_parser('prepare'); q.add_argument('--workspace', required=True, type=Path)
    q = sub.add_parser('init')
    for flag in ['workspace', 'import-root']:
        q.add_argument('--' + flag, required=flag == 'workspace', type=Path)
    q.add_argument('--model', required=True)
    q.add_argument('--generator-base-url')
    q.add_argument('--trace-base-url', help='GPT-5.6-sol: Trace/Probe/instrumentation/repair/Wave2 API Base URL')
    q.add_argument('--judge-base-url', help='User-selected video/image judging and visual-quality API Base URL')
    q.add_argument('--judge-model', help='Video/visual judge model ID; required, or prompted in a real user terminal; no default')
    q.add_argument('--image-review-model', help='Image-review model ID on the same Judge API; omitted means use the explicitly selected --judge-model')
    q.add_argument('--evaluation-base-url', help='Deprecated: use one URL for both routes; keys are still entered separately')
    q.add_argument('--games', default='all')
    for command in ['preflight', 'run']:
        q = sub.add_parser(command); q.add_argument('--plan', required=True, type=Path)
    q = sub.add_parser('export'); q.add_argument('--run-dir', required=True, type=Path); q.add_argument('--output', type=Path)
    q = sub.add_parser('verify-report'); q.add_argument('--game-dir', required=True, type=Path); q.add_argument('--manifest', required=True, type=Path)
    a = p.parse_args()
    if a.command == 'prepare': prepare(a.workspace)
    elif a.command == 'init': init_plan(a)
    elif a.command == 'preflight':
        v = validate_plan(a.plan, tools=True)
        print(json.dumps({'valid': True, 'games': len(v['games']), 'evaluation': v['evaluation'], 'harnessCommit': v['harnessCommit']}))
    elif a.command == 'run': return run(a)
    elif a.command == 'export': export_run(a.run_dir, a.output)
    elif a.command == 'verify-report':
        ids = [x['targetId'] for x in read(a.game_dir / 'targets.json')['targets']]
        validate_report(read(a.game_dir / 'final-vlm-report.json'), ids, read(a.manifest)['evaluation'])
        print('REPORT_VALID')
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (ValueError, KeyError, OSError, zipfile.BadZipFile) as e:
        print('TAG_BENCH_ERROR: ' + str(e), file=sys.stderr)
        sys.exit(2)
