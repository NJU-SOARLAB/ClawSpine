"""Business-flow regressions using real task admission; no GPU or model calls."""
import json
import unittest

from tools.self_evolution.tests import test_shared_tree as fixtures
from tools.self_evolution import pipeline, tree_search as tree
from tools.self_evolution.algorithm_coverage import enqueue_stage, projection
from tools.self_evolution.smoke import review_checks


class PipelineTests(unittest.TestCase):
    def setUp(self):
        fixtures.TreeTests.setUp(self)
        self.cfg['pipeline'] = {'enabled': True}
        (self.root/'evolution.json').write_text(json.dumps(self.cfg))

    def child(self, cid='C1'):
        (self.src/'prompt.md').write_text(cid)
        self.store.add_candidate(cid, self.src, parent_id='B0')
        return cid

    def run_queued(self, fail_first=False):
        """Supply deterministic executor receipts through normal finish()."""
        for t in self.store.tasks():
            if t['kind'] == 'smoke' and t['state'] == 'ready':
                contract = t['spec']['smoke_review_contract']
                result = {'outcome': 'completed', 'smoke_review': {
                    'contract': contract, 'verdict': 'pass', 'actor_task_evidence': 'fixture',
                    'checks': {k: 'pass' for k in review_checks(contract)},
                    'reviewer': {'provider': 'krill', 'session_id': 'fixture'}}}
                self.store.db.execute("UPDATE tasks SET state='done',result=? WHERE id=?", (json.dumps(result), t['id']))
        while True:
            task = self.store.claim('fixture', self.cfg['limits'])
            if not task:break
            self.assertEqual(task['kind'], 'evaluate')
            if fail_first:
                result = {'outcome': 'infra_error', 'failure': {'code': 'FIXTURE_TRANSPORT', 'retryable': False}}
                fail_first = False
            else:
                result = {'outcome': 'completed', 'evaluations': [
                    {'model': task['spec']['model'], 'split': task['spec']['split'], 'episode_id': u['episode_id'],
                     'valid': True, 'success': False} for u in task['spec']['units']]}
            self.store.finish(task['id'], task['attempt_id'], result)

    def baseline(self):
        self.assertTrue(pipeline.ensure_baseline(self.store, self.cfg))
        self.run_queued()
        self.assertTrue(pipeline.ensure_baseline(self.store, self.cfg))
        self.run_queued()
        self.assertTrue(pipeline.baseline_coverage(self.store, self.cfg)['coverage_complete'])

    def test_zero_success_baseline_is_mandatory_complete_and_idempotent(self):
        cid = self.child()
        with self.assertRaisesRegex(ValueError, 'Complete frozen baseline'):
            enqueue_stage(self.store, self.cfg, cid, 'too-early')
        self.assertFalse(self.store.tasks())
        spec = {**self.cfg['search']['scopes']['a']['executor'], 'model': 'actor-fixture',
                'split': 'dev', 'units': self.cfg['search']['scopes']['a']['episodes'][:1]}
        with self.assertRaisesRegex(ValueError, 'Complete frozen baseline'):
            self.store.enqueue('evaluate', spec, candidate_id=cid, scope='a')
        with self.store.transaction():
            with self.assertRaisesRegex(ValueError, 'Complete frozen baseline'):
                self.store._enqueue_record('evaluate', spec, candidate_id=cid, scope='a', dedupe_key='direct-bypass')
        self.assertFalse(self.store.tasks())
        self.baseline()
        before = len(self.store.tasks())
        self.assertFalse(pipeline.ensure_baseline(self.store, self.cfg))
        self.assertEqual(len(self.store.tasks()), before)
        self.assertTrue(all(t['priority'] == 20 for t in self.store.tasks() if t['kind'] == 'evaluate'))
        view = pipeline.projection(self.store, self.cfg)
        self.assertTrue(view['baseline_complete'])
        self.assertTrue(view['candidate_measurement_allowed'])
        self.assertTrue(all(r['selection']['successes'] is None for r in view['baseline']['scopes']))
        self.assertTrue(all(r['dev']['successes'] == 0 for r in view['baseline']['scopes']))
        from tools.self_evolution.project import snapshot
        published = snapshot(self.store, self.cfg)
        self.assertTrue(published['pipeline']['baseline_complete'])
        self.assertTrue(all(r['successes'] is None for r in published['results'] if r['split'] == 'selection'))
        self.assertFalse(published['outcomes']['coverage_complete'])  # Final shortlist is not yet measured.
        with self.assertRaisesRegex(ValueError, 'mandatory'):
            tree.set_node(self.store, self.cfg, 'B0', 'dormant', 'New branch is exciting')
        with self.assertRaisesRegex(ValueError, 'cannot be replayed'):
            self.store.enqueue('evaluate', spec, candidate_id='B0', scope='a')

    def test_baseline_cohorts_can_have_different_fixed_denominators(self):
        self.cfg['search']['scopes']['b']['episodes'].pop()
        self.cfg['algorithm']['baseline_candidate_id'] = 'B2'
        (self.root/'evolution.json').write_text(json.dumps(self.cfg))
        (self.src/'prompt.md').write_text('Distinct fixture baseline for unequal cohorts')
        self.store.add_candidate('B2', self.src)
        self.baseline()
        coverage = pipeline.baseline_coverage(self.store, self.cfg)
        self.assertEqual([s['dev']['valid'] for s in coverage['scopes']], [3, 2])

    def test_real_infrastructure_gap_does_not_become_success_or_auto_retry(self):
        pipeline.ensure_baseline(self.store, self.cfg)
        self.run_queued(fail_first=True)
        before = len(self.store.tasks())
        for _ in range(3):self.assertFalse(pipeline.ensure_baseline(self.store, self.cfg))
        self.assertEqual(len(self.store.tasks()), before)
        coverage = pipeline.baseline_coverage(self.store, self.cfg)
        self.assertFalse(coverage['coverage_complete'])
        self.assertEqual(sum(s['dev']['missing'] for s in coverage['scopes']), 1)
        self.assertFalse(any(t['spec'].get('split') == 'selection' for t in self.store.tasks()))

    def test_default_candidate_is_partial_and_research_can_branch_before_completion(self):
        # Proposals can be implemented while baseline still has no measurements.
        _, proposals = fixtures.TreeTests.research(self)
        choice = tree.plan(self.store, self.cfg, 1)
        self.assertEqual(choice['actions'][0]['action'], 'expand')
        task = tree.implement(self.store, self.cfg, proposals[0])
        self.assertEqual(self.store.task(task['task_id'])['state'], 'ready')
        # Settle this CPU fixture, then run the required control.
        self.store.db.execute("UPDATE tasks SET state='done' WHERE id=?", (task['task_id'],))
        self.baseline();cid = self.child()
        stage = enqueue_stage(self.store, self.cfg, cid, 'partial-default')
        self.assertEqual(len(stage['tasks']), 2)
        self.run_queued()
        coverage = next(n for n in tree.projection(self.store, self.cfg)['nodes'] if n['candidate_id'] == cid)['coverage']
        self.assertEqual(coverage['state'], 'partial')
        self.assertTrue(all(s['dev']['valid'] == 1 and not s['dev']['complete'] for s in coverage['scopes']))
        with self.assertRaisesRegex(ValueError, 'shortlist'):
            enqueue_stage(self.store, self.cfg, cid, 'premature-selection', split='selection')

    def test_final_shortlist_closes_design_and_champion_has_paired_receipts(self):
        self.baseline();cid = self.child()
        enqueue_stage(self.store, self.cfg, cid, 'full-dev', target_count=3);self.run_queued()
        shortlist = pipeline.freeze_shortlist(self.store, self.cfg, [cid], 'Freeze strongest DEV candidate')
        self.assertEqual(shortlist['candidate_ids'], [cid])
        self.assertTrue(pipeline.freeze_shortlist(self.store, self.cfg, [cid], 'same')['deduplicated'])
        with self.assertRaisesRegex(ValueError, 'frozen'):
            pipeline.require_dispatch_admission(self.store, self.cfg, 'research', None, '', {})
        self.assertTrue(pipeline.ensure_baseline(self.store, self.cfg))
        self.run_queued()
        tree.set_champion(self.store, self.cfg, cid, 'Complete fixed comparison, including zero-success ties')
        receipt = self.store.meta('tree_champion')['comparison_receipt']
        self.assertEqual(len(receipt), 2)
        self.assertTrue(all(r['complete'] and r['delta_sr'] == 0 for r in receipt))
        self.assertEqual(pipeline.projection(self.store, self.cfg)['phase'], 'complete')

    def test_changed_source_binding_cannot_fill_coverage_or_complete_comparison(self):
        self.baseline();cid = self.child()
        enqueue_stage(self.store, self.cfg, cid, 'full-dev', target_count=3);self.run_queued()
        task = next(t for t in self.store.tasks() if t['candidate_id'] == cid and t['kind'] == 'evaluate')
        spec = task['spec'];spec['algorithm_binding']['artifact_sha256'] = 'wrong-source'
        self.store.db.execute('UPDATE tasks SET spec=? WHERE id=?', (json.dumps(spec), task['id']))
        rows = pipeline.comparable_measurements(self.store, self.cfg)
        self.assertFalse(any(r['task_id'] == task['id'] for r in rows))
        self.assertFalse(all(r['complete'] for r in pipeline.comparisons(self.store, self.cfg) if r['split'] == 'dev'))
        from tools.self_evolution.project import snapshot
        published = snapshot(self.store, self.cfg)
        row = next(r for r in published['results'] if r['candidate_id'] == cid and r['scope'] == task['scope'] and r['split'] == 'dev')
        self.assertEqual(row['valid'], 2)
        self.assertEqual(row['incomparable_results'], 1)
        with self.assertRaisesRegex(ValueError, 'complete comparable DEV'):
            pipeline.freeze_shortlist(self.store, self.cfg, [cid], 'Cannot hide corruption')

    def test_stopped_campaign_preserves_unfinished_baseline_without_dispatch(self):
        pipeline.ensure_baseline(self.store, self.cfg)
        self.store.stop('fixture stop')
        before = len(self.store.tasks())
        self.assertFalse(pipeline.ensure_baseline(self.store, self.cfg))
        self.assertEqual(len(self.store.tasks()), before)
        view = pipeline.projection(self.store, self.cfg)
        self.assertEqual(view['status'], 'stopped')
        self.assertFalse(view['candidate_measurement_allowed'])
        self.assertFalse(view['baseline_complete'])


if __name__ == '__main__':unittest.main()
