import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from batch_worker import checkpoint, main, persist_trial, shard_rows
from baseline_batch import digest


class BatchPersistenceTests(unittest.TestCase):
    def test_worker_persists_running_then_terminal_without_final_export(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); local = root/'local'; durable = root/'nas'
            row = {'trial_id':'trial', 'model':'qwen3.8-flash', 'unit_id':'synthetic',
                'candidate_id':'B0', 'attempt':1, 'suite':'r2r_ce', 'wall_seconds':600,
                'configuration':{'path':'synthetic-config','sha256':'synthetic'}}
            batch = {'planned':228, 'scored':True, 'rows':[row,
                *[{'trial_id':str(i), 'suite':'g1_sonic'} for i in range(227)]]}
            batch['sha256'] = digest(batch)
            source = root/'batch.json'; source.write_text(json.dumps(batch))
            test = self
            class Child:
                args = ['synthetic-native']; pid = 123; returncode = None; calls = 0
                def wait(self, timeout):
                    self.calls += 1
                    trial = local/'trial'; trial.mkdir(exist_ok=True)
                    if self.calls == 1:
                        (trial/'receipt.private.json').write_text('{"status":"infra_failure"}')
                        raise subprocess.TimeoutExpired(self.args, timeout)
                    test.assertEqual(json.loads((durable/'shard.private.json').read_text())['rows'][0]['status'], 'starting')
                    test.assertTrue((durable/'trial/receipt.private.json').exists())
                    (trial/'receipt.private.json').write_text('{"status":"timeout","finished_at":"terminal"}')
                    self.returncode = 0
                    return 0
                def poll(self):
                    return self.returncode
            argv = ['batch_worker.py','--batch',str(source),'--output',str(local),
                '--persistent-output',str(durable),'--node','unused']
            with patch.object(sys, 'argv', argv), patch.dict('os.environ', {
                    'NAVIGATION_SCHEDULER_JOB_ID':'synthetic', 'NAVIGATION_JOB_DEADLINE':'2026-09-20T18:00:00+00:00'}), \
                    patch('batch_worker.time.time', return_value=1000), \
                    patch('batch_worker.read_bound', return_value=row), \
                    patch('batch_worker.verify_trial_config'), patch('batch_worker.signal.signal'), \
                    patch('batch_worker.subprocess.Popen', return_value=Child()), patch('builtins.print'):
                main()
            shutil.rmtree(local)
            ledger = json.loads((durable/'shard.private.json').read_text())
            self.assertEqual(ledger['rows'][0]['status'], 'timeout')
            self.assertEqual(json.loads(Path(ledger['rows'][0]['receipt_path']).read_text())['finished_at'], 'terminal')
            self.assertEqual(sum(r['status']=='not-run' for r in ledger['rows']), 227)

    def test_sixteen_partitions_cover_every_slot_and_both_r2r_halves(self):
        batch = {'planned':228, 'rows':[{'trial_id':str(i), 'suite':'r2r_ce' if i < 32 else 'pending'} for i in range(228)]}
        batch['sha256'] = digest(batch)
        shards = [shard_rows(batch, i, 16) for i in range(16)]
        self.assertEqual(sorted(int(r['trial_id']) for s in shards for r in s), list(range(228)))
        self.assertTrue(all(sum(r['suite']=='r2r_ce' for r in shard) == 2 for shard in shards))
        self.assertEqual([len(shard_rows(batch, i, 228)) for i in range(228)], [1] * 228)
        for index, count in ((0, 0), (0, 229), (16, 16)):
            with self.assertRaisesRegex(ValueError, 'INVALID_SHARD'):
                shard_rows(batch, index, count)

    def test_terminal_receipt_and_all_pending_rows_survive_local_deletion(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); local = root/'local'; local.mkdir()
            trial = local/'trial'; memory = trial/'instance/memory-private'; memory.mkdir(parents=True)
            receipt = {'status':'timeout', 'finished_at':'2026-09-18T02:00:00Z', 'wire':[{'usage':None}]}
            (trial/'receipt.private.json').write_text(json.dumps(receipt))
            (trial/'generation-wire.private.json').write_text('[{"usage":null}]')
            (trial/'native-follow.private.json').write_text('{"records":[]}')
            (trial/'instance/body-trace.private.jsonl').write_text('{"event":"final"}\n')
            (memory/'provider_usage.jsonl').write_text('{"request_id":"one","usage":null}\n')
            actor = trial/'instance/jail-trial/workspace'; actor.mkdir(parents=True)
            (actor/'must-not-copy').write_text('actor code')
            durable = root/'nas'; durable.mkdir()
            state = {'planned_full_batch':228, 'rows':[{'trial_id':'trial','status':'timeout','receipt_path':str(trial/'receipt.private.json')},
                *[{'trial_id':str(i),'status':'not-run'} for i in range(227)]]}
            checkpoint(local/'shard.private.json', state, durable, trial)
            shutil.rmtree(local)
            saved = json.loads((durable/'shard.private.json').read_text())
            self.assertEqual(len(saved['rows']), 228)
            self.assertEqual(sum(r['status']=='not-run' for r in saved['rows']), 227)
            self.assertEqual(json.loads(Path(saved['rows'][0]['receipt_path']).read_text()), receipt)
            self.assertEqual((durable/'trial/instance/memory-private/provider_usage.jsonl').read_text(), '{"request_id":"one","usage":null}\n')
            self.assertTrue((durable/'trial/body-trace.private.jsonl').exists())
            self.assertFalse((durable/'trial/instance/jail-trial').exists())

    def test_running_journals_use_complete_lines_and_never_follow_symlinks(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory); trial = root/'trial'; trial.mkdir()
            outside = root/'outside'; outside.write_text('PRIVATE-CANARY')
            (trial/'receipt.private.json').symlink_to(outside)
            instance = trial/'instance'; instance.mkdir()
            (instance/'memory-private').symlink_to(root, target_is_directory=True)
            trace = instance/'body-trace.private.jsonl'; trace.write_bytes(b'{"event":1}\n{"event":')
            target = root/'durable'
            persist_trial(trial, target)
            self.assertFalse((target/'receipt.private.json').exists())
            self.assertFalse((target/'instance').exists())
            self.assertEqual((target/'body-trace.private.jsonl').read_bytes(), b'{"event":1}\n')
            trace.write_bytes(b'{"event":1}\n{"event":2}\n')
            persist_trial(trial, target)
            self.assertEqual((target/'body-trace.private.jsonl').read_bytes(), trace.read_bytes())


if __name__ == '__main__':
    unittest.main()
