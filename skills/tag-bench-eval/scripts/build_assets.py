#!/usr/bin/env python3
"""Maintainer-only mechanical packaging of exact runtime and frozen targets."""
import argparse
import hashlib
import json
import pathlib
import subprocess
import zipfile

PIN = 'e2bac5b202dcce488a3888b01b7b7231d69e2e79'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--repo', required=True, type=pathlib.Path)
    p.add_argument('--demo', required=True, type=pathlib.Path)
    a = p.parse_args()
    repo, demo = a.repo.resolve(), a.demo.resolve()
    assets = pathlib.Path(__file__).resolve().parents[1] / 'assets'
    dataset = repo / 'benchmarks/v8.3'
    (dataset / 'targets').mkdir(parents=True, exist_ok=True)
    games = json.loads((demo / 'site/data/versions/v8.3.json').read_text())['games']
    assert len(games) == len({g['id'] for g in games}) == 40
    assert not {'solar-defence', 'cannonbolf', 'market-street-tycoon'} & {g['id'] for g in games}
    catalog = {'schemaVersion': 1, 'benchmark': 'TAG-Bench', 'version': 'v8.3',
               'requirementsPolicy': 'frozen-existing-targets-do-not-regenerate', 'games': []}
    for g in games:
        raw = (demo / '.import/targets-v8.3' / (g['id'] + '.json')).read_bytes()
        t = json.loads(raw)
        assert isinstance(t, dict) and isinstance(t.get('description'), str)
        assert len(t['targets']) == g['targetCount']
        assert len({x['targetId'] for x in t['targets']}) == len(t['targets'])
        target = dataset / 'targets' / (g['id'] + '.json')
        target.write_bytes(raw)
        catalog['games'].append({'id': g['id'], 'name': g['titleZh'], 'type': g['typeZh'],
                                 'targetCount': len(t['targets']), 'targets': 'targets/' + target.name,
                                 'sha256': sha(raw)})
    catalog_raw = (json.dumps(catalog, ensure_ascii=False, indent=2) + '\n').encode()
    (dataset / 'catalog.json').write_bytes(catalog_raw)
    (dataset / 'SHA256SUMS.txt').write_text(''.join(f"{g['sha256']}  {g['targets']}\n" for g in catalog['games']))
    files = subprocess.check_output(['git', '-C', str(repo), 'ls-tree', '-r', '--name-only', PIN], text=True).splitlines()
    runtime = [f for f in files if f in ['cli.mjs', 'package.json', 'package-lock.json', 'config.example.json']
               or f.startswith(('src/', 'prompts/', 'schemas/', 'rubrics/', 'skills/', 'test/', 'examples/'))]
    manifest = {'schemaVersion': 1, 'harnessCommit': PIN, 'files': {},
                'evaluationPolicy': {'traceModel': 'gpt-5.6-sol', 'judgeModelSelection': 'required-user-input',
                                     'imageReviewModelSelection': 'explicit-or-selected-video-judge'}}
    with zipfile.ZipFile(assets / 'harness-v8.3.zip', 'w', zipfile.ZIP_DEFLATED) as z:
        for f in runtime:
            data = subprocess.check_output(['git', '-C', str(repo), 'show', PIN + ':' + f])
            manifest['files'][f] = sha(data)
            z.writestr(f, data)
    with zipfile.ZipFile(assets / 'benchmark-v8.3.zip', 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('catalog.json', catalog_raw)
        for g in catalog['games']:
            z.write(dataset / g['targets'], g['targets'])
        z.write(dataset / 'SHA256SUMS.txt', 'SHA256SUMS.txt')
    manifest['archives'] = {name: sha((assets / name).read_bytes()) for name in ['harness-v8.3.zip', 'benchmark-v8.3.zip']}
    (assets / 'pinned.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print(f'Frozen {len(runtime)} runtime files at {PIN}; {len(games)} exact target plans')


if __name__ == '__main__':
    main()
