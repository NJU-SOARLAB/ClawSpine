"""Research scheduling regression tests; no real model/GPU/network calls."""
import hashlib
import importlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import research_cycle as rc
import operations_recovery as ops
from test_supervisor_profile import ProfileTests, sv, SID


class SourcePathTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='holdout-source-path-test-')
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / 'run'
        self.public = self.root / 'reports/measured.json'
        self.public.parent.mkdir(parents=True)
        self.public.write_text('{"synthetic": true}\n')

    def assert_rejected_without_read(self, value, message=None):
        with patch.object(Path, 'read_bytes', side_effect=AssertionError('Rejected evidence was read')):
            with self.assertRaisesRegex(ValueError, message or '.'):
                rc.evidence_refs(self.root, [value])

    def test_public_files_and_public_symlinks_are_hash_bound(self):
        (self.root / 'alias.json').symlink_to('reports/measured.json')
        (self.root / 'public-reports').symlink_to('reports', target_is_directory=True)
        values = ['reports/measured.json', './reports/measured.json',
                  'reports/../reports/measured.json', 'alias.json', 'public-reports/measured.json']
        digest = hashlib.sha256(self.public.read_bytes()).hexdigest()
        self.assertEqual(rc.evidence_refs(self.root, values),
                         [{'path': value, 'sha256': digest} for value in values])
        for value in values:
            self.assertEqual(rc.source_path(self.root, value), self.public)

    def test_lexical_private_and_holdout_paths_remain_rejected(self):
        for directory in ('private', 'PRIVATE', 'holdout', 'evaluation-HoldOut-set'):
            parent = self.root / directory
            parent.mkdir()
            (parent / 'measured.json').symlink_to(self.public)
            for value in (f'{directory}/measured.json', f'{directory}/../reports/measured.json'):
                with self.subTest(value=value):
                    self.assert_rejected_without_read(value, 'private/holdout')
        (self.root / 'reports/public-HOLDOUT-summary.json').symlink_to(self.public)
        self.assert_rejected_without_read('reports/public-HOLDOUT-summary.json', 'private/holdout')

    def test_public_aliases_to_private_and_holdout_targets_are_rejected(self):
        for i, directory in enumerate(('private', 'PRIVATE', 'holdout', 'evaluation-HoldOut-set')):
            target = self.root / directory / 'synthetic.json'
            target.parent.mkdir()
            target.write_text('{}')
            (self.root / f'alias-{i}.json').symlink_to(target)
            (self.root / f'alias-dir-{i}').symlink_to(target.parent, target_is_directory=True)
            (self.root / f'chain-{i}.json').symlink_to(f'alias-{i}.json')
            for value in (f'alias-{i}.json', f'alias-dir-{i}/synthetic.json', f'chain-{i}.json'):
                with self.subTest(value=value):
                    self.assert_rejected_without_read(value, 'private/holdout')
        target = self.root / 'reports/public-HOLDOUT-summary.json'
        target.write_text('{}')
        (self.root / 'summary.json').symlink_to(target)
        self.assert_rejected_without_read('summary.json', 'private/holdout')

    def test_relative_absolute_and_symlink_escapes_are_rejected(self):
        outside = self.root.parent / 'run-other/measured.json'
        outside.parent.mkdir()
        outside.write_text('{}')
        (self.root / 'outside.json').symlink_to(outside)
        (self.root / 'outside-dir').symlink_to(outside.parent, target_is_directory=True)
        (self.root / 'chain.json').symlink_to('outside.json')
        for value in ('../run-other/measured.json', 'reports/../../run-other/measured.json',
                      str(self.public), str(outside), 'outside.json',
                      'outside-dir/measured.json', 'chain.json'):
            with self.subTest(value=value):
                self.assert_rejected_without_read(value)

    def test_missing_nonfile_and_unresolvable_sources_are_rejected(self):
        (self.root / 'dangling.json').symlink_to('missing.json')
        (self.root / 'loop.json').symlink_to('loop.json')
        for value in (None, 1, '', 'reports', 'missing.json', 'dangling.json', 'loop.json'):
            with self.subTest(value=value):
                self.assert_rejected_without_read(value)


