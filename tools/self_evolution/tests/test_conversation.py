import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from tools.self_evolution.controller import Controller, initialize
from tools.self_evolution.conversation import send, messages, execution_spec
from tools.self_evolution.store import Store, utc
from tools.self_evolution.worker import Execution


class ConversationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.config = {'id': 'chat-test', 'deadline': utc(time.time() + 600),
                       'limits': {'max_workers': 2, 'max_gpus': 1}}
        initialize(self.root, self.config)
        self.store = Store(self.root)
        self.addCleanup(self.store.close)

    def test_service_connection_tracks_lock_ownership_not_stale_file(self):
        self.assertFalse(messages(self.store)['service_connected'])
        controller = Controller(self.root, conversation_only=True)
        try:
            self.assertTrue(messages(self.store)['service_connected'])
        finally:controller.close()
        self.assertTrue((self.root / 'controller.lock').exists())
        self.assertFalse(messages(self.store)['service_connected'])
        send(self.store, 'queued while offline', 'offline')
        view = messages(self.store)
        self.assertFalse(view['service_connected'])
        self.assertEqual(view['messages'][0]['status'], 'queued')

    def test_codex_enqueue_has_no_default_wall_time_cap_and_can_be_claimed(self):
        task_id = self.store.enqueue('development', {'kind': 'codex', 'prompt': 'engineering task'})
        self.assertIsNone(self.store.task(task_id)['spec']['timeout_seconds'])
        task = self.store.claim('test', self.config['limits'], None)
        self.assertEqual(task['id'], task_id)
        with self.assertRaises(ValueError):
            self.store.enqueue('development', {'kind': 'mdak', 'timeout_seconds': None, 'gpus': 1})

    def test_missing_spending_budget_is_unlimited_but_resource_ownership_applies(self):
        first = self.store.enqueue('development', {'argv': ['true'], 'gpus': 1, 'resource_key': 'gpu'})
        self.store.enqueue('development', {'argv': ['true'], 'gpus': 1, 'resource_key': 'gpu'})
        claimed = self.store.claim('test', self.config['limits'], None)
        self.assertEqual(claimed['id'], first)
        self.assertIsNone(self.store.claim('test', self.config['limits'], None))

    def test_finished_run_chat_is_serialized_idempotent_and_resumes_sid(self):
        self.store.stop('finished evidence', final='finished')
        one = send(self.store, 'first question', 'one')
        self.assertEqual(send(self.store, 'first question', 'one'), one)
        with self.assertRaises(ValueError):send(self.store, 'different', 'one')
        send(self.store, 'second question', 'two')
        claimed = self.store.claim('chat', self.config['limits'], None, conversation_only=True)
        self.assertIsNone(self.store.claim('chat', self.config['limits'], None, conversation_only=True))
        self.store.finish(claimed['id'], claimed['attempt_id'], {'outcome': 'completed', 'response': 'answer one', 'session_id': 'same-sid'})
        second = self.store.claim('chat', self.config['limits'], None, conversation_only=True)
        self.assertEqual(execution_spec(self.store, self.config, second)['resume_session_id'], 'same-sid')
        self.assertEqual(messages(self.store)['messages'][0]['status'], 'delivered')
        self.assertEqual(self.store.meta('status'), 'finished')

    def test_conversation_service_never_recovers_old_gpu_attempts(self):
        tid = self.store.enqueue('development', {'argv': ['true'], 'gpus': 1})
        claimed = self.store.claim('old-owner', self.config['limits'], None)
        self.store.stop('finished', final='finished')
        controller = Controller(self.root, conversation_only=True)
        try:
            controller.recover()
            self.assertEqual(controller.store.task(tid)['lease_owner'], 'old-owner')
            self.assertEqual(controller.store.task(tid)['state'], 'running')
        finally:controller.close()

    def test_cancel_reply_preserves_experiment_status_and_followup(self):
        from tools.self_evolution.conversation import cancel
        class Slow:
            identity = {}
            def start(self):return self
            def poll(self):return None
            def cancel(self, reason):
                return {'outcome': 'infra_error', 'failure': {'code': 'PROCESS_CANCELLED', 'message': reason},
                        'session_id': 'cancelled-sid'}
        self.store.stop('old experiment finished', final='finished')
        send(self.store, 'first', 'first')
        controller = Controller(self.root, execution_factory=lambda *_: Slow(), conversation_only=True)
        try:
            controller.tick()
            receipt = cancel(self.store)
            self.assertEqual(receipt['status'], 'cancel_requested')
            controller.tick()
            first = messages(self.store)['messages'][0]
            self.assertEqual(first['status'], 'error')
            self.assertEqual(first['failure']['code'], 'PROCESS_CANCELLED')
            self.assertEqual(self.store.meta('status'), 'finished')
            send(self.store, 'followup', 'followup')
            claimed = self.store.claim('manual', self.config['limits'], None, conversation_only=True)
            self.assertEqual(execution_spec(self.store, self.config, claimed)['resume_session_id'], 'cancelled-sid')
        finally:controller.close()

    def test_new_run_does_not_infer_a_deadline_or_spending_cap(self):
        root = self.root / 'unlimited'
        initialize(root, {'id': 'unlimited'})
        config = json.loads((root / 'evolution.json').read_text())
        self.assertNotIn('deadline', config)
        self.assertNotIn('max_gpu_hours', config['limits'])
        self.assertNotIn('max_tokens', config['limits'])
        controller = Controller(root)
        try:controller.tick()
        finally:controller.close()

    def test_real_process_plain_response_and_resume_command(self):
        fake = self.root / 'fake-codex'
        fake.write_text('#!' + sys.executable + '\n' +
            'import sys,json\nfrom pathlib import Path\n' +
            'Path(sys.argv[sys.argv.index("--output-last-message")+1]).write_text("A real subprocess answer")\n' +
            'print(json.dumps({"type":"thread.started","thread_id":"sid-test"}))\n' +
            'print(json.dumps({"type":"turn.completed","usage":{"input_tokens":33,"output_tokens":7}}))\n')
        fake.chmod(0o700)
        execution = Execution({'kind':'codex','conversation':True,'prompt':'question',
            'resume_session_id':'sid-test','codex_binary':str(fake)}, self.root / 'attempt').start()
        try:
            for _ in range(100):
                result = execution.poll()
                if result is not None:break
                time.sleep(.02)
            self.assertEqual(result['outcome'], 'completed')
            self.assertEqual(result['response'], 'A real subprocess answer')
            self.assertEqual(result['session_id'], 'sid-test')
            self.assertEqual(result['usage'][0]['input_tokens'], 33)
            command = execution._command()
            self.assertIn('resume', command)
            self.assertNotIn('--ephemeral', command)
        finally:execution.cancel('cleanup')
