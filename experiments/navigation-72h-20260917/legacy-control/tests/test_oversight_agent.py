import asyncio
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import oversight_dispatch as dispatch
import oversight_agent as agent
from test_supervisor_profile import ProfileTests, sv


class QueueTests(ProfileTests):
    def setUp(self):
        super().setUp()
        sv.save(self.root / 'control/active-review.json', {'review_id': 'primary', 'status': 'completed'})
        sv.save(self.root / 'reports/evidence.json', {'failure': 'handoff schema mismatch'})
        self.task = {'title': 'Repair handoff', 'task_kind': 'repair', 'task': 'Inspect and repair the source-bound handoff',
            'completion_check': 'Retained decision consumed without another scientific call', 'dedupe_key': 'handoff',
            'expected_primary_review_id': 'primary', 'evidence_paths': ['reports/evidence.json'], 'wall_seconds': 600, 'max_gpu_hours': 0}

    def test_duplicate_task_and_limits(self):
        a = dispatch.enqueue(self.root, self.task); b = dispatch.enqueue(self.root, self.task)
        self.assertEqual(a['id'], b['id']); self.assertEqual(len(dispatch.actions(self.root)), 1)
        for change in [{'wall_seconds': 3600}, {'max_gpu_hours': 99}, {'evidence_paths': ['../outside']}, {'task_kind': 'shell'}]:
            with self.assertRaises((ValueError, KeyError)): dispatch.enqueue(self.root, {**self.task, **change})

    def test_primary_change_invalidates_queued_task(self):
        dispatch.enqueue(self.root, self.task)
        sv.save(self.root / 'control/active-review.json', {'review_id': 'new', 'status': 'completed'})
        self.assertIsNone(dispatch.next_task(self.root))
        self.assertEqual(dispatch.actions(self.root)[0]['status'], 'stale')

    def test_delegation_runs_before_blocked_research_without_parallel_resume(self):
        task = dispatch.enqueue(self.root, self.task)
        sv.save(self.root / 'control/research-cycle-state.json', {'current': {'id': 'blocked', 'status': 'needs_attention'}})
        with patch.object(sv, 'review', return_value={'review_id': 'repair', 'status': 'completed', 'result': {'summary': 'fixed'}}) as review:
            sv.tick()
        self.assertEqual(review.call_args.args[1], 'repair')
        self.assertEqual(review.call_args.kwargs['oversight_work']['id'], task['id'])
        self.assertEqual(dispatch.actions(self.root)[0]['review_id'], 'repair')


class ChatTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name); folder = self.root / 'control/oversight'; folder.mkdir(parents=True)
        dispatch.save(folder / 'config.json', {'model': 'gpt-6-astra', 'effort': 'low', 'interval_seconds': 1800,
            'compact_tokens': 240000, 'turn_seconds': 600, 'socket_path': str(self.root / 'agent.sock')})
        dispatch.save(self.root / 'run.json', {'deadline': '2099-01-01T00:00:00Z'})
        self.agent = agent.Overseer(self.root); self.agent.state.update(thread_id='independent', status='idle')
        self.calls = []
        async def rpc(method, params):
            self.calls.append((method, params))
            return {'turnId': 'active'} if method == 'turn/steer' else {'turn': {'id': 'new-turn'}}
        self.agent.rpc = rpc

    async def test_message_steers_current_turn_with_expected_id_and_deduplicates(self):
        self.agent.state['turn_id'] = 'active'
        first = await self.agent.accept('检查最新阻塞', 'client-one')
        await asyncio.sleep(.02)
        again = await self.agent.accept('检查最新阻塞', 'client-one')
        self.assertEqual(first['id'], again['id']); self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.calls[0][0], 'turn/steer')
        self.assertEqual(self.calls[0][1]['expectedTurnId'], 'active')
        self.assertEqual(first['delivery'], 'steered')
        with self.assertRaises(ValueError): await self.agent.accept('different', 'client-one')

    async def test_idle_chat_starts_low_turn_and_keeps_session(self):
        message = await self.agent.accept('回顾走势', 'client-two'); await asyncio.sleep(.02)
        self.assertEqual(self.calls[0][0], 'turn/start')
        self.assertEqual(self.calls[0][1]['effort'], 'low')
        self.assertEqual(self.calls[0][1]['threadId'], 'independent')
        self.assertEqual(message['delivery'], 'delivered')
        restored = agent.Overseer(self.root)
        self.assertEqual(restored.state['thread_id'], 'independent')
        self.assertEqual(restored.state['messages'][0]['text'], '回顾走势')

    async def test_configured_xhigh_and_500k_keep_existing_session(self):
        self.agent.config.update(effort='xhigh',compact_tokens=500000)
        await self.agent.accept('核对最新复盘', 'updated-settings'); await asyncio.sleep(.02)
        self.assertEqual(self.calls[0][1]['effort'],'xhigh')
        self.assertEqual(self.calls[0][1]['threadId'],'independent')
        self.assertEqual(self.agent.view()['context_compaction_threshold'],500000)
        self.assertEqual(self.agent.recorder.meta['reasoning_effort'],'xhigh')

    async def test_snapshot_exposes_public_review_summary_alternatives_and_plan(self):
        name='control/reviews/science/accepted-research-decision.json'
        decision={'cycle_id':'cycle','systemic_diagnosis':'Observed failure','selected_mechanism':'Content search',
                  'alternatives':[{'mechanism':'memory','disposition':'selected'}],'validation_plan':'Matched recall test'}
        dispatch.save(self.root/name,decision)
        dispatch.save(self.root/'control/research-cycle-state.json',{'current':{'id':'cycle','decision_path':name},'findings':[]})
        result=agent.snapshot(self.root)['latest_research_review']
        self.assertTrue(result['available']);self.assertEqual(result['validation_plan'],'Matched recall test')
        self.assertEqual(result['alternatives'][0]['mechanism'],'memory');self.assertEqual(result['path'],name)
        private=self.root/'private/decision.json';dispatch.save(private,decision)
        dispatch.save(self.root/'control/research-cycle-state.json',{'current':{'decision_path':'private/decision.json'}})
        self.assertFalse(agent.snapshot(self.root)['latest_research_review']['available'])

    async def test_public_stream_omits_reasoning_and_redacts_credentials(self):
        await self.agent.notification('item/completed', {'threadId': 'independent', 'item': {'id': 'hidden', 'type': 'reasoning', 'text': 'not public'}})
        await self.agent.notification('item/agentMessage/delta', {'threadId': 'independent', 'itemId': 'answer', 'delta': '状态正常 api_key=' + 'sk-' + 'abcdefghijklmnop'})
        view = self.agent.view()
        self.assertEqual(len(view['messages']), 1)
        self.assertNotIn('sk-' + 'abcdefghijklmnop', view['messages'][0]['text'])
        self.assertNotIn('not public', json.dumps(view))

    async def test_uncertain_delivery_is_not_blindly_retried(self):
        async def fail(method, params): self.calls.append((method, params)); raise RuntimeError('transport ambiguous')
        self.agent.rpc = fail; self.agent.state['turn_id'] = 'active'
        message = await self.agent.accept('继续监督', 'uncertain'); await asyncio.sleep(.02)
        self.assertEqual(message['delivery'], 'uncertain')
        await self.agent.accept('继续监督', 'uncertain'); await asyncio.sleep(.02)
        self.assertEqual(len(self.calls), 1)

    async def test_transient_reconnect_is_readable_and_cleared_on_recovery(self):
        await self.agent.notification('error', {'threadId': 'independent', 'willRetry': True,
            'error': {'message': 'Reconnecting... 1/5', 'additionalDetails': 'transport detail'}})
        self.assertIn('重连', self.agent.state['error'])
        self.assertNotIn('additionalDetails', self.agent.view()['error'])
        await self.agent.notification('item/agentMessage/delta', {'threadId': 'independent', 'itemId': 'recovered', 'delta': '已恢复'})
        self.assertIsNone(self.agent.state['error'])

    async def test_stream_redaction_keeps_raw_accumulator_out_of_public_history(self):
        for fragment in ['api_key=sk-abcdefghijk', 'lmnopqrstuvwxyz']:
            await self.agent.notification('item/agentMessage/delta', {'threadId': 'independent', 'itemId': 'secret', 'delta': fragment})
        output = json.dumps(self.agent.view())
        self.assertNotIn('lmnopqrstuvwxyz', output)
        self.assertNotIn('sk-abcdefghijk', output)


if __name__ == '__main__': unittest.main()
