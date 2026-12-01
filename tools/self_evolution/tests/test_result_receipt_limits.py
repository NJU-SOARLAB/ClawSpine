"""Bounded full-cohort evidence loading, fake remote collection and same-job recovery."""
import copy
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch, mock_open

from tools.self_evolution.worker import MAX_RESULT_BYTES, MAX_RESPONSE_BYTES, _read_result_bytes, _read_result_file
from tools.self_evolution.tests import test_scheduler as scheduler_fixture
from tools.self_evolution.tests import test_collected_result_recovery as recovery_fixture


def cohort():
    measurements=[dict(episode_id=f'episode-{i}',model='model',split='dev',valid=True,success=False,metrics={'spl':0,'ndtw':.2}) for i in range(24)]
    usage=[dict(id=f'call-{i}',provider='fixture',model='model',input_tokens=i,output_tokens=1) for i in range(3000)]
    return dict(outcome='completed',evaluations=measurements,usage=usage,
                episodes=[dict(evaluations=[copy.deepcopy(item)],usage=copy.deepcopy(usage[i*125:(i+1)*125]),
                               artifacts={'native':{'candidate_manifest':{'sha256':'frozen-hash'},'receipt_metadata':'x'*90000}}) for i,item in enumerate(measurements)],
                artifacts={},release={'adapter_closed':True,'native_processes_released':True})


class ReceiptReaderTests(unittest.TestCase):
    def test_full_cohort_over_two_mib_preserves_all_evidence(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/'result.json';body=cohort();path.write_text(json.dumps(body,indent=2))
            self.assertGreater(path.stat().st_size,MAX_RESPONSE_BYTES)
            self.assertEqual(_read_result_file(path),body)
            with self.assertRaisesRegex(ValueError,'exceeds 2 MiB'):_read_result_file(path,MAX_RESPONSE_BYTES)
    def test_actual_read_is_bounded_without_trusting_stat(self):
        handle=mock_open(read_data=b'x'*(MAX_RESULT_BYTES+1))
        with patch('pathlib.Path.open',handle):
            with self.assertRaisesRegex(ValueError,'exceeds 16 MiB'):_read_result_bytes(Path('/fixture'))
        handle().read.assert_called_once_with(MAX_RESULT_BYTES+1)
    def test_malformed_and_deep_json_fail_bounded(self):
        with tempfile.TemporaryDirectory() as temp:
            path=Path(temp)/'bad.json'
            for content in ('[0]', '{"outcome":"completed","usage":{}}', '{', '['*5000+'0'+']'*5000):
                path.write_text(content)
                with self.assertRaises(ValueError):_read_result_file(path)


class FullCohortCollectionTests(unittest.TestCase):
    setUp=scheduler_fixture.SchedulerTests.setUp
    tearDown=scheduler_fixture.SchedulerTests.tearDown
    execution=scheduler_fixture.SchedulerTests.execution
    wait=scheduler_fixture.SchedulerTests.wait
    def test_fake_remote_collection_preserves_full_body_and_job(self):
        body=cohort();self.result_path.write_text(json.dumps(body,indent=2))
        self.assertGreater(self.result_path.stat().st_size,MAX_RESPONSE_BYTES)
        result=self.wait(self.execution())
        self.assertEqual(result['outcome'],'completed')
        self.assertEqual(result['evaluations'],body['evaluations']);self.assertEqual(result['usage'],body['usage'])
        self.assertEqual(result['episodes'],body['episodes'])
        self.assertEqual(result['scheduler']['job_id'],1234)
        self.assertTrue(result['release']['scheduler_released'])
        calls=(self.root/'calls.txt').read_text().splitlines()
        self.assertEqual(sum(line.startswith('submit ') for line in calls),1)
    def test_oversize_remote_rejected_without_second_submission(self):
        self.result_path.write_bytes(b'x'*(MAX_RESULT_BYTES+1))
        result=self.wait(self.execution())
        self.assertEqual(result['failure']['code'],'MISSING_OR_INVALID_REMOTE_RESULT')
        self.assertIn('exceeds 16 MiB',result['failure']['message'])
        calls=(self.root/'calls.txt').read_text().splitlines()
        self.assertEqual(sum(line.startswith('submit ') for line in calls),1)


class FullCohortRecoveryTests(unittest.TestCase):
    setUp=recovery_fixture.RecoveryTest.setUp
    save=recovery_fixture.RecoveryTest.save
    recover=recovery_fixture.RecoveryTest.recover
    def test_large_same_attempt_recovery_preserves_every_measurement_usage_and_failure(self):
        body=cohort();self.body=body
        task=self.s.task(self.tid)
        task['spec']['units']=[dict(episode_id=row['episode_id']) for row in body['evaluations']]
        self.s.db.execute('UPDATE tasks SET spec=? WHERE id=?',(json.dumps(task['spec']),self.tid))
        self.save();self.assertGreater(self.path.stat().st_size,MAX_RESPONSE_BYTES)
        before=[tuple(row) for row in self.s.db.execute('SELECT * FROM attempts')]
        receipt=self.recover()
        self.assertEqual(receipt['evaluations'],24);self.assertEqual(receipt['usage_rows'],3000)
        self.assertEqual(before,[tuple(row) for row in self.s.db.execute('SELECT * FROM attempts')])
        result=self.s.task(self.tid)['result']
        self.assertEqual(result['evaluations'],body['evaluations']);self.assertEqual(result['usage'],body['usage'])
        self.assertEqual(result['first_error']['code'],'RESULT_COLLECTION_FAILED')
        self.assertEqual(self.s.db.execute('SELECT COUNT(*) FROM evaluations').fetchone()[0],24)
        self.assertEqual(self.s.db.execute('SELECT COUNT(*) FROM usage').fetchone()[0],3000)
        self.assertEqual(self.recover(),receipt)
