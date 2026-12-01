"""Regression: closed actual-use results must feed the next bounded cycle once."""
import copy
import hashlib
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import research_cycle as rc
from test_supervisor_profile import ProfileTests, sv


class CompletedOutcomeTests(ProfileTests):
    def setUp(self):
        super().setUp()
        self.ended = '2026-09-19T19:52:53Z'
        self.research_cfg = {'enabled': True, 'enabled_at': self.ended,
                    'continue_from_completed_outcomes': True, 'review_interval_seconds': 7200,
                    'decision_globs': ['control/studies/*/decision.json'],
                    'outcome_globs': ['control/studies/*/implementation-outcome.json'],
                    'budget': {'review_seconds': 1200, 'implementation_seconds': 2100, 'gpu_hours': 2, 'max_trials': 8}}
        sv.save(self.root / 'control/research-cycle-config.json', self.research_cfg)
        self.receipt_path = 'control/reviews/finished/implementation-receipt.json'
        self.receipt = {'cycle_id': 'completed-cycle', 'status': 'completed', 'outcome': 'improved',
                        'summary': 'One scoped recall comparison, navigation untested',
                        'actual_use': 'Both native arms used source-bound recalled images',
                        'artifact_paths': ['control/module.py'], 'validation_paths': ['reports/native.json']}
        sv.save(self.root / self.receipt_path, self.receipt)
        self.parent = {'id': 'completed-cycle', 'status': 'closed', 'implementation_completed_at': self.ended,
                       'implementation_receipt': self.receipt_path, 'outcome': 'improved',
                       'launches': 4, 'max_launches': 2,
                       'resource_reservations': {'gpu_hours': 1.716667, 'native_attempts': 6}}
        self.state = {'version': 1, 'current': self.parent, 'history': [],
                      'findings': [{'id': 'transfer', 'status': 'open', 'problem': 'Navigation transfer untested'}],
                      'last_closed_at': self.ended, 'seen_decisions': [], 'consumed_request': 'old-recovery'}
        sv.save(self.root / 'control/research-cycle-state.json', self.state)
        sv.save(self.root / 'control/research-cycle-request.json', {'event_id': 'old-recovery', 'kind': 'implementation_recovery'})
        sv.save(self.root / 'control/active-review.json', {'review_id': 'finished', 'status': 'completed',
            'research_phase': 'implementation', 'research_cycle_status': 'closed',
            'research_cycle_id': 'completed-cycle', 'ended_at': self.ended,
            'next_review_at': '2026-09-19T20:22:53Z', 'result': {'next_task_kind': 'science'}})

    def test_realistic_closed_recovery_result_wakes_once_without_external_new_experiment(self):
        before = (self.root / self.receipt_path).read_bytes()
        rc.project(self.root, rc.stamp(self.ended) + 7199)
        self.assertIsNone(rc.dispatch(self.root))
        rc.project(self.root, rc.stamp(self.ended) + 7201)
        dispatch = rc.dispatch(self.root)
        self.assertEqual((dispatch['phase'], dispatch['research_effort']), ('review', 'xhigh'))
        state = rc.read(self.root / 'control/research-cycle-state.json')
        self.assertEqual(state['history'][-1], self.parent)
        self.assertEqual(state['current']['launches'], 0)
        self.assertEqual(state['current']['parent_outcome']['receipt']['path'], self.receipt_path)
        self.assertEqual(state['current']['budget']['gpu_hours'], 2)
        self.assertEqual(len(state['consumed_cycle_outcomes']), 1)
        for _ in range(3):
            rc.project(self.root, rc.stamp(self.ended) + 8000)
        self.assertEqual(rc.dispatch(self.root)['cycle_id'], dispatch['cycle_id'])
        self.assertEqual((self.root / self.receipt_path).read_bytes(), before)
        # Even restoring a completed current pointer cannot consume the same result twice.
        state['current'] = copy.deepcopy(self.parent)
        sv.save(self.root / 'control/research-cycle-state.json', state)
        rc.project(self.root, rc.stamp(self.ended) + 9000)
        self.assertIsNone(rc.dispatch(self.root))

    def test_all_outcomes_are_learning_inputs_not_automatic_promotions(self):
        for outcome in ('improved', 'no_gain', 'inconclusive'):
            with self.subTest(outcome=outcome):
                sv.save(self.root / self.receipt_path, {**self.receipt, 'outcome': outcome})
                sv.save(self.root / 'control/research-cycle-state.json', self.state)
                (self.root / rc.KNOWLEDGE_PATH).unlink(missing_ok=True)
                rc.project(self.root, rc.stamp(self.ended) + 7201)
                cycle = rc.read(self.root / 'control/research-cycle-state.json')['current']
                self.assertEqual(cycle['status'], 'pending_review')
                self.assertEqual(cycle['parent_outcome']['reported_outcome'], outcome)
                self.assertNotIn('promotion', cycle)

    def test_failed_attempt_missing_usage_or_resolved_research_cannot_refresh_budget(self):
        variants = [({'status': 'needs_attention'}, None), ({}, 'no_actual_use'), ({}, 'resolved')]
        for parent_patch, condition in variants:
            state = copy.deepcopy(self.state); state['current'].update(parent_patch)
            receipt = dict(self.receipt)
            if condition == 'no_actual_use': receipt['actual_use'] = ''
            if condition == 'resolved': state['findings'][0]['status'] = 'resolved'
            sv.save(self.root / self.receipt_path, receipt)
            sv.save(self.root / 'control/research-cycle-state.json', state)
            (self.root / rc.KNOWLEDGE_PATH).unlink(missing_ok=True)
            rc.project(self.root, rc.stamp(self.ended) + 8000)
            request = rc.dispatch(self.root)
            self.assertTrue(request is None or request.get('blocked'))

    def test_changed_receipt_is_reported_and_not_replayed(self):
        rc.project(self.root, rc.stamp(self.ended) + 1)
        sv.save(self.root / self.receipt_path, {**self.receipt, 'summary': 'changed'})
        report = rc.project(self.root, rc.stamp(self.ended) + 7201)
        self.assertIn('changed', report['completed_outcome_issue'])
        self.assertIsNone(rc.dispatch(self.root))

    def test_outcome_adapter_prefers_measured_recall_result_over_copied_proposal(self):
        sv.save(self.root / 'control/studies/recall/decision.json', {'cycle_id': 'completed-cycle', 'selected_mechanism': 'proposal'})
        sv.save(self.root / 'control/studies/recall/implementation-outcome.json', {
            'status': 'completed', 'outcome': 'improved',
            'utility': {'scope': 'One DeepSeek guided recall pair', 'scores': {'reference': {'total': 2}, 'candidate': {'total': 4}},
                        'navigation_gain': 'not_tested', 'raw_answer': 'NEVER COPY'}})
        result = rc.decisions(self.root, self.research_cfg)
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]['source_kind'], 'implementation_outcome')
        self.assertEqual(result[0]['utility']['scores']['candidate']['total'], 4)
        self.assertNotIn('raw_answer', result[0]['utility'])
        self.assertIsNone(result[0]['qualified_comparison'])
        self.assertFalse(result[0]['gain_established'])

    def test_supervisor_dispatches_new_review_before_closed_cycle_idle_guard(self):
        with patch.object(sv, 'review') as review:
            sv.tick()
        self.assertEqual(review.call_args.args[1:3], ('science', 'xhigh'))
        self.assertEqual(review.call_args.kwargs['research_work']['phase'], 'review')


if __name__ == '__main__':
    unittest.main()
