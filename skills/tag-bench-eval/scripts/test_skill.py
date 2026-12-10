#!/usr/bin/env python3
import copy
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
import zipfile
import subprocess
import os
from types import SimpleNamespace
from unittest import mock

spec = importlib.util.spec_from_file_location('tag_bench', Path(__file__).with_name('tag_bench.py'))
b = importlib.util.module_from_spec(spec)
spec.loader.exec_module(b)
TEST_EVALUATION = {'traceModel': b.TRACE_MODEL, 'judgeModel': 'video-judge-fixture', 'imageReviewModel': 'image-judge-fixture'}


def report(ids, evaluation=TEST_EVALUATION):
    return {'status': 'completed', 'model': evaluation['judgeModel'],
            'review': {'primaryModel': evaluation['judgeModel'], 'imageReviewModel': evaluation['imageReviewModel']},
            'score': {'denominator': len(ids), 'passed': len(ids), 'dynamic': 0, 'base': 100,
                      'dynamicAddition': 0, 'potential': 100, 'display': '100.00 (+0.00)'},
            'targets': {'results': [{'targetId': x, 'status': 'pass'} for x in ids],
                        'passedTargetIds': ids, 'failedTargetIds': [], 'dynamicTargetIds': []},
            'videos': [{'traceIndex': 1}],
            'visualQuality': {'rubricVersion': 2, 'videosScored': 1, 'score': 90,
                              'technicalPresentationAverage': 46, 'renderingStyleAverage': 44}}


