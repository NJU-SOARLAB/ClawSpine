"""Read-only fake scheduler observations; no scheduler submission or model calls."""
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest

from tools.self_evolution.controller import Controller, initialize
from tools.self_evolution.scheduler import MdAkExecution
from tools.self_evolution.tests import test_smoke_controller as fixture


class ReconciliationTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name);self.root = self.base / 'run'
        self.fake = self.base / 'fake-mdak'
        self.fake.write_text('#!' + sys.executable + '\n' + '''
import json,pathlib,sys
root=pathlib.Path(__file__).parent
with (root/'calls').open('a') as out:out.write(' '.join(sys.argv[1:])+'\\n')
print((root/'detail').read_text())
''')
        self.fake.chmod(0o755)
        (self.base / 'detail').write_text('Run ID : original\nStatus : STOPPING')
        self.cfg = {'id':'reconcile-fixture','limits':{'max_workers':2,'max_gpus':1},'search':{'enabled':False}}
        initialize(self.root, self.cfg)
        self.c = Controller(self.root);self.addCleanup(lambda:self.c.close())
        self.spec = {'kind':'mdak','mdak_cli':str(self.fake),'gpus':1,'timeout_seconds':10,'job':{'num_gpus':1}}
        identifier = self.c.store.enqueue('development', self.spec, max_attempts=1)
        self.task = self.c.store.claim(self.c.owner, self.cfg['limits'], None)
        self.assertEqual(identifier, self.task['id'])
        directory = self.root / 'attempts' / self.task['attempt_id'];directory.mkdir(parents=True)
        self.identity = {'job_id':1234,'run_id':'original','state':'STOPPING'}
        (directory / 'scheduler.json').write_text(json.dumps(self.identity))
        self.original = {'outcome':'external_blocked','failure':{'code':'REMOTE_RELEASE_UNCONFIRMED','message':'grace expired','retryable':False},
            'first_error':{'code':'REMOTE_TIMEOUT','message':'first'},'release':{'scheduler_released':False},'scheduler':self.identity}
        self.c.store.finish(identifier, self.task['attempt_id'], self.original)
        self.initial_attempt = dict(self.c.store.db.execute('SELECT * FROM attempts').fetchone())

    def drain(self):
        for _ in range(200):
            self.c.reconcile_external()
            if not self.c.reconciling:return
            time.sleep(.01)
        self.fail('read-only fake detail did not finish')

    def test_only_recorded_explicit_capacity_rejection_can_reconcile_without_job_id(self):
        from tools.self_evolution.scheduler import submission_capacity_rejection
        submit = {'process': {'exitcode':1, 'stdout_tail':'', 'stderr_tail':
            'RuntimeError: scheduling failed (HTTP 429): Active job limit reached for fixture: '
            '11/10 jobs are SUBMITTING, SUBMITTED, or RUNNING'}}
        issue = submission_capacity_rejection(submit)
        self.assertIsNotNone(issue)
        directory = self.root/'attempts'/self.task['attempt_id']
        (directory/'scheduler.json').write_text(json.dumps({'job_id':None,'run_id':'original',
            'state':'SUBMITTING','last_cli':{'submit':submit}}))
        result = {'outcome':'infra_error','failure':issue,'evaluations':[],'usage':[],
            'scheduler':{'job_id':None,'run_id':'wrong','state':'NOT_SUBMITTED'},
            'release':{'scheduler_released':True}}
        with self.assertRaises(ValueError):self.c.store.reconcile(self.task['id'],result)
        result['scheduler']['run_id']='original'
        task=self.c.store.reconcile(self.task['id'],result)
        self.assertEqual(task['state'],'unavailable')
        self.assertEqual(task['result']['failure']['code'],'SCHEDULER_ACTIVE_JOB_LIMIT')
        self.assertEqual(task['attempts'],1)
        self.assertEqual(self.c.store.evaluations(),[])
        self.assertIsNone(submission_capacity_rejection({'process':{'exitcode':1,
            'stderr_tail':'HTTP 429 rate limited upstream model'}}))

    def allow_next_read(self):
        key = 'remote_reconciliation:' + self.task['attempt_id']
        record = self.c.store.meta(key, {});record['next_at'] = 0
        self.c.store.set_meta(key, record)

    def test_late_terminal_releases_capacity_without_duplicate_submission(self):
        next_id = self.c.store.enqueue('development', self.spec)
        self.assertIsNone(self.c.store.claim(self.c.owner, self.cfg['limits'], None))
        self.drain()
        self.assertEqual(self.c.store.task(self.task['id'])['state'], 'waiting_external')
        self.assertIsNone(self.c.store.claim(self.c.owner, self.cfg['limits'], None))
        for _ in range(3):self.c.reconcile_external()
        self.assertEqual(len((self.base/'calls').read_text().splitlines()), 1)
        self.c.close();self.c = Controller(self.root)
        self.c.reconcile_external();self.assertFalse(self.c.reconciling)  # Restart retains throttle.
        (self.base/'detail').write_text('Run ID : original\nStatus : STOPPED')
        self.allow_next_read();self.drain()
        task = self.c.store.task(self.task['id'])
        self.assertEqual(task['state'], 'unavailable')
        self.assertEqual(task['result'], self.original)
        self.assertEqual(task['failure'], self.original['failure'])
        self.assertEqual(dict(self.c.store.db.execute('SELECT * FROM attempts WHERE id=?',(self.task['attempt_id'],)).fetchone()), self.initial_attempt)
        self.assertEqual(self.c.store.claim(self.c.owner, self.cfg['limits'], None)['id'], next_id)
        self.assertEqual((self.base/'calls').read_text().splitlines(), ['detail --job 1234'] * 2)

    def test_deadline_stays_finished_while_terminal_cleanup_runs(self):
        self.c.deadline = time.time() - 1
        (self.base/'detail').write_text('Run ID : original\nStatus : STOPPED')
        self.c.tick();self.assertEqual(self.c.store.meta('status'), 'finished')
        self.drain()
        self.assertEqual(self.c.store.task(self.task['id'])['state'], 'cancelled')
        self.assertEqual(self.c.store.meta('status'), 'finished')
        self.assertIsNone(self.c.store.claim(self.c.owner, self.cfg['limits'], None))
        self.assertEqual((self.base/'calls').read_text().splitlines(), ['detail --job 1234'])

    def test_mismatched_identity_never_frees_capacity_and_reads_are_bounded(self):
        (self.base/'detail').write_text(json.dumps({'job_id':1234,'run_id':'wrong','status':'STOPPED'}))
        for _ in range(6):self.allow_next_read();self.drain()
        self.allow_next_read();self.c.reconcile_external()
        self.assertEqual(len((self.base/'calls').read_text().splitlines()), 6)
        self.assertFalse(self.c.pending_reconciliation())
        self.assertEqual(self.c.store.task(self.task['id'])['state'], 'waiting_external')
        self.assertFalse(self.c.store.meta('remote_reconciliation:'+self.task['attempt_id'])['terminal'])

    def test_scheduler_retains_workload_diagnostic_and_first_error(self):
        execution = MdAkExecution(self.spec, self.base/'synthetic-attempt')
        diagnostic = {'code':'GPU_CAPACITY_UNAVAILABLE','message':'0/29 nodes: insufficient nvidia.com/gpu','source':'.md-ak/workload.log'}
        execution.state = {**self.identity,'workload_diagnostic':diagnostic}
        execution.first_error = {'code':'FIRST_ERROR','message':'original failure'}
        result = execution._finish(self.original['failure'], 'external_blocked')
        self.assertEqual(result['failure']['workload_diagnostic'], diagnostic)
        self.assertEqual(result['workload_diagnostic'], diagnostic)
        self.assertEqual(result['first_error']['code'], 'FIRST_ERROR')

    def test_malformed_journal_is_throttled_without_remote_calls(self):
        journal = self.root / 'attempts' / self.task['attempt_id'] / 'scheduler.json'
        journal.write_text('{invalid')
        for _ in range(4):self.c.reconcile_external()
        self.assertFalse((self.base/'calls').exists())
        self.assertEqual(self.c.store.meta('remote_reconciliation:'+self.task['attempt_id'])['checks'], 1)
        self.assertFalse(self.c.pending_reconciliation())
        self.assertEqual(self.c.store.task(self.task['id'])['state'], 'waiting_external')

    def test_nested_smoke_body_uses_original_identity(self):
        directory = self.root / 'attempts' / self.task['attempt_id']
        body = directory / 'body';body.mkdir()
        (directory / 'scheduler.json').rename(body / 'scheduler.json')
        spec = {**self.spec, 'integration_smoke': {'enabled': True}}
        self.c.store.db.execute('UPDATE tasks SET kind=?,spec=? WHERE id=?', ('smoke', json.dumps(spec), self.task['id']))
        (self.base/'detail').write_text('Run ID : original\nStatus : STOPPED')
        self.drain()
        record = self.c.store.meta('remote_reconciliation:'+self.task['attempt_id'])
        self.assertTrue(record['terminal'])
        self.assertTrue(Path(record['evidence']).is_relative_to(body / 'reconciliation'))
        self.assertEqual(self.c.store.task(self.task['id'])['result'], self.original)
        self.assertEqual((self.base/'calls').read_text().splitlines(), ['detail --job 1234'])

    def test_missing_identity_never_submits_or_releases(self):
        (self.root / 'attempts' / self.task['attempt_id'] / 'scheduler.json').unlink()
        self.c.reconcile_external()
        self.assertFalse(self.c.pending_reconciliation())
        self.assertFalse((self.base/'calls').exists())
        self.assertEqual(self.c.store.task(self.task['id'])['state'], 'waiting_external')


class WorkloadRepairTests(unittest.TestCase):
    setUp = fixture.SmokeTests.setUp
    claim = fixture.SmokeTests.claim
    evalspec = fixture.SmokeTests.evalspec

    def test_capacity_diagnostic_does_not_propose_source_repair(self):
        self.c.config['repair'] = {'enabled':True}
        self.c.config['search']['scopes']['room/qwen']['runtime_source'] = str(self.root)
        self.c.store.enqueue('evaluate', self.evalspec(), scope='room/qwen', candidate_id='seed')
        task = self.claim()
        diagnostic = {'code':'GPU_CAPACITY_UNAVAILABLE','message':'real workload diagnostic fixture'}
        self.c.store.finish(task['id'], task['attempt_id'], {'outcome':'infra_error',
            'failure':{'code':'SCHEDULER_FAILED','message':'scheduler failure','retryable':False},'workload_diagnostic':diagnostic})
        self.c.repair()
        self.assertFalse(any(t['kind']=='repair' for t in self.c.store.tasks()))
