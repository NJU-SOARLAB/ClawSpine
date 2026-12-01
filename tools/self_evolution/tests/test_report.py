import json
from pathlib import Path
import tempfile
import time
from types import SimpleNamespace
import unittest

from tools.self_evolution.controller import initialize
from tools.self_evolution.report import sync
from tools.self_evolution.store import Store, utc


class ReportTests(unittest.TestCase):
    def test_user_identity_same_projection_and_unchanged_no_call(self):
        with tempfile.TemporaryDirectory() as directory:
            cfg = {'id': 'report-fixture', 'deadline': utc(time.time() + 60), 'limits': {'max_workers': 1, 'max_gpus': 0, 'max_gpu_hours': 0}}
            initialize(directory, cfg);store = Store(directory);calls = []
            def runner(args, **kwargs):
                calls.append((args, kwargs))
                return SimpleNamespace(returncode=0, stdout=json.dumps({'ok': True, 'identity': 'user', 'data': {'result': 'success', 'document': {'revision_id': 2}}}))
            try:
                self.assertEqual(sync(store, cfg, 'test-doc', runner=runner)['status'], 'published')
                self.assertEqual(sync(store, cfg, 'test-doc', runner=runner)['status'], 'unchanged')
                self.assertEqual(len(calls), 1)
                args, options = calls[0]
                self.assertEqual(args[args.index('--as') + 1], 'user')
                self.assertEqual(args[args.index('--profile') + 1], 'soarlab')
                self.assertEqual(options['input'], (Path(directory) / 'reports/evolution.md').read_text())
                receipt = json.loads((Path(directory) / 'reports/feishu-sync.json').read_text())
                self.assertEqual(receipt['run_id'], 'report-fixture')
                self.assertEqual(receipt['identity'], 'user')
                self.assertEqual(receipt['snapshot_id'], store.meta('feishu_sync')['snapshot_id'])
            finally:store.close()

    def test_partial_publication_not_marked_synced(self):
        with tempfile.TemporaryDirectory() as directory:
            cfg = {'id': 'report-fixture', 'deadline': utc(time.time() + 60), 'limits': {'max_workers': 1, 'max_gpus': 0, 'max_gpu_hours': 0}}
            initialize(directory, cfg);store = Store(directory)
            try:
                with self.assertRaises(RuntimeError):
                    sync(store, cfg, 'test-doc', runner=lambda *a, **k: SimpleNamespace(returncode=0, stdout='{"ok":true,"identity":"user","data":{"result":"partial_success"}}'))
                self.assertIsNone(store.meta('feishu_sync'))
                self.assertFalse((Path(directory) / 'reports/feishu-sync.json').exists())
            finally:store.close()