class SkillTests(unittest.TestCase):
    def fixture(self, root, status='completed', category=None):
        with zipfile.ZipFile(b.ASSETS / 'benchmark-v8.3.zip') as z:
            g = json.loads(z.read('catalog.json'))['games'][0]
            raw = z.read(g['targets'])
        ids = [x['targetId'] for x in json.loads(raw)['targets']]
        folder = root / 'games' / g['id']
        folder.mkdir(parents=True)
        (folder / 'targets.json').write_bytes(raw)
        b.write(root / 'manifest.json', {'runId': root.name, 'harnessCommit': b.pin()['harnessCommit'],
            'model': 'new-test-model', 'evaluation': TEST_EVALUATION, 'status': 'completed',
            'games': [{'id': g['id'], 'targetsSha256': g['sha256'], 'status': status,
                       'failureCategory': category, 'failedStage': 'trace' if category in b.INFRA else 'build'}]})
        b.write(folder / 'run-timing.json', {'runId': root.name, 'status': status, 'modelId': 'new-test-model', 'totalDurationMs': 100, 'stages': []})
        if status == 'completed':
            (folder / '.benchmark-complete').write_text('complete\n')
            b.write(folder / 'final-vlm-report.json', report(ids))
            v = folder / 'final-replay/videos'; v.mkdir(parents=True)
            (v / '01-video.webm').write_bytes(b'test-video-bytes')
            b.write(v / '01-video.webm.timing.json', {'version': 1})
            b.write(v / '01-video.webm.probes.json', {'version': 1})
        return folder, ids

    def test_fixed_40_and_full_hashes(self):
        with zipfile.ZipFile(b.ASSETS / 'benchmark-v8.3.zip') as z:
            g = json.loads(z.read('catalog.json'))['games']
            self.assertEqual(len(g), 40)
            self.assertNotIn('solar-defence', [x['id'] for x in g])
            self.assertEqual(next(x['targetCount'] for x in g if x['id'] == 'fight-back'), 33)
            for x in g:
                self.assertEqual(b.digest(z.read(x['targets'])), x['sha256'])

    def test_prepare_is_pinned_and_non_destructive(self):
        with tempfile.TemporaryDirectory() as d:
            b.prepare(d); b.verify_harness(Path(d) / 'harness')
            with self.assertRaises(ValueError): b.prepare(d)
            (Path(d) / 'harness/src/trace-agent.mjs').write_text('modified')
            with self.assertRaises(ValueError): b.verify_harness(Path(d) / 'harness')

    def test_plan_enforces_models_frozen_targets_and_no_credentials(self):
        with tempfile.TemporaryDirectory() as d:
            work = Path(d); b.prepare(work)
            b.init_plan(SimpleNamespace(workspace=work, games='all', model='test-model', import_root=None,
                generator_base_url='http://127.0.0.1:1/v1', trace_base_url='http://127.0.0.1:2/gpt/v1',
                judge_base_url='http://127.0.0.1:3/vision/v1', judge_model=TEST_EVALUATION['judgeModel'], image_review_model=TEST_EVALUATION['imageReviewModel']))
            good = b.validate_plan(work / 'plan.json')
            self.assertEqual(len(good['games']), 40)
            self.assertEqual(good['schemaVersion'], 3)
            self.assertEqual(good['evaluation']['traceBaseUrl'], 'http://127.0.0.1:2/gpt/v1')
            self.assertEqual(good['evaluation']['judgeBaseUrl'], 'http://127.0.0.1:3/vision/v1')
            self.assertEqual(good['evaluation']['judgeModel'], TEST_EVALUATION['judgeModel'])
            self.assertEqual(good['evaluation']['imageReviewModel'], TEST_EVALUATION['imageReviewModel'])
            self.assertNotIn('baseUrl', good['evaluation'])
            for modify in [lambda p: p['evaluation'].update(traceModel='wrong-trace-model'),
                           lambda p: p['evaluation'].pop('judgeModel'),
                           lambda p: p['evaluation'].update(imageReviewModel=''),
                           lambda p: p['generator']['extraBody'].update(apiKey='fixture'),
                           lambda p: p['evaluation'].pop('judgeBaseUrl'),
                           lambda p: p['games'][0].update(sha256='0' * 64)]:
                changed = copy.deepcopy(good); modify(changed); b.write(work / 'plan.json', changed)
                with self.assertRaises(ValueError): b.validate_plan(work / 'plan.json')

    def test_keys_are_requested_by_role_and_judge_cannot_be_blank(self):
        plan = {'games': [{}], 'evaluation': TEST_EVALUATION}
        answers = iter(['generator-fixture', 'trace-fixture', 'judge-fixture'])
        prompts = []
        def prompt(label):
            prompts.append(label)
            return next(answers)
        keys = b.prompt_keys(plan, prompt)
        self.assertEqual(keys[b.KEY_NAMES[1]], 'trace-fixture')
        self.assertEqual(keys[b.KEY_NAMES[2]], 'judge-fixture')
        self.assertIn('GPT-5.6-sol', prompts[1])
        self.assertIn(TEST_EVALUATION['judgeModel'], prompts[2])
        self.assertIn(TEST_EVALUATION['imageReviewModel'], prompts[2])
        self.assertNotIn('Seed', prompts[2])
        answers = iter(['generator-fixture', 'trace-fixture', ''])
        with self.assertRaisesRegex(ValueError, 'Judge key required'):
            b.prompt_keys(plan, lambda _: next(answers))

    def test_import_mode_skips_only_generator_key(self):
        answers = iter(['trace-fixture', 'judge-fixture'])
        keys = b.prompt_keys({'games': [{'sourceRoot': '/fixture'}], 'evaluation': TEST_EVALUATION}, lambda _: next(answers))
        self.assertNotIn(b.KEY_NAMES[0], keys)
        self.assertEqual(set(keys), set(b.KEY_NAMES[1:]))

    def test_legacy_url_compatibility_does_not_hide_missing_v2_route(self):
        self.assertEqual(b.evaluation_urls({'baseUrl': 'https://fixture.invalid/v1'}, 1),
                         ('https://fixture.invalid/v1', 'https://fixture.invalid/v1'))
        with self.assertRaises(ValueError): b.evaluation_urls({'baseUrl': 'https://fixture.invalid/v1'}, 2)

    def test_report_counts_and_models(self):
        ids = ['a', 'b']; r = report(ids)
        self.assertEqual(b.validate_report(r, ids, TEST_EVALUATION)[0]['base'], 100)
        for alter in [lambda x: x['targets']['failedTargetIds'].append('a'),
                      lambda x: x['score'].update(base=99),
                      lambda x: x['review'].update(imageReviewModel='different-model'),
                      lambda x: x['visualQuality'].update(rubricVersion=1)]:
            changed = copy.deepcopy(r); alter(changed)
            with self.assertRaises(ValueError): b.validate_report(changed, ids, TEST_EVALUATION)

    def test_dynamic_not_passed(self):
        r = report(['a', 'b'])
        r['targets']['results'][1]['status'] = 'dynamic'
        r['targets']['passedTargetIds'] = ['a']; r['targets']['dynamicTargetIds'] = ['b']
        r['score'].update(passed=1, dynamic=1, base=50, dynamicAddition=50, display='50.00 (+50.00)')
        self.assertEqual(b.validate_report(r, ['a', 'b'], TEST_EVALUATION)[0]['passed'], 1)

    def test_no_judge_default_without_tty(self):
        with tempfile.TemporaryDirectory() as d, mock.patch.object(b.sys.stdin, 'isatty', return_value=False):
            with self.assertRaisesRegex(ValueError, 'provide --judge-model'):
                b.init_plan(SimpleNamespace(workspace=Path(d), trace_base_url='https://trace.fixture.invalid/v1', judge_base_url='https://judge.fixture.invalid/v1'))
            self.assertFalse((Path(d) / 'plan.json').exists())

    def test_terminal_model_selection_and_explicit_same_image_model(self):
        with tempfile.TemporaryDirectory() as d:
            work = Path(d); b.prepare(work)
            with mock.patch.object(b.sys.stdin, 'isatty', return_value=True), mock.patch('builtins.input', return_value='chosen-video-model') as ask:
                b.init_plan(SimpleNamespace(workspace=work, games='all', model='test-model', import_root=None,
                    generator_base_url='https://gen.fixture.invalid/v1', trace_base_url='https://trace.fixture.invalid/v1', judge_base_url='https://judge.fixture.invalid/v1'))
            self.assertEqual(ask.call_count, 1)
            p = b.validate_plan(work / 'plan.json')
            self.assertEqual(p['evaluation']['judgeModel'], 'chosen-video-model')
            self.assertEqual(p['evaluation']['imageReviewModel'], 'chosen-video-model')

    def test_only_declared_judge_is_accepted_including_explicit_legacy_seed(self):
        ids = ['a', 'b']
        legacy = {'traceModel': b.TRACE_MODEL, 'judgeModel': 'seed-2.0-pro', 'imageReviewModel': 'seed-2.0-pro'}
        self.assertEqual(b.validate_report(report(ids, legacy), ids, legacy)[0]['base'], 100)
        with self.assertRaises(ValueError): b.validate_report(report(ids, legacy), ids, TEST_EVALUATION)
        with self.assertRaises(ValueError): b.evaluation_models({'traceModel': b.TRACE_MODEL})

    def test_verify_report_cli_uses_manifest_not_report_as_model_authority(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'run'; folder, ids = self.fixture(root)
            args = ['python3', str(b.SKILL / 'scripts/tag_bench.py'), 'verify-report', '--game-dir', str(folder), '--manifest', str(root / 'manifest.json')]
            good = subprocess.run(args, capture_output=True, text=True, timeout=10)
            self.assertEqual(good.returncode, 0, good.stderr)
            self.assertIn('REPORT_VALID', good.stdout)
            changed = report(ids)
            changed['model'] = changed['review']['primaryModel'] = 'unrequested-judge'
            b.write(folder / 'final-vlm-report.json', changed)
            bad = subprocess.run(args, capture_output=True, text=True, timeout=10)
            self.assertNotEqual(bad.returncode, 0)

    def test_zero_coverage_needs_complete_classification(self):
        s = {'status': 'completed', 'sourceSelectionStatus': 'completed', 'summary': {'coverableTargets': 0},
             'coverage': [{'targetId': 'a', 'status': 'excluded'}, {'targetId': 'b', 'status': 'code_issue'}]}
        self.assertEqual(b.zero_coverage_score(s, ['a', 'b'])['dynamicAddition'], 50)
        s['coverage'][1]['status'] = 'ignored_uncovered'
        with self.assertRaises(ValueError): b.zero_coverage_score(s, ['a', 'b'])

    def test_export_contains_exact_video_sidecars_hashes(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'run'; folder, _ = self.fixture(root)
            summary, out = b.export_run(root)
            self.assertFalse(summary['partial'])
            with zipfile.ZipFile(out) as z:
                video = f'games/{folder.name}/final-replay/videos/01-video.webm'
                self.assertEqual(z.read(video), b'test-video-bytes')
                self.assertIn(video + '.timing.json', z.namelist())
                self.assertIn(video + '.probes.json', z.namelist())
                for line in z.read('SHA256SUMS.txt').decode().splitlines():
                    h, name = line.split('  ', 1)
                    self.assertEqual(b.digest(z.read(name)), h)
                self.assertIn('summary.html', z.namelist())
                self.assertIn(TEST_EVALUATION['judgeModel'], z.read('summary.html').decode())
                self.assertIn(TEST_EVALUATION['imageReviewModel'], z.read('scores.csv').decode())
                self.assertEqual(json.loads(z.read('scores.json'))['evaluation']['judgeModel'], TEST_EVALUATION['judgeModel'])
                self.assertNotIn('public-config.json', z.namelist())

    def test_missing_video_preserves_report_but_marks_partial(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'run'; folder, _ = self.fixture(root)
            (folder / 'final-replay/videos/01-video.webm').unlink()
            result, _ = b.export_run(root)
            self.assertTrue(result['partial'])
            self.assertEqual(result['results'][0]['score']['base'], 100)

    def test_auth_failure_is_unscored_not_zero(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'run'; self.fixture(root, 'failed', 'authentication')
            result, _ = b.export_run(root)
            self.assertEqual(result['results'][0]['status'], 'unscored')
            self.assertIsNone(result['results'][0]['score'])
            self.assertIsNone(result['aggregate']['finalSelectedGamesMacro'])
            self.assertFalse(result['aggregate']['complete40GameScore'])

    def test_verified_source_build_failure_gets_explicit_zero(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'run'; self.fixture(root, 'failed', 'source-build')
            result, _ = b.export_run(root)
            self.assertEqual(result['results'][0]['status'], 'fallback-scored')
            self.assertEqual(result['results'][0]['score']['dynamic'], 0)

    def test_symlink_and_credentials_rejected(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'run'; folder, _ = self.fixture(root)
            (folder / 'pipeline.log').symlink_to('/etc/hosts')
            with self.assertRaises(ValueError): b.export_run(root)
        with self.assertRaises(ValueError): b.assert_no_secrets('Bearer ' + 'A' * 30)
        with self.assertRaises(ValueError): b.endpoint('https://user:password@example.com/v1')

    def test_active_game_is_not_terminal_or_copied(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d) / 'run'; folder, _ = self.fixture(root, 'running')
            result, out = b.export_run(root)
            self.assertIsNone(result['results'][0]['score'])
            with zipfile.ZipFile(out) as z:
                self.assertFalse(any('run-timing' in n for n in z.namelist()))

    @unittest.skipIf(os.name == 'nt', 'POSIX fake npm fixture')
    def test_import_build_failure_pipeline_without_any_api_call(self):
        with tempfile.TemporaryDirectory() as d:
            work = Path(d); b.prepare(work)
            catalog = b.read(work / 'benchmark/catalog.json'); g = catalog['games'][0]
            source = work / 'input/game-source'; (source / 'src').mkdir(parents=True)
            b.write(source / 'package.json', {'type': 'module', 'scripts': {'build': 'vite build'},
                'devDependencies': {'vite': '5.4.21', 'typescript': '5.6.3'}})
            b.write(source / 'tsconfig.json', {})
            (source / 'src/main.ts').write_text('const sample: number = 1;')
            (source / 'index.html').write_text('<script type="module" src="/src/main.ts"></script>')
            target_file = work / 'benchmark' / g['targets']
            fake = work / 'bin'; fake.mkdir()
            npm = fake / 'npm'
            npm.write_text('#!/bin/sh\nif [ "$1" = install ]; then exit 0; fi\necho "Transform failed: Unexpected token" >&2\nexit 1\n')
            npm.chmod(0o755)
            plan = {'schemaVersion': 3, 'harnessCommit': b.pin()['harnessCommit'], 'harnessRoot': str(work / 'harness'),
                    'runDir': str(work / 'runs/e2e'), 'generator': {'model': 'new-test-model', 'baseUrl': 'http://127.0.0.1:1/v1'},
                    'evaluation': {**TEST_EVALUATION, 'traceBaseUrl': 'http://127.0.0.1:1/gpt/v1', 'judgeBaseUrl': 'http://127.0.0.1:2/vision/v1'},
                    'games': [{**g, 'targets': str(target_file), 'sourceRoot': str(source), 'sourceTargets': str(target_file)}]}
            b.write(work / 'plan.json', plan)
            env = {**os.environ, 'PATH': str(fake) + os.pathsep + os.environ['PATH'],
                   'TAG_BENCH_TRACE_KEY': 'test-only', 'TAG_BENCH_JUDGE_KEY': 'test-only'}
            result = subprocess.run(['node', str(b.SKILL / 'scripts/run_benchmark.mjs'), '--plan', str(work / 'plan.json')], env=env, capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
            manifest = b.read(work / 'runs/e2e/manifest.json')
            self.assertEqual(manifest['games'][0]['failedStage'], 'build')
            self.assertEqual(manifest['games'][0]['failureCategory'], 'source-build')
            self.assertFalse(manifest['games'][0]['generationRegenerated'])
            public = b.read(work / 'runs/e2e/public-config.json')
            self.assertEqual(public['traceAgent']['baseUrl'], plan['evaluation']['traceBaseUrl'])
            self.assertEqual(public['judge']['baseUrl'], plan['evaluation']['judgeBaseUrl'])
            self.assertNotEqual(public['traceAgent']['apiKeyEnv'], public['judge']['apiKeyEnv'])
            self.assertEqual(public['judge']['model'], TEST_EVALUATION['judgeModel'])
            self.assertEqual(public['judge']['imageReviewModel'], TEST_EVALUATION['imageReviewModel'])
            result, _ = b.export_run(work / 'runs/e2e')
            self.assertEqual(result['results'][0]['status'], 'fallback-scored')
            self.assertEqual(result['results'][0]['score']['denominator'], g['targetCount'])


if __name__ == '__main__':
    unittest.main()
