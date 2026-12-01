import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from baseline_batch import (MODELS, collect, digest, fixed_rows, binding, materialize,
                            verify_trial_config, validate_candidate, verify_deployment)
from batch_worker import shard_rows


class BaselineBatchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.plan = json.loads((Path(__file__).resolve().parents[2] / 'suite-plan.json').read_text())
        self.manifest = {'status': 'draft', 'units': []}
        self.runtime = {'units': {}}
        for suite in self.plan['suites']:
            slug = suite['suite_slug']
            if slug == 'g1_sonic':
                continue
            for cohort in ('dev', 'selection', 'holdout'):
                for i in range(suite[cohort]):
                    uid = f'{slug}-{cohort}-{i}'
                    ep = {'episode_id': uid, 'scene_id': cohort + '-synthetic',
                          'instruction': {'instruction_text': 'Original synthetic instruction.'}}
                    if slug == 'goat_bench':
                        ep['tasks'] = [['chair', 'object', 0], ['lamp', 'object', 1]]
                    unit = {'unit_id': uid, 'suite': slug, 'cohort': cohort,
                            'wall_seconds': suite['wall_seconds'], 'subgoal_count': 2 if slug == 'goat_bench' else 1,
                            'private': {'episode': ep}}
                    self.manifest['units'].append(unit)
                    if cohort != 'holdout':
                        up = self.write(uid + '.unit.json', {'episode': ep, 'unit_id': uid, 'suite': slug})
                        pp = self.write(uid + '.protocol.json', {'fixture': 'No simulator execution', 'max_primitive_steps': 500})
                        env = {'unit_path': str(up), 'unit_sha256': binding(up)['sha256'],
                               'protocol_path': str(pp), 'protocol_file_sha256': binding(pp)['sha256'],
                               'purpose': 'preflight_admission'}
                        env_path = self.write(uid + '.env.json', env)
                        self.runtime['units'][uid] = {'env_factory': 'sim_env:make_env' if slug in {'r2r_ce', 'rxr_ce'} else 'suite_env:make_env',
                                                     'env_config': binding(env_path), 'scored_admitted': False, 'max_primitive_steps': 500}
        self.candidate = {'candidate_id': 'B0-test', 'status': 'authoring', 'models': list(MODELS), 'files': []}
        for role in ('prompt', 'modules', 'source', 'evaluator', 'runtime'):
            path = self.root / (role + '.txt')
            path.write_text('Synthetic ' + role)
            self.candidate['files'].append({'role': role, **binding(path)})
        self.candidate['sha256'] = digest(self.candidate)

    def write(self, name, value):
        path = self.root / name
        path.write_text(json.dumps(value))
        return path

    def prepare(self, **kwargs):
        return materialize(self.write('manifest.json', self.manifest), self.write('plan.json', self.plan),
                           self.write('candidate.json', self.candidate), self.write('runtime.json', self.runtime),
                           self.root / 'out', **kwargs)

    def batch(self):
        return json.loads((self.root / 'out/batch.private.json').read_text())

    def test_full_denominator_and_original_sequence_not_run(self):
        summary = self.prepare()
        self.assertEqual(summary['planned'], 228)
        self.assertEqual(summary['prepared_habitat'], 180)
        batch = self.batch()
        self.assertEqual(sum(r['unit_id'] is None for r in batch['rows']), 48)
        self.assertTrue(all(r['status'] == 'not-run' for r in batch['rows']))
        goat = [r for r in batch['rows'] if r['suite'] == 'goat_bench']
        self.assertEqual(len(goat), 12)
        self.assertTrue(all(r['subgoal_count'] == 2 for r in goat))
        self.assertFalse(any(r['cohort'] == 'holdout' for r in batch['rows']))
        self.assertEqual(collect(batch, [])['not_run'], 228)

    def test_worker_revalidates_bound_original_and_candidate(self):
        self.prepare()
        row = next(r for r in self.batch()['rows'] if 'configuration' in r)
        trial, candidate, prompt, unit, env = verify_trial_config(row['configuration']['path'])
        self.assertEqual(trial['unit_id'], unit['unit_id'])
        self.assertFalse(trial['scored'])
        self.assertEqual(trial['memory_max_observations'], 501)
        Path(prompt['path']).write_text('Mutated after preparation')
        with self.assertRaisesRegex(ValueError, 'CANDIDATE_FILE_CHANGED'):
            verify_trial_config(row['configuration']['path'])

    def test_runtime_file_tamper_rejected(self):
        self.prepare()
        row = next(r for r in self.batch()['rows'] if 'configuration' in r)
        _, _, _, _, env = verify_trial_config(row['configuration']['path'])
        Path(env['unit_path']).write_text('{}')
        with self.assertRaisesRegex(ValueError, 'ORIGINAL_EPISODE_NOT_PRESERVED'):
            verify_trial_config(row['configuration']['path'])

    def test_relabel_authoring_cannot_bypass_frozen_manifest(self):
        self.prepare()
        row = next(r for r in self.batch()['rows'] if 'configuration' in r)
        path = Path(row['configuration']['path']); trial = json.loads(path.read_text())
        trial['scored'], trial['mode'] = True, 'scored'
        trial['configuration_sha256'] = digest({k: v for k, v in trial.items() if k != 'configuration_sha256'})
        path.write_text(json.dumps(trial))
        with self.assertRaisesRegex(ValueError, 'MANIFEST_NOT_FROZEN'):
            verify_trial_config(path)

    def test_missing_runtime_retains_slot_and_prevents_scored(self):
        self.runtime['units'].pop(next(iter(self.runtime['units'])))
        summary = self.prepare()
        self.assertEqual(summary['planned'], 228)
        self.assertEqual(summary['prepared_habitat'], 178)
        self.assertEqual(sum(r['reason'] == 'RUNTIME_BINDING_MISSING' for r in self.batch()['rows']), 2)

    def test_shortened_goat_rejected(self):
        unit = next(u for u in self.manifest['units'] if u['suite'] == 'goat_bench')
        unit['private']['episode']['tasks'].pop()
        with self.assertRaisesRegex(ValueError, 'SUBGOAL_DENOMINATOR_CHANGED'):
            self.prepare()

    def test_failed_receipt_preserved_and_duplicate_not_best_selected(self):
        self.prepare(); batch = self.batch(); row = batch['rows'][0]
        receipt = {k: row[k] for k in ('trial_id', 'candidate_id', 'model', 'unit_id', 'attempt')}
        receipt.update(status='infra_failure', scored=False, finished_at='2026-09-18T00:00:00Z')
        output = collect(batch, [receipt])
        self.assertEqual(output['not_run'], 227)
        self.assertEqual(output['rows'][0]['status'], 'infra_failure')
        with self.assertRaisesRegex(ValueError, 'UNKNOWN_OR_DUPLICATE_RECEIPT'):
            collect(batch, [receipt, receipt])
        receipt['scored'] = True
        with self.assertRaisesRegex(ValueError, 'AUTHORING_RESULT_IS_NOT_SCORE'):
            collect(batch, [receipt])

    def test_exact_model_pair_required(self):
        self.candidate['models'] = ['qwen3.8-flash', 'another-model']
        with self.assertRaisesRegex(ValueError, 'EXACT_MODEL_PAIR_REQUIRED'):
            validate_candidate(self.candidate, scored=False)

    def test_deployment_binding_rejects_extra_source_file(self):
        env, deployment = {}, {'files': {}, 'source_trees': {}}
        for name in ('PUBLIC_NODE', 'PUBLIC_RUNTIME_TAR', 'PUBLIC_OVERLAY_TAR', 'HABITAT_PYTHON', 'MEMORY_PYTHON'):
            path = self.root / name; path.write_text('Synthetic binary')
            env[name] = str(path); deployment['files'][name] = binding(path)
        for name in ('INTEGRATED_SOURCE', 'MEMORY_SOURCE'):
            root = self.root / name; root.mkdir(); path = root / 'module.py'; path.write_text('synthetic = True')
            manifest = self.write(name + '.files.json', {'files': {'module.py': binding(path)['sha256']}})
            env[name] = str(root); deployment['source_trees'][name] = {'root': str(root), 'manifest': binding(manifest)}
        self.assertTrue(verify_deployment({'deployment': deployment}, env))
        (Path(env['INTEGRATED_SOURCE']) / 'new_module.py').write_text('unexpected = True')
        with self.assertRaisesRegex(ValueError, 'DEPLOYED_SOURCE_FILE_SET_CHANGED'):
            verify_deployment({'deployment': deployment}, env)

    def test_shards_are_disjoint_and_retain_all_228_slots(self):
        self.prepare(); batch = self.batch()
        rows = [r for i in range(8) for r in shard_rows(batch, i, 8)]
        self.assertEqual(len(rows), 228)
        self.assertEqual({r['trial_id'] for r in rows}, {r['trial_id'] for r in batch['rows']})
        with self.assertRaisesRegex(ValueError, 'INVALID_SHARD'):
            shard_rows(batch, 0, 229)
        batch['rows'].pop()
        with self.assertRaisesRegex(ValueError, 'B0_DENOMINATOR'):
            shard_rows(batch, 0, 1)

    def test_redistributing_counts_even_with_same_total_is_rejected(self):
        self.plan['suites'][0]['dev'] -= 1
        self.plan['suites'][1]['dev'] += 1
        with self.assertRaisesRegex(ValueError, 'PREREGISTERED_SUITE_PLAN_CHANGED'):
            self.prepare()


if __name__ == '__main__':
    unittest.main()