class ResearchTests(ProfileTests):
    def setUp(self):
        super().setUp()
        self.config = {
            'enabled': True, 'enabled_at': '2026-09-19T00:00:00Z',
            'decision_globs': ['control/experiments/*/decision.json'], 'max_decisions': 12,
            'review_interval_seconds': 7200, 'no_gain_cohorts': 3,
            'max_launches_per_cycle': 2,
            'budget': {'review_seconds': 1200, 'implementation_seconds': 2100, 'gpu_hours': 2, 'max_trials': 8},
            'objective': 'Improve self-evolution information gain across domains',
        }
        sv.save(self.root / 'control/research-cycle-config.json', self.config)
        strategy = self.root / rc.STRATEGY_PATH
        strategy.parent.mkdir(parents=True, exist_ok=True)
        strategy.write_text((Path(__file__).resolve().parents[2] / rc.STRATEGY_PATH).read_text())
        self.evidence = self.root / 'reports/measured.json'
        sv.save(self.evidence, {'observed': True})

    def request(self):
        sv.save(self.root / 'control/research-cycle-request.json', {'event_id': 'user-cycle', 'reason': 'Systematic review then improvement'})
        rc.project(self.root)
        return rc.dispatch(self.root)

    def decision(self):
        return {'cycle_id': 'user-cycle', 'selected_mechanism': 'retained failure taxonomy',
                'evidence_paths': ['reports/measured.json'], 'implementation_budget_gpu_hours': 0,
                'implementation_budget_trials': 0, 'alternatives': [{'mechanism': str(i)} for i in range(3)],
                'findings': [{'id': 'retention', 'status': 'selected', 'problem': 'Evidence forgotten',
                              'evidence_paths': ['reports/measured.json'], 'next_validation': 'Real packet consumption'}]}

    def test_science_request_survives_manual_work_and_precedes_automatic(self):
        sv.save(self.root / 'control/active-review.json', {'status': 'completed', 'review_id': 'old',
                'ended_at': '2026-09-19T01:00:00Z', 'result': {'next_task_kind': 'science'}})
        sv.save(self.root / 'control/review-request.json', {'event_id': 'manual', 'reason': 'User work', 'task_kind': 'repair'})
        ops.queue(self.root, {'event_id': 'routine-event', 'created_at': '2020', 'task_kind': 'development'})
        with patch.object(sv, 'review') as review:
            sv.tick()
        self.assertEqual(review.call_args.args[1], 'repair')
        # The manual result can replace active-review; it cannot erase the scientific obligation.
        sv.save(self.root / 'control/active-review.json', {'status': 'completed', 'result': {'next_task_kind': 'development'}})
        with patch.object(sv, 'review') as review:
            sv.tick()
        self.assertEqual(review.call_args.args[1:3], ('science', 'xhigh'))
        self.assertEqual(ops.next_automatic(self.root)['event_id'], 'routine-event')

    def test_stagnation_counts_qualified_cohorts_not_native_activity(self):
        for i in range(3):
            sv.save(self.root / f'control/experiments/e{i}/decision.json', {
                'at': '2026-09-19T00:10:00Z', 'qualified_pair': True,
                'rows': [{'success': 0, 'qualified': True}], 'promotion': False})
        rc.project(self.root, rc.stamp('2026-09-19T00:11:00Z'))
        self.assertEqual(rc.dispatch(self.root)['phase'], 'review')

    def test_invalid_or_unchanged_evidence_does_not_trigger_paid_review(self):
        for i in range(4):
            sv.save(self.root / f'control/experiments/e{i}/decision.json', {'qualified_pair': False, 'rows': [{'success': 0}]})
        for _ in range(3):
            rc.project(self.root)
        self.assertIsNone(rc.dispatch(self.root))

    def test_closed_cycle_does_not_fall_through_into_paid_scheduled_polling(self):
        sv.save(self.root / 'control/active-review.json', {'status': 'completed',
                'research_phase': 'implementation', 'research_cycle_status': 'closed',
                'research_cycle_id': 'done', 'next_review_at': '2020-01-01T00:00:00Z',
                'ended_at': '2026-09-20T00:00:00Z',
                'result': {'next_task_kind': 'science'}})
        ops.queue(self.root, {'event_id': 'backlog', 'created_at': '2026-09-19T00:00:00Z', 'task_kind': 'development'})
        with patch.object(sv, 'review') as review:
            sv.tick(); review.assert_not_called()
        # The completed cycle cannot suppress genuinely new explicit work.
        sv.save(self.root / 'control/review-request.json', {'event_id': 'new-user', 'task_kind': 'repair', 'reason': 'New issue'})
        with patch.object(sv, 'review') as review:
            sv.tick()
        self.assertEqual(review.call_args.args[1], 'repair')

    def test_fresh_automatic_event_can_wake_after_closed_cycle_without_consuming_backlog(self):
        ops.queue(self.root, {'event_id': 'old-event', 'created_at': '2026-09-19T00:00:00Z'})
        ops.queue(self.root, {'event_id': 'new-event', 'created_at': '2026-09-21T00:00:00Z'})
        self.assertEqual(ops.next_automatic(self.root,created_after='2026-09-20T00:00:00Z')['event_id'],'new-event')
        self.assertEqual(ops.next_automatic(self.root)['event_id'],'old-event')

    def test_durable_claim_rejects_duplicate_and_does_not_retry_crash(self):
        request = self.request()
        rc.claim(self.root, request, 'real-review')
        with self.assertRaises(ValueError):
            rc.claim(self.root, request, 'duplicate')
        sv.save(self.root / 'control/active-review.json', {'review_id': 'real-review', 'status': 'failed'})
        rc.project(self.root)
        self.assertTrue(rc.dispatch(self.root)['blocked'])
        self.assertEqual(rc.dispatch(self.root)['status'], 'needs_attention')

    def test_decision_then_actual_artifacts_close_cycle_without_repeating_same_evidence(self):
        request = self.request(); work = self.root / 'control/reviews/test'; work.mkdir(parents=True)
        rc.claim(self.root, request, 'review')
        state = rc.finish(self.root, request, {'review_id': 'review', 'status': 'completed',
                          'result': {'research_decision': self.decision()}}, work)
        self.assertEqual(state['status'], 'pending_implementation')
        request = rc.dispatch(self.root)
        self.assertEqual(request['task_kind'], 'development')
        rc.claim(self.root, request, 'implementation')
        result = {'cycle_id': 'user-cycle', 'status': 'completed', 'outcome': 'no_gain',
                  'summary': 'Real no-gain retained', 'artifact_paths': ['reports/measured.json'],
                  'validation_paths': ['reports/measured.json'], 'finding_updates': []}
        final = rc.finish(self.root, request, {'review_id': 'implementation', 'status': 'completed',
                          'result': {'implementation_result': result}}, work)
        self.assertEqual(final['status'], 'closed')
        self.assertEqual(final['launches'], 2)
        for _ in range(3):
            rc.project(self.root)
        self.assertIsNone(rc.dispatch(self.root))
        self.assertEqual(rc.read(self.root / 'control/research-cycle-state.json')['findings'][0]['status'], 'selected')

    def test_implementation_packet_compacts_duplicate_inventories_not_science(self):
        request = self.request()
        work = self.root / 'control/reviews/projection'
        work.mkdir(parents=True)
        rc.claim(self.root, request, 'review')
        decision = self.decision()
        decision['selected_mechanism'] = 'accepted mechanism ' * 50
        decision['stop_rule'] = 'unchanged stop criterion ' * 40
        rc.finish(self.root, request, {'review_id': 'review', 'status': 'completed',
                  'result': {'research_decision': decision}}, work)
        knowledge = {'version': 1, 'cycles': {'previous': {
            'cycle_id': 'previous', 'outcome': 'no_gain',
            'sources': {'implementation_receipt': {'path': 'reports/measured.json'}},
            'summary': 'Counterevidence remains visible',
            'artifact_paths': ['reports/' + 'a' * 6000],
            'validation_paths': ['reports/' + 'b' * 6000],
            'implementation_attempts': [{'failure': 'c' * 6000}],
            'findings': [{'id': 'f', 'status': 'open', 'resolution': 'No gain',
                         'next_validation': 'Discriminate competing explanation',
                         'evidence_paths': ['reports/measured.json']}],
        }}}
        before = json.dumps(knowledge, sort_keys=True)
        selected_request = rc.dispatch(self.root)
        with patch.object(rc, 'research_knowledge', return_value=knowledge):
            packet = rc.packet(self.root, selected_request)
        self.assertLessEqual(rc.packet_characters(packet), 18000)
        self.assertNotIn('selected_mechanism', packet['cycle'])
        self.assertEqual(packet['selected_decision']['selected_mechanism'], decision['selected_mechanism'])
        self.assertEqual(packet['selected_decision']['stop_rule'], decision['stop_rule'])
        prior = packet['research_knowledge']['recent_cycles'][0]
        self.assertEqual(prior['findings'][0]['next_validation'], 'Discriminate competing explanation')
        self.assertEqual(prior['outcome'], 'no_gain')
        self.assertNotIn('artifact_paths', prior)
        self.assertNotIn('implementation_attempts', prior)
        self.assertEqual(json.dumps(knowledge, sort_keys=True), before)
        self.assertEqual(rc.read(work / 'accepted-research-decision.json'), decision)
        # Essential scientific content still cannot bypass the packet bound.
        knowledge['cycles']['previous']['summary'] = 'x' * 19000
        with patch.object(rc, 'research_knowledge', return_value=knowledge):
            with self.assertRaisesRegex(ValueError, 'Research packet exceeds budget'):
                rc.packet(self.root, selected_request)

    def test_missing_actual_artifact_and_overbudget_decision_never_close(self):
        request = self.request(); work = self.root / 'control/reviews/test'; work.mkdir(parents=True)
        rc.claim(self.root, request, 'review')
        d = self.decision(); d['implementation_budget_gpu_hours'] = 200
        final = rc.finish(self.root, request, {'review_id': 'review', 'status': 'completed',
                          'result': {'research_decision': d}}, work)
        self.assertEqual(final['status'], 'needs_attention')
        with self.assertRaises(ValueError):
            rc.evidence_refs(self.root, ['reports/missing.json'])
        with self.assertRaises(ValueError):
            rc.evidence_refs(self.root, ['../outside'])

    def test_packet_is_bounded_and_does_not_copy_private_transcript_or_bulk_report(self):
        request = self.request()
        sv.save(self.root / 'reports/report_snapshot.json', {'unrelated_private_blob': 'x' * 100000})
        rc.claim(self.root, request, 'review')
        packet = rc.packet(self.root, request)
        self.assertNotIn('unrelated_private_blob', json.dumps(packet))
        self.assertLess(len(json.dumps(packet)), 18000)
        self.assertIn('THREE', rc.prompt(self.root, request))
        self.assertIn('ZERO new GPU', rc.prompt(self.root, request))

    def test_large_review_is_referenced_without_duplicating_alternatives_and_is_hash_bound(self):
        request = self.request(); work = self.root / 'control/reviews/test'; work.mkdir(parents=True)
        rc.claim(self.root, request, 'review')
        d = self.decision(); d['alternatives'] = [{'mechanism': str(i), 'discussion': 'x' * 9000} for i in range(3)]
        rc.finish(self.root, request, {'review_id': 'review', 'status': 'completed', 'result': {'research_decision': d}}, work)
        packet = rc.packet(self.root, rc.dispatch(self.root))
        self.assertLess(len(json.dumps(packet)), 18000)
        self.assertNotIn('discussion', json.dumps(packet))
        path = self.root / packet['selected_decision']['path']
        path.write_text('{}')
        with self.assertRaises(ValueError):
            rc.packet(self.root, rc.dispatch(self.root))

    def close_rejected(self):
        request = self.request()
        work = self.root / 'control/reviews/negative'; work.mkdir(parents=True)
        diagnostic = 'control/research-tools/replay.py'
        helper = self.root / diagnostic; helper.parent.mkdir(parents=True)
        helper.write_text('# reusable development replay\n')
        d = self.decision()
        d['implementation_scope'] = 'DeepSeek DEV task only; Qwen unrun'
        rc.claim(self.root, request, 'review')
        rc.finish(self.root, request, {'review_id': 'review', 'status': 'completed',
                  'result': {'research_decision': d}}, work)
        request = rc.dispatch(self.root)
        rc.claim(self.root, request, 'implementation')
        result = {'cycle_id': 'user-cycle', 'status': 'completed', 'outcome': 'no_gain',
                  'summary': 'Rejected bundle; experimental component remains for research',
                  'measured_change': 'Pipeline replay works; task success/SPL unchanged',
                  'actual_use': 'Candidate used in retained replay',
                  'artifact_paths': [diagnostic], 'validation_paths': ['reports/measured.json'],
                  'finding_updates': [{'id': 'retention', 'status': 'rejected',
                      'explanation': 'No task gain; next distinguish perception from retrieval',
                      'evidence_paths': ['reports/measured.json', diagnostic]}]}
        rc.finish(self.root, request, {'review_id': 'implementation', 'status': 'completed',
                  'result': {'implementation_result': result}}, work)
        return work

    def test_rejected_knowledge_survives_restart_new_cycle_and_history_eviction(self):
        work = self.close_rejected()
        receipt_before = (work / 'implementation-receipt.json').read_bytes()
        accepted = self.root / 'control/accepted-default.json'
        accepted.write_text('{"candidate":"stable"}')
        importlib.reload(rc)  # No in-memory history required in a fresh session.
        strategy = self.root / rc.STRATEGY_PATH
        strategy.write_text(strategy.read_text() + '\nRevised aim: use replay.\n')
        for _ in range(3):
            rc.project(self.root)
        self.assertIsNone(rc.dispatch(self.root))
        sv.save(self.root / 'control/research-cycle-request.json', {'event_id': 'next', 'reason': 'New evidence'})
        rc.project(self.root)
        state = rc.read(self.root / 'control/research-cycle-state.json')
        state['history'] = []  # Simulate subsequent expiry of the rolling history.
        state['findings'] = []
        sv.save(self.root / 'control/research-cycle-state.json', state)
        packet = rc.packet(self.root, rc.dispatch(self.root))
        prior = packet['research_knowledge']['recent_cycles'][0]
        self.assertEqual(prior['cycle_id'], 'user-cycle')
        self.assertEqual(prior['outcome'], 'no_gain')
        self.assertEqual(prior['affected_scope'], 'DeepSeek DEV task only; Qwen unrun')
        self.assertIn('control/research-tools/replay.py', prior['artifact_paths'])
        self.assertEqual(prior['findings'][0]['status'], 'rejected')
        self.assertIn('next distinguish', prior['findings'][0]['resolution'])
        self.assertEqual((work / 'implementation-receipt.json').read_bytes(), receipt_before)
        self.assertEqual(accepted.read_text(), '{"candidate":"stable"}')
        self.assertIn('failed bundle cannot become a routine parent', rc.prompt(self.root, rc.dispatch(self.root)))

    def test_closed_legacy_cycle_migrates_before_current_replacement_without_receipt_rescan(self):
        work = self.close_rejected()
        (self.root / rc.KNOWLEDGE_PATH).unlink()  # Pre-extension state with a closed current.
        state_before = (self.root / 'control/research-cycle-state.json').read_bytes()
        packet = rc.packet(self.root, {'phase': 'review'})
        self.assertEqual(packet['research_knowledge']['total_closed_cycles'], 1)
        self.assertEqual((self.root / 'control/research-cycle-state.json').read_bytes(), state_before)
        self.assertFalse((self.root / rc.KNOWLEDGE_PATH).exists())  # Read-only preview.
        state = json.loads(state_before)
        state['history'] = [{**state['current'], 'id': 'earlier-closed'}]
        sv.save(self.root / 'control/research-cycle-state.json', state)
        sv.save(self.root / 'control/research-cycle-request.json', {'event_id': 'new', 'reason': 'Explicit'})
        rc.project(self.root)
        self.assertEqual(rc.read(self.root / 'control/research-cycle-state.json')['current']['id'], 'new')
        original_read = rc.read
        def no_receipt_read(path, *args):
            self.assertNotEqual(path, work / 'implementation-receipt.json')
            self.assertNotEqual(path, work / 'accepted-research-decision.json')
            return original_read(path, *args)
        with patch.object(rc, 'read', side_effect=no_receipt_read):
            rc.project(self.root)
            packet = rc.packet(self.root, rc.dispatch(self.root))
        self.assertEqual(packet['research_knowledge']['recent_cycles'][0]['outcome'], 'no_gain')
        self.assertEqual({c['cycle_id'] for c in packet['research_knowledge']['recent_cycles']},
                         {'earlier-closed', 'user-cycle'})

    def test_strategy_consumed_in_both_phases_and_updates_do_not_trigger_work(self):
        request = self.request()
        for phase in ('review', 'implementation'):
            request['phase'] = phase
            packet = rc.packet(self.root, request)
            self.assertEqual(packet['research_strategy']['text'], (self.root / rc.STRATEGY_PATH).read_text())
            self.assertIn('research_strategy', rc.prompt(self.root, request))
            self.assertIn('Debug GT is outer-only', rc.prompt(self.root, request))
        request['phase'] = 'review'
        prompt = rc.prompt(self.root, request)
        for concept in ('earliest consequential failure', 'observation/state actually available',
                        'competing causal explanation', 'cheapest discriminating test',
                        'predicted contrasting outcomes', 'Coherent executable modules/algorithms'):
            self.assertIn(concept, prompt)
        strategy = self.root / rc.STRATEGY_PATH
        strategy.write_text('Revised strategy: prefer informative replay.\n')
        self.assertIn('Revised strategy', rc.packet(self.root, request)['research_strategy']['text'])
        strategy.write_text('x' * 3501)
        with self.assertRaisesRegex(ValueError, 'strategy'):
            rc.packet(self.root, request)

    def test_realistic_history_findings_and_receipts_fit_packet_bound(self):
        self.close_rejected()
        index = rc.read(self.root / rc.KNOWLEDGE_PATH)
        template = index['cycles']['user-cycle']
        for i in range(30):
            index['cycles'][f'old-{i}'] = {**template, 'cycle_id': f'old-{i}'}
        sv.save(self.root / rc.KNOWLEDGE_PATH, index)
        state = rc.read(self.root / 'control/research-cycle-state.json')
        state['findings'] = [{'id': f'f{i}', 'status': 'open', 'problem': 'p' * 2500,
            'next_validation': 'v' * 2500, 'resolution': 'r' * 2500,
            'evidence_paths': ['reports/measured.json'] * 12} for i in range(50)]
        sv.save(self.root / 'control/research-cycle-state.json', state)
        for i in range(12):
            sv.save(self.root / f'control/experiments/e{i}/decision.json', {
                'qualified_pair': True, 'summary': 's' * 1200,
                'rows': [{'condition': 'candidate', 'success': 0, 'qualified': True}] * 16})
        packet = rc.packet(self.root, {'phase': 'review'})
        self.assertLessEqual(len(json.dumps(packet, ensure_ascii=False)), 18000)
        emitted = self.root / 'emitted-packet.json'
        sv.save(emitted, packet)
        self.assertEqual(len(emitted.read_text()), rc.packet_characters(packet))
        self.assertLessEqual(len(emitted.read_text()), 18000)
        self.assertEqual(packet['research_knowledge']['total_closed_cycles'], 31)
        self.assertGreater(len(packet['research_knowledge']['recent_cycles']), 0)
        self.assertIn('research_strategy', packet)
        self.assertEqual(len(rc.read(self.root / rc.KNOWLEDGE_PATH)['cycles']), 31)

    def test_obsolete_closed_incident_is_disposed_without_wake_or_history_rewrite(self):
        sv.save(self.root / 'control/operations-incidents.json', {'incidents': {'old': {'status': 'RESOLVED'}}, 'history': []})
        event = {'event_id': 'old-event', 'source': 'operations-recovery', 'incident_id': 'old', 'kind': 'bounded-diagnosis'}
        ops.queue(self.root, event)
        self.assertIsNone(ops.next_automatic(self.root))
        self.assertEqual(sv.read(self.root / 'control/automatic-review-requests/old-event.json'), event)
        state = sv.read(self.root / 'control/automatic-review-consumed.json')
        self.assertEqual(state['dispositions']['old-event']['status'], 'obsolete_closed_incident')

    def test_real_supervisor_seam_uses_xhigh_same_sid_custom_schema_and_hard_cap(self):
        request = self.request(); original = subprocess.Popen; launches = []
        def fake(args, **kwargs):
            launches.append(args)
            out = args[args.index('-o') + 1]
            result = {'summary': 'Direction selected', 'next_task_kind': 'development',
                      'next_actions': ['Implement selected mechanism'], 'evidence_paths': ['reports/measured.json'],
                      'research_decision': self.decision()}
            events = [{'type': 'thread.started', 'thread_id': SID}, {'type': 'turn.completed', 'usage': {'input_tokens': 1, 'output_tokens': 1}}]
            command = 'import json,sys;sys.stdin.read();open(' + repr(out) + ',"w").write(' + repr(json.dumps(result)) + ');events=' + repr(events) + ';[print(json.dumps(e),flush=True) for e in events]'
            return original([sys.executable, '-c', command], **kwargs)
        with patch.object(sv.subprocess, 'Popen', side_effect=fake):
            state = sv.review('systematic', 'science', 'xhigh', research_work=request)
        self.assertEqual(state['status'], 'completed')
        self.assertEqual(state['research_cycle_status'], 'pending_implementation')
        self.assertIn('model_reasoning_effort="xhigh"', launches[0])
        self.assertEqual(launches[0][-3:], ['resume', SID, '-'])
        self.assertTrue(launches[0][launches[0].index('--output-schema') + 1].endswith('research-review-schema.json'))
        prompt = (self.root / 'control/reviews' / state['review_id'] / 'prompt.txt').read_text()
        self.assertIn('1200 seconds', prompt)
        self.assertIn('research_strategy and research_knowledge', prompt)
        packet = sv.read(self.root / 'control/reviews' / state['review_id'] / 'research-packet.json')
        self.assertIn('coherent modules/algorithms', packet['research_strategy']['text'])
        self.assertNotIn('Operations bounded-diagnosis', prompt)

    def test_supervisor_implementation_packet_closes_then_restart_consumes_negative_result(self):
        request = self.request()
        work = self.root / 'control/reviews/research'; work.mkdir(parents=True)
        rc.claim(self.root, request, 'research')
        rc.finish(self.root, request, {'review_id': 'research', 'status': 'completed',
                  'result': {'research_decision': self.decision()}}, work)
        request = rc.dispatch(self.root)
        original = subprocess.Popen
        def fake(args, **kwargs):
            result = {'summary': 'No gain', 'next_task_kind': 'science',
                'evidence_paths': ['reports/measured.json'], 'next_actions': [],
                'implementation_result': {'cycle_id': 'user-cycle', 'status': 'completed',
                    'outcome': 'no_gain', 'summary': 'Rejected ineffective retrieval',
                    'measured_change': 'Engineering passed; task unchanged',
                    'artifact_paths': ['reports/measured.json'],
                    'validation_paths': ['reports/measured.json'],
                    'finding_updates': [{'id': 'retention', 'status': 'rejected',
                        'explanation': 'Information available but unused; test selection next',
                        'evidence_paths': ['reports/measured.json']}]}}
            command = ('import json,sys;sys.stdin.read();open(' + repr(args[args.index('-o') + 1]) +
                       ',"w").write(' + repr(json.dumps(result)) + ');' +
                       'print(json.dumps({"type":"turn.completed"}),flush=True)')
            return original([sys.executable, '-c', command], **kwargs)
        with patch.object(sv.subprocess, 'Popen', side_effect=fake):
            finished = sv.review('implementation', 'development', research_work=request)
        self.assertEqual(finished['research_cycle_status'], 'closed')
        review_dir = self.root / 'control/reviews' / finished['review_id']
        packet = sv.read(review_dir / 'research-packet.json')
        self.assertLessEqual(len((review_dir / 'research-packet.json').read_text()), 18000)
        self.assertIn('text', packet['research_strategy'])
        self.assertIn('finding_updates.explanation', (review_dir / 'prompt.txt').read_text())
        importlib.reload(rc)
        with patch.object(sv, 'review') as paid:
            sv.tick(); paid.assert_not_called()
        sv.save(self.root / 'control/research-cycle-request.json', {'event_id': 'new-evidence', 'reason': 'Explicit'})
        rc.project(self.root)
        later = rc.packet(self.root, rc.dispatch(self.root))
        self.assertEqual(later['research_knowledge']['recent_cycles'][0]['outcome'], 'no_gain')
        self.assertIn('test selection next', json.dumps(later))


    def incomplete_recovery_fixture(self):
        request = self.request()
        work = self.root / 'control/reviews/first'; work.mkdir(parents=True)
        rc.claim(self.root, request, 'review')
        decision = {**self.decision(), 'implementation_budget_gpu_hours': 1, 'implementation_budget_trials': 2}
        rc.finish(self.root, request, {'review_id': 'review', 'status': 'completed',
                  'result': {'research_decision': decision}}, work)
        request = rc.dispatch(self.root)
        rc.claim(self.root, request, 'first')
        result = {'cycle_id': 'user-cycle', 'status': 'needs_more_work', 'outcome': 'inconclusive',
                  'summary': 'Bootstrap failed before native use; staging repaired',
                  'artifact_paths': ['reports/measured.json'], 'validation_paths': ['reports/measured.json'],
                  'finding_updates': [{'id': 'retention', 'status': 'open',
                      'explanation': 'Native use remains unvalidated; next validate repaired staging',
                      'evidence_paths': ['reports/measured.json']}]}
        rc.finish(self.root, request, {'review_id': 'first', 'status': 'completed',
                  'result': {'implementation_result': result}}, work)
        self.incomplete_result = result
        self.parent = rc.read(self.root / 'control/research-cycle-state.json')['current']
        (self.root / 'reports/repaired.py').write_text('changed staging')
        refs = rc.evidence_refs(self.root, ['reports/measured.json'])
        return {'event_id': 'recovery-1', 'kind': 'implementation_recovery', 'cycle_id': 'user-cycle',
            'created_at': rc.utc(), 'parent_review_id': 'first', 'decision_sha256': self.parent['decision_sha256'],
            'original_deadline': '2099-01-01T00:00:00Z',
            'failure': {'kind': 'bootstrap', 'cause_id': 'NAS_MKNOD', 'evidence': refs},
            'scope': 'Validate changed staging only; prospectively override internal zero-retry sentence',
            'previous_artifact': refs[0], 'repair_artifact': rc.evidence_refs(self.root, ['reports/repaired.py'])[0],
            'software_checks': refs, 'software_check_result': 'passed', 'accounting_evidence': refs,
            'prior_resources': {'gpu_hours': 780 / 3600, 'native_attempts': 2,
                                'outer_cli_turns': 2, 'completed_trials': 0, 'scored_trials': 0},
            'remaining_budget': {'gpu_hours': 2 - 780 / 3600, 'native_attempts': 6},
            'allowance': {'gpu_hours': 1, 'native_attempts': 2, 'implementation_seconds': 2100, 'max_concurrent_gpus': 2}}

    def publish_recovery_fixture(self, value):
        sv.save(self.root / 'control/research-cycle-request.json', value)
        return rc.project(self.root)

    def test_recovery_preserves_parent_and_incomplete_findings_and_same_primary_dispatch(self):
        value = self.incomplete_recovery_fixture()
        parent_bytes = (self.root / self.parent['implementation_receipt']).read_bytes()
        self.publish_recovery_fixture(value)
        request = rc.dispatch(self.root)
        self.assertEqual(request['phase'], 'implementation')
        with patch.object(sv, 'review') as paid:
            sv.tick()
        self.assertEqual(paid.call_args.args[1], 'development')
        self.assertEqual(paid.call_args.kwargs['research_work'], request)
        original = subprocess.Popen; calls = []
        def fake(args, **kwargs):
            calls.append(args)
            result = {'summary': 'Native still incomplete', 'next_task_kind': 'development',
                      'implementation_result': self.incomplete_result}
            script = ('import sys;sys.stdin.read();open(' + repr(args[args.index('-o') + 1]) +
                      ',"w").write(' + repr(json.dumps(result)) + ')')
            return original([sys.executable, '-c', script], **kwargs)
        with patch.object(sv.subprocess, 'Popen', side_effect=fake):
            done = sv.review('recovery', request['task_kind'], request['research_effort'], research_work=request)
        self.assertEqual(done['research_cycle_status'], 'needs_attention')
        self.assertEqual(calls[0][-3:], ['resume', SID, '-'])
        self.assertIn('model_reasoning_effort="high"', calls[0])
        self.assertEqual(calls[0][calls[0].index('-m') + 1], 'gpt-6-astra')
        state = rc.read(self.root / 'control/research-cycle-state.json')
        cycle = state['current']
        self.assertEqual((cycle['launches'], cycle['max_launches']), (3, 2))
        self.assertEqual(cycle['budget'], self.parent['budget'])
        self.assertEqual(cycle['recoveries'][0]['parent'], self.parent)
        self.assertEqual(cycle['decision_sha256'], self.parent['decision_sha256'])
        self.assertEqual(cycle['selected_mechanism'], self.parent['selected_mechanism'])
        self.assertEqual(len(cycle['implementation_attempts']), 2)
        self.assertEqual(state['findings'][0]['status'], 'open')
        self.assertIn('unvalidated', state['findings'][0]['resolution'])
        self.assertEqual((self.root / self.parent['implementation_receipt']).read_bytes(), parent_bytes)
        packet = rc.read(self.root / 'control/reviews' / done['review_id'] / 'research-packet.json')
        self.assertEqual(packet['cycle']['budget']['gpu_hours'], 1)
        self.assertLessEqual(rc.packet_characters(packet), 18000)
        with patch.object(sv, 'review') as paid:
            sv.tick(); sv.tick(); paid.assert_not_called()

    def test_recovery_rejects_unchanged_missing_stale_and_expanded_requests(self):
        original = self.incomplete_recovery_fixture()
        changes = [
            {'repair_artifact': original['previous_artifact']}, {'software_checks': []},
            {'software_check_result': 'failed'}, {'parent_review_id': 'other'},
            {'created_at': '2000-01-01T00:00:00Z'}, {'decision_sha256': 'wrong'},
            {'failure': {**original['failure'], 'kind': 'semantic_no_gain'}},
            {'prior_resources': {**original['prior_resources'], 'gpu_hours': None}},
            {'prior_resources': {**original['prior_resources'], 'outer_cli_turns': 0}},
            {'remaining_budget': {'gpu_hours': 2, 'native_attempts': 8}},
            {'allowance': {**original['allowance'], 'gpu_hours': 1.1}},
            {'allowance': {**original['allowance'], 'native_attempts': 3}},
            {'allowance': {**original['allowance'], 'implementation_seconds': 2101}},
            {'allowance': {**original['allowance'], 'max_concurrent_gpus': 3}},
            {'allowance': {**original['allowance'], 'gpu_hours': float('nan')}},
        ]
        for change in changes:
            with self.subTest(change=change):
                self.publish_recovery_fixture({**original, **change})
                self.assertTrue(rc.dispatch(self.root)['blocked'])
                state = rc.read(self.root / 'control/research-cycle-state.json')
                self.assertEqual(state['current'], self.parent)
                self.assertIn('recovery_rejection', state)
        self.publish_recovery_fixture(original)
        self.assertNotIn('blocked', rc.dispatch(self.root))

    def closed_recovery_fixture(self):
        sv.save(self.root / 'control/experiments/original/decision.json', {
            'at': rc.utc(), 'qualified_pair': True, 'promotion': False})
        value = self.incomplete_recovery_fixture()
        self.publish_recovery_fixture(value)
        request = rc.dispatch(self.root)
        rc.claim(self.root, request, 'recovered')
        work = self.root / 'control/reviews/recovered'; work.mkdir(parents=True)
        rc.finish(self.root, request, {'review_id': 'recovered', 'status': 'completed',
            'result': {'implementation_result': {**self.incomplete_result,
                'status': 'completed', 'outcome': 'no_gain'}}}, work)
        state = rc.read(self.root / 'control/research-cycle-state.json')
        self.assertEqual(state['current']['status'], 'closed')
        self.assertEqual(state['consumed_request'], value['event_id'])
        sv.save(self.root / 'control/active-review.json', {'review_id': 'recovered',
            'status': 'completed', 'research_phase': 'implementation',
            'research_cycle_status': 'closed', 'research_cycle_id': 'user-cycle',
            'ended_at': state['last_closed_at'], 'next_review_at': '2020-01-01T00:00:00Z',
            'result': {'next_task_kind': 'science'}})
        return state

    def assert_consumed_recovery_allows_new_evidence(self, count, elapsed):
        state = self.closed_recovery_fixture()
        current = rc.stamp(state['last_closed_at']) + elapsed
        request_bytes = (self.root / 'control/research-cycle-request.json').read_bytes()
        for _ in range(3):
            rc.project(self.root, current)
            self.assertIsNone(rc.dispatch(self.root))
        with patch.object(sv, 'review') as paid:
            sv.tick(); paid.assert_not_called()
        for i in range(count):
            sv.save(self.root / f'control/experiments/fresh{i}/decision.json', {
                'at': rc.utc(current), 'qualified_pair': True, 'promotion': False})
        rc.project(self.root, current)
        request = rc.dispatch(self.root)
        self.assertEqual((request['phase'], request['task_kind']), ('review', 'science'))
        after = rc.read(self.root / 'control/research-cycle-state.json')
        self.assertNotEqual(after['current']['id'], state['current']['id'])
        self.assertEqual(after['history'][-1], state['current'])
        self.assertEqual(after['consumed_request'], state['consumed_request'])
        self.assertEqual((self.root / 'control/research-cycle-request.json').read_bytes(), request_bytes)

    def test_consumed_recovery_allows_fresh_no_gain_cohorts(self):
        self.assert_consumed_recovery_allows_new_evidence(3, 1)

    def test_consumed_recovery_allows_fresh_evidence_after_interval(self):
        self.assert_consumed_recovery_allows_new_evidence(1, 7201)

    def test_unconsumed_or_malformed_recovery_cannot_create_fresh_budget(self):
        state = self.closed_recovery_fixture()
        for i in range(3):
            sv.save(self.root / f'control/experiments/fresh{i}/decision.json', {
                'qualified_pair': True, 'promotion': False})
        original = rc.read(self.root / 'control/research-cycle-request.json')
        for event_id in ('stale-recovery', '', None):
            with self.subTest(event_id=event_id):
                value = {**original, 'event_id': event_id}
                if event_id is None:
                    value.pop('event_id')
                self.publish_recovery_fixture(value)
                self.assertIsNone(rc.dispatch(self.root))
                after = rc.read(self.root / 'control/research-cycle-state.json')
                self.assertEqual(after['current'], state['current'])
                self.assertEqual(after['consumed_request'], state['consumed_request'])

    def test_recovery_pause_current_stops_validation_dispatch_and_claim(self):
        value = self.incomplete_recovery_fixture()
        paused = {**self.cfg, 'mode': 'autonomous', 'pause_current': True}
        sv.save(self.root / 'control/supervisor.json', paused)
        with self.assertRaisesRegex(ValueError, 'operator'):
            rc.validate_recovery(self.root, self.parent, value)
        self.publish_recovery_fixture(value)
        self.assertEqual(rc.read(self.root / 'control/research-cycle-state.json')['current'], self.parent)
        sv.save(self.root / 'control/supervisor.json', self.cfg)
        self.publish_recovery_fixture(value)
        request = rc.dispatch(self.root)
        before = (self.root / 'control/research-cycle-state.json').read_bytes()
        sv.save(self.root / 'control/supervisor.json', paused)
        self.assertTrue(rc.dispatch(self.root)['blocked'])
        with self.assertRaisesRegex(ValueError, 'operator'):
            rc.claim(self.root, request, 'paused')
        self.assertEqual((self.root / 'control/research-cycle-state.json').read_bytes(), before)

    def test_recovery_rechecks_evidence_and_operator_deadline_before_claim(self):
        value = self.incomplete_recovery_fixture()
        self.publish_recovery_fixture(value)
        request = rc.dispatch(self.root)
        for mode in ('foreground', 'finished', 'paused'):
            sv.save(self.root / 'control/supervisor.json', {**self.cfg, 'mode': mode})
            self.assertTrue(rc.dispatch(self.root)['blocked'])
            with self.assertRaises(ValueError): rc.claim(self.root, request, 'stopped')
        sv.save(self.root / 'control/supervisor.json', self.cfg)
        with patch.object(rc.time, 'time', return_value=rc.stamp(value['original_deadline'])):
            self.assertTrue(rc.dispatch(self.root)['blocked'])
            with self.assertRaises(ValueError): rc.claim(self.root, request, 'late')
        (self.root / 'reports/repaired.py').write_text('changed again')
        self.assertTrue(rc.dispatch(self.root)['blocked'])
        with self.assertRaises(ValueError): rc.claim(self.root, request, 'changed')

    def test_recovery_reservations_cannot_refresh_and_same_cause_cannot_repeat(self):
        value = self.incomplete_recovery_fixture()
        self.publish_recovery_fixture(value)
        request = rc.dispatch(self.root); rc.claim(self.root, request, 'recovered')
        with self.assertRaises(ValueError): rc.claim(self.root, request, 'duplicate')
        work = self.root / 'control/reviews/recovered'; work.mkdir(parents=True)
        rc.finish(self.root, request, {'review_id': 'recovered', 'status': 'completed',
            'result': {'implementation_result': self.incomplete_result}}, work)
        state = rc.read(self.root / 'control/research-cycle-state.json')
        cycle = state['current']
        self.assertEqual(cycle['resource_reservations']['native_attempts'], 4)
        self.assertAlmostEqual(cycle['resource_reservations']['gpu_hours'], 1 + 780 / 3600)
        # Even a changed artifact does not permit another same-cause recovery.
        next_value = {**value, 'event_id': 'recovery-2', 'parent_review_id': 'recovered', 'created_at': rc.utc()}
        self.publish_recovery_fixture(next_value)
        self.assertIn('same-cause', rc.read(self.root / 'control/research-cycle-state.json')['recovery_rejection']['reason'])
        next_value['failure'] = {**value['failure'], 'cause_id': 'DIFFERENT_BOOTSTRAP_CAUSE'}
        self.publish_recovery_fixture(next_value)
        self.assertIn('already attempted', rc.read(self.root / 'control/research-cycle-state.json')['recovery_rejection']['reason'])
        (self.root / 'reports/repaired-again.py').write_text('different cause-specific repair')
        next_value['repair_artifact'] = rc.evidence_refs(self.root, ['reports/repaired-again.py'])[0]
        next_value['prior_resources'] = {**value['prior_resources'], 'outer_cli_turns': 3}
        self.publish_recovery_fixture(next_value)
        self.assertIn('reservations', rc.read(self.root / 'control/research-cycle-state.json')['recovery_rejection']['reason'])
        next_value['prior_resources'] = cycle['resource_reservations']
        next_value['remaining_budget'] = {'gpu_hours': 2 - cycle['resource_reservations']['gpu_hours'], 'native_attempts': 4}
        next_value['allowance'] = {**value['allowance'], 'gpu_hours': 0.5}
        self.publish_recovery_fixture(next_value)
        self.assertEqual(rc.dispatch(self.root)['recovery_event_id'], 'recovery-2')

    def test_recovery_exhausted_resources_and_recorded_job_floor(self):
        value = self.incomplete_recovery_fixture()
        accounting = self.root / 'reports/accounting.json'
        sv.save(accounting, {'maximum_gpu_seconds': 780, 'trials': [{}, {}]})
        value['accounting_evidence'] = rc.evidence_refs(self.root, ['reports/accounting.json'])
        for gpu, attempts in ((0.01, 2), (780 / 3600, 1), (2, 8)):
            bad = {**value, 'prior_resources': {**value['prior_resources'], 'gpu_hours': gpu, 'native_attempts': attempts},
                   'remaining_budget': {'gpu_hours': 2 - gpu, 'native_attempts': 8 - attempts}}
            self.publish_recovery_fixture(bad)
            self.assertTrue(rc.dispatch(self.root)['blocked'])

    def test_recovery_semantic_no_gain_and_closed_cycle_never_reopen(self):
        value = self.incomplete_recovery_fixture()
        receipt = self.root / self.parent['implementation_receipt']
        sv.save(receipt, {**rc.read(receipt), 'outcome': 'no_gain'})
        self.publish_recovery_fixture(value)
        self.assertTrue(rc.dispatch(self.root)['blocked'])
        state = rc.read(self.root / 'control/research-cycle-state.json')
        state['current']['status'] = 'closed'; sv.save(self.root / 'control/research-cycle-state.json', state)
        self.publish_recovery_fixture(value)
        self.assertIsNone(rc.dispatch(self.root))
        self.assertEqual(rc.read(self.root / 'control/research-cycle-state.json')['current']['id'], 'user-cycle')


if __name__ == '__main__':
    unittest.main()
