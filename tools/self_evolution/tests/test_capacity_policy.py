"""Real queue/bridge-plan contracts, without a GPU or paid model call."""
import argparse
import json
from pathlib import Path
import time
import unittest

from tools.self_evolution import capacity_policy as capacity
from tools.self_evolution import tree_search
from tools.self_evolution.algorithm_coverage import enqueue_stage
from tools.self_evolution.native_tools import parser, run
from tools.self_evolution.tests import test_shared_tree as tree_fixtures
from tools.rsi_infra.native_bridge import NativeBridge


class CapacityPolicyTests(unittest.TestCase):
    def setUp(self):
        tree_fixtures.TreeTests.setUp(self)
        self.site = Path(self.tmp.name) / 'site.toml'
        self.site.write_text('[evolution.resources]\nmax_gpus=64\n'
            '[evolution.scheduling]\ngpus_per_job=8\nepisodes_per_gpu=32\nfallback_gpus_per_job=[4,2]\n'
            'batch_size=256\nprovider_limit=256\nreview_after_jobs=2\n')
        self.cfg['system_config_file'] = str(self.site)
        self.cfg['algorithm']['conditions_version'] = 'tree_scientific_v1'
        self.cfg['limits']['max_gpus'] = 64
        for settings in self.cfg['search']['scopes'].values():
            settings['executor'] = {'kind': 'mdak', 'gpus': 1, 'timeout_seconds': 30,
                'job': {'num_gpus': 1, 'cluster': 'fixture'},
                'batch': {'adapter': 'tools.rsi_infra.tests.native_fixture:factory',
                          'infra': {'enabled': True, 'max_active_episodes': 4,
                                    'episodes_per_gpu': 4, 'provider_limit': 8}, 'config': {}}}
        (self.root / 'evolution.json').write_text(json.dumps(self.cfg))
        (self.src / 'prompt.md').write_text('New frozen capacity fixture')
        self.store.add_candidate('C1', self.src, parent_id='B0')

    def test_site_target_reaches_real_queue_and_bridge_without_old_four_slot_cap(self):
        receipt = enqueue_stage(self.store, self.cfg, 'C1', 'target', target_count=2)
        before = self.store.tasks()
        self.assertEqual(len(receipt['tasks']), 2)  # No extra benchmark samples.
        for task in before:
            if task['kind'] != 'evaluate':continue
            spec = task['spec']
            self.assertEqual((spec['gpus'], spec['job']['num_gpus']), (8, 8))
            self.assertEqual(spec['batch']['infra']['episodes_per_gpu'], 32)
            self.assertEqual(spec['batch']['infra']['max_active_episodes'], 256)
            self.assertEqual(spec['batch']['infra']['provider_limit'], 256)
            self.assertEqual(spec['scheduling_plan']['runnable_window'], 2)
            devices = [{'index': str(i), 'uuid': 'GPU-fixture-' + str(i)} for i in range(8)]
            bridge = NativeBridge({**spec['batch'], 'tasks': []},
                                  Path(self.tmp.name) / task['id'], devices=devices)
            self.assertEqual(bridge.limit, 256)
            self.assertEqual(len(bridge.all_lanes), 256)
        # A later plan cannot rewrite already-created identities or inputs.
        capacity.adjust(self.store, self.cfg, 'C1', gpus_per_job=8, active_episodes=16,
            batch_size=128, provider_limit=16, reason='Provisional local module footprint',
            module_overhead='New segmentation weights; VRAM measurement pending')
        enqueue_stage(self.store, self.cfg, 'C1', 'next', target_count=3)
        for original in before:self.assertEqual(self.store.task(original['id']), original)
        old_ids = {t['id'] for t in before}
        latest = [t for t in self.store.tasks() if t['kind'] == 'evaluate' and t['id'] not in old_ids]
        self.assertEqual(len(latest), 2)
        self.assertTrue(all(t['spec']['batch']['infra']['max_active_episodes'] == 16 for t in latest))

    def test_soft_review_keeps_last_plan_and_new_site_revision_replaces_it(self):
        planned = capacity.adjust(self.store, self.cfg, 'C1', gpus_per_job=8,
            active_episodes=8, batch_size=128, provider_limit=8,
            reason='Measure the changed local workload', module_overhead='Unmeasured SAM-like module')
        self.assertFalse(planned['review_due'])
        self.assertFalse(planned['has_evidence_references'])
        # Simulate two completed engineering jobs, not scored navigation wins.
        enqueue_stage(self.store, self.cfg, 'C1', 'review-evidence', target_count=1)
        for tid in [t['id'] for t in self.store.tasks() if t['kind'] == 'evaluate']:
            self.store.db.execute("UPDATE tasks SET candidate_id='C1',state='done',attempts=1,updated_at=? WHERE id=?", (time.time(), tid))
        value = capacity.plan(self.store, self.cfg, 'C1')
        self.assertTrue(value['review_due'])
        self.assertEqual(value['effective']['active_episodes'], 8)
        self.site.write_text(self.site.read_text().replace('episodes_per_gpu=32', 'episodes_per_gpu=16'))
        self.assertEqual(capacity.plan(self.store, self.cfg, 'C1')['effective']['active_episodes'], 128)
        with self.assertRaisesRegex(ValueError, 'GPU ceiling'):
            capacity.adjust(self.store, self.cfg, 'C1', gpus_per_job=65, active_episodes=128,
                batch_size=128, provider_limit=128, reason='Not authorized', module_overhead='Unknown')

    def test_cli_delivers_capacity_facts_without_selection_scores(self):
        cli = argparse.ArgumentParser();parser(cli.add_subparsers(dest='command', required=True))
        args = cli.parse_args(['native-tools', 'capacity-plan', '--candidate', 'C1',
            '--gpus-per-job', '8', '--active-episodes', '32', '--batch-size', '128',
            '--provider-limit', '32', '--reason', 'Observed resource headroom',
            '--module-overhead', 'Per-episode model footprint still unknown'])
        self.assertEqual(run(self.store, args)['effective']['active_episodes'], 32)
        view = run(self.store, cli.parse_args(['native-tools', 'capacity-status']))
        self.assertEqual(view['reference']['active_episodes'], 256)
        self.assertEqual(view['candidates']['C1']['effective']['active_episodes'], 32)
        self.assertNotIn('success', json.dumps(view))
        for cards, window in [(4, 128), (2, 64)]:
            fallback = cli.parse_args(['native-tools', 'capacity-plan', '--candidate', 'C1',
                '--gpus-per-job', str(cards), '--reason', 'Ordinary pool availability',
                '--module-overhead', 'Same measured harness modules',
                '--resource-observation', 'Fixture query: only ' + str(cards) + ' allocatable GPUs'])
            effective = run(self.store, fallback)['effective']
            self.assertEqual((effective['active_episodes'], effective['batch_size'], effective['provider_limit']),
                             (window, window, window))
        with self.assertRaisesRegex(ValueError, 'resource observation'):
            capacity.adjust(self.store, self.cfg, 'C1', gpus_per_job=2,
                reason='Unsupported guess', module_overhead='Unknown')

    def test_capacity_change_invalidates_saved_tree_dispatch_plan(self):
        proposed = tree_search.plan(self.store, self.cfg, max_actions=1)
        capacity.adjust(self.store, self.cfg, 'C1', gpus_per_job=8, active_episodes=16,
            batch_size=128, provider_limit=16, reason='Changed local model footprint',
            module_overhead='New per-episode segmentation model')
        with self.assertRaisesRegex(ValueError, 'stale'):
            tree_search.accept_plan(self.store, self.cfg, proposed, 'old-capacity', 'Old plan')

    def test_capacity_fills_fixed_dev_cohort_in_tree_plan_and_direct_dispatch(self):
        # The old scientific seed/batch is one, while this allocation can fit
        # the complete three-item fixture. Neither entry point stays at one.
        actions = tree_search.plan(self.store, self.cfg, max_actions=2)['actions']
        self.assertTrue(actions)
        self.assertTrue(all(a['target_count'] == 3 for a in actions))
        receipt = enqueue_stage(self.store, self.cfg, 'C1', 'capacity-full')
        self.assertEqual({s['target_count'] for s in receipt['coverage'].values()}, {3})
        tasks = [self.store.task(row['id']) for row in receipt['tasks']]
        self.assertEqual([len(t['spec']['units']) for t in tasks], [3, 3])
        self.assertTrue(all(t['spec']['split'] == 'dev' for t in tasks))
        self.assertTrue(all(t['spec']['scheduling_plan']['coverage']['mode'] == capacity.COVERAGE_POLICY for t in tasks))
        self.assertTrue(enqueue_stage(self.store, self.cfg, 'C1', 'capacity-full')['deduplicated'])
        self.assertEqual(enqueue_stage(self.store, self.cfg, 'C1', 'nothing-new')['tasks'], [])

    def test_reduced_window_stages_work_and_restored_capacity_adds_only_uncommitted_items(self):
        capacity.adjust(self.store, self.cfg, 'C1', gpus_per_job=8, active_episodes=2,
            batch_size=256, provider_limit=1, reason='Measured provider contention',
            module_overhead='CPU and memory allow two residents; provider admits one request')
        first = enqueue_stage(self.store, self.cfg, 'C1', 'limited-wave')
        self.assertEqual({s['target_count'] for s in first['coverage'].values()}, {1})
        for row in first['tasks']:
            self.store.db.execute("UPDATE tasks SET state='unavailable' WHERE id=?", (row['id'],))
        before = self.store.tasks()
        second = enqueue_stage(self.store, self.cfg, 'C1', 'limited-next')
        self.assertEqual({s['target_count'] for s in second['coverage'].values()}, {2})
        capacity.adjust(self.store, self.cfg, 'C1', gpus_per_job=8,
            reason='Resource and provider pressure cleared', module_overhead='Same light module')
        final = enqueue_stage(self.store, self.cfg, 'C1', 'capacity-restored')
        self.assertEqual({s['target_count'] for s in final['coverage'].values()}, {3})
        units = [(t['scope'], u['episode_id']) for t in self.store.tasks() if t['kind'] == 'evaluate'
                 for u in t['spec']['units']]
        self.assertEqual(len(units), 6)
        self.assertEqual(len(set(units)), 6)
        for old in before:self.assertEqual(self.store.task(old['id']), old)
        # A short resource window does not weaken the mandatory baseline.
        (self.src / 'prompt.md').write_text('Baseline frozen with the current executor')
        self.store.add_candidate('B2', self.src)
        self.cfg['algorithm']['baseline_candidate_id'] = 'B2'
        (self.root / 'evolution.json').write_text(json.dumps(self.cfg))
        capacity.adjust(self.store, self.cfg, 'B2', gpus_per_job=8, active_episodes=1,
            reason='Baseline still complete, executed in waves', module_overhead='Unknown footprint')
        baseline = enqueue_stage(self.store, self.cfg, 'B2', 'baseline-full')
        self.assertEqual({s['target_count'] for s in baseline['coverage'].values()}, {3})
