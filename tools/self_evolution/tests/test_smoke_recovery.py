"""CPU saved-evidence recovery contracts; no robot or model execution."""
from copy import deepcopy
import json
import hashlib
from pathlib import Path
import tempfile
import time
import sys
import unittest
from unittest.mock import patch

from tools.self_evolution.smoke import REVIEW_CONTRACT, review_checks, SmokeExecution
from tools.self_evolution.smoke_recovery import record_review, restore_dependents, recollect_body
from tools.self_evolution.store import Store, dump


class SmokeRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'evolution.json').write_text(json.dumps({'deadline':time.time()+3600}))
        self.s = Store(self.root);self.addCleanup(self.s.close)
        candidate = self.root / 'candidate';candidate.mkdir();(candidate/'prompt.md').write_text('CPU fixture')
        self.s.add_candidate('C3',candidate,scope='test/qwen')
        self.limits = {'max_workers':4, 'max_gpus':1}
        self.spec = {'kind':'mdak', 'gpus':1, 'job':{'num_gpus':1}, 'scope':'test/qwen', 'model':'qwen',
            'units':[{'episode_id':'one'}], 'split':'smoke', 'smoke_review_contract':REVIEW_CONTRACT,
            'integration_smoke':{'require_memory':True}}
        self.tid = self.s.enqueue('smoke', self.spec, scope='test/qwen', candidate_id='C3', max_attempts=1)
        task = self.s.claim('worker', self.limits);self.aid = task['attempt_id']
        self.directory = self.root / 'attempts' / self.aid;self.directory.mkdir(parents=True)
        frames = {}
        for i, when in enumerate(('before','after')):
            path = self.directory / (when+'.png');path.write_bytes(b'CPU fixture, not a real image')
            frames[when] = {'id':'obs'+str(i), 'path':str(path), 'available':True}
        binding = {'candidate_id':'C3', 'model':'qwen', 'split':'smoke', 'episode_id':'one'}
        self.evidence = [{'binding':binding, 'native_binding':binding, 'observation':frames}]
        self.body = {'outcome':'completed', 'release':{'scheduler_released':True}, 'smoke_evidence':self.evidence}
        self.bundle = {'model':'qwen', 'scope':'test/qwen', 'units':self.spec['units'],
            'limits':self.spec['integration_smoke'], 'review_contract':REVIEW_CONTRACT,
            'body_outcome':'completed', 'evidence':self.evidence, 'missing':[]}
        (self.directory/'body-result.json').write_text(json.dumps(self.body))
        (self.directory/'smoke-evidence.json').write_text(json.dumps(self.bundle))
        self.s.finish(self.tid, self.aid, {'outcome':'infra_error', 'release':{'scheduler_released':True},
            'smoke_review':{'verdict':'uncertain'}, 'first_error':{'code':'REVIEW_TRANSPORT'},
            'failure':{'code':'NO_VERDICT', 'retryable':False}})
        self.dep = self.s.enqueue('evaluate', {'model':'qwen', 'units':[{'episode_id':'dev'}]},
            scope='test/qwen', candidate_id='C3', dependencies=[self.tid])
        self.s.claim('worker', self.limits)  # Marks dependency unavailable.
        self.turn = self.s.enqueue('controller', {'kind':'command'})
        self.s.claim('owner', self.limits)
        self.s.heartbeat(self.turn, 'owner', {'session_id':'owner-session','provider':'krill','model':'gpt-6-sol','reasoning_effort':'max'})
        self.s.set_meta('native_controller', {'active_turn_task_id':self.turn})
        self.review = {'verdict':'pass', 'checks':{k:'pass' for k in review_checks(REVIEW_CONTRACT)},
                       'observation_ids':['obs0','obs1'], 'actor_task_evidence':'Synthetic test only; no real actor approval.'}

    def record(self, review=None, recovered_body=None):
        with patch.object(SmokeExecution, 'start', side_effect=AssertionError('Must not execute')):
            return record_review(self.s, self.tid, self.aid, self.turn, 'owner-session', review or self.review, recovered_body)

    def test_pass_restores_only_unstarted_dependents_preserves_attempts_and_usage(self):
        rows = [tuple(r) for r in self.s.db.execute('SELECT * FROM attempts')]
        files = {p:p.read_bytes() for p in self.directory.iterdir()}
        receipt = self.record()
        self.assertEqual(receipt['state'],'done');self.assertEqual(receipt['restored_tasks'],[self.dep])
        self.assertEqual(self.s.task(self.dep)['state'],'ready')
        self.assertEqual(self.s.task(self.tid)['attempts'],1)
        self.assertEqual(rows,[tuple(r) for r in self.s.db.execute('SELECT * FROM attempts')])
        self.assertEqual(files,{p:p.read_bytes() for p in self.directory.iterdir()})
        self.assertEqual(self.s.task(self.tid)['result']['first_error']['code'],'REVIEW_TRANSPORT')
        self.assertEqual(self.record(),receipt)
        reviewer=self.s.task(self.tid)['result']['smoke_review']['reviewer']
        self.assertEqual(reviewer['model'],'gpt-6-sol');self.assertEqual(reviewer['reasoning_effort'],'max')
        self.assertEqual(reviewer['effort'],'max')

    def dependent(self, dependencies, *, split='selection', candidate='C3', scope='test/qwen', attempts=0):
        tid=self.s.enqueue('evaluate',{'model':'qwen','units':[{'episode_id':'selection'}],'split':split},
            scope=scope,candidate_id=candidate,dependencies=dependencies)
        self.s.db.execute("UPDATE tasks SET state='unavailable',attempts=?,failure=? WHERE id=?",
            (attempts,json.dumps({'code':'DEPENDENCY_UNAVAILABLE','dependencies':dependencies}),tid))
        return tid

    def test_pass_restores_transitive_selection_while_dev_remains_pending(self):
        selection=self.dependent([self.dep,self.tid])
        selection_only_dev=self.dependent([self.dep])
        receipt=self.record()
        self.assertEqual(set(receipt['restored_tasks']),{self.dep,selection,selection_only_dev})
        self.assertEqual(self.s.task(selection)['state'],'ready')
        # Only DEV is eligible; selection stays gated by its original dependencies.
        claimed=self.s.claim('worker',self.limits);self.assertEqual(claimed['id'],self.dep)
        self.assertIsNone(self.s.claim('worker',self.limits))
        saved=self.s.meta('smoke_recovery:'+self.tid)
        self.assertEqual(restore_dependents(self.s,self.tid)['restored_tasks'],[])
        self.assertEqual(self.s.meta('smoke_recovery:'+self.tid),saved)

    def test_explicit_helper_repairs_existing_review_without_rewriting_receipt(self):
        receipt=self.record();selection=self.dependent([self.dep,self.tid])
        original_failure=self.s.task(selection)['failure']
        output=restore_dependents(self.s,self.tid)
        self.assertEqual(output['restored_tasks'],[selection])
        self.assertEqual(self.s.task(selection)['failure'],original_failure)
        self.assertEqual(self.s.meta('smoke_recovery:'+self.tid),receipt)
        events=list(self.s.db.execute("SELECT detail FROM events WHERE type='dependency_restored' AND task_id=?",(selection,)))
        self.assertEqual(json.loads(events[0]['detail'])['previous_failure'],original_failure)
        self.assertEqual(restore_dependents(self.s,self.tid)['restored_tasks'],[])

    def test_other_failed_or_unknown_dependencies_and_attempted_tasks_stay_unavailable(self):
        blocker=self.s.enqueue('analysis',{'kind':'command'});self.s.db.execute("UPDATE tasks SET state='unavailable' WHERE id=?",(blocker,))
        blocked=self.dependent([self.dep,blocker]);attempted=self.dependent([self.tid],attempts=1)
        unknown=self.dependent([self.tid]);self.s.db.execute('UPDATE tasks SET dependencies=? WHERE id=?',(json.dumps([self.tid,'missing-task']),unknown))
        unrelated=self.dependent([blocker])
        other_scope=self.dependent([self.tid]);self.s.db.execute("UPDATE tasks SET scope='different-scope' WHERE id=?",(other_scope,))
        other_candidate=self.dependent([self.tid]);self.s.db.execute("UPDATE tasks SET candidate_id='different-candidate' WHERE id=?",(other_candidate,))
        self.record()
        for tid in [blocked,attempted,unknown,unrelated,other_scope,other_candidate]:self.assertEqual(self.s.task(tid)['state'],'unavailable')

    def test_helper_requires_live_run_and_passed_root(self):
        with self.assertRaisesRegex(ValueError,'passed smoke'):restore_dependents(self.s,self.tid)
        self.record();selection=self.dependent([self.dep])
        for state in ['paused','stopped','finished']:
            self.s.set_meta('status',state)
            with self.assertRaises(ValueError):restore_dependents(self.s,self.tid)
            self.assertEqual(self.s.task(selection)['state'],'unavailable')
        self.s.set_meta('status','ready');(self.root/'evolution.json').write_text('{"deadline":1}')
        with self.assertRaisesRegex(ValueError,'expired'):restore_dependents(self.s,self.tid)

    def test_missing_actor_evidence_cannot_pass(self):
        del self.review['actor_task_evidence']
        self.assertEqual(self.record()['verdict'],'uncertain')
        self.assertEqual(self.s.task(self.dep)['state'],'unavailable')

    def test_actor_failure_stays_failed(self):
        self.review['checks']['actor_task']='fail'
        self.assertEqual(self.record()['verdict'],'fail')
        with self.assertRaisesRegex(ValueError,'already recorded'):
            self.record({**self.review,'summary':'changed verdict'})

    def test_binding_mismatch_is_rejected(self):
        self.bundle['model']='different-model'
        (self.directory/'smoke-evidence.json').write_text(json.dumps(self.bundle))
        with self.assertRaisesRegex(ValueError,'binding differs'):self.record()

    def test_stop_deadline_and_session_are_enforced(self):
        self.s.set_meta('status','stopped')
        with self.assertRaisesRegex(ValueError,'Stopped'):self.record()
        self.s.set_meta('status','ready')
        with self.assertRaisesRegex(ValueError,'session must match'):
            record_review(self.s,self.tid,self.aid,self.turn,'invented-session',self.review)
        (self.root/'evolution.json').write_text(json.dumps({'deadline':1}))
        with self.assertRaisesRegex(ValueError,'expired'):self.record()

    def test_duplicate_remote_attempt_must_be_released(self):
        self.s.resume(self.tid)
        duplicate=self.s.claim('worker',self.limits)
        self.s.finish(self.tid,duplicate['attempt_id'],{'outcome':'external_blocked',
            'scheduler':{'job_id':42}, 'release':{'scheduler_released':False},
            'failure':{'code':'REMOTE_RELEASE_UNCONFIRMED'}})
        # Unavailable alone is not evidence of release.
        self.s.reconcile_remote(self.tid,duplicate['attempt_id'],{'job_id':43,'state':'STOPPED'})
        with self.assertRaisesRegex(ValueError,'confirmed release'):self.record()
        self.s.set_meta('remote_reconciliation:'+duplicate['attempt_id'],{'job_id':42,'terminal':True,'state':'STOPPED'})
        self.assertEqual(self.record()['state'],'done')

    def collection_failure(self):
        old = self.s.task(self.tid)['result']
        old.update(failure={'code':'RESULT_COLLECTION_FAILED','retryable':False},
                   scheduler={'job_id':42,'run_id':'frozen-run','state':'SUCCEEDED'})
        for table, key in [('tasks',self.tid),('attempts',self.aid)]:
            self.s.db.execute('UPDATE '+table+' SET result=? WHERE id=?',(json.dumps(old),key))
        (self.directory/'body').mkdir(exist_ok=True)
        (self.directory/'body/scheduler.json').write_text(json.dumps({'state':'SUCCEEDED','job_id':42,
            'run_id':'frozen-run','first_error':old['first_error'],'result':old}))
        # Keep the original collection failure and stale body files untouched.
        (self.directory/'body-result.json').write_text(json.dumps(old))
        (self.directory/'smoke-evidence.json').unlink()
        fake = self.root/'mdak'
        fake.write_text('#!'+sys.executable+'\n'+'''
import pathlib,sys
p=pathlib.Path(__file__).with_name('recollect-calls');p.write_text((p.read_text() if p.exists() else '')+' '.join(sys.argv[1:])+'\\n')
assert sys.argv[1:]==['detail','--job','42'], 'No submit or stop is permitted'
print('Job ID : 42\\nStatus : SUCCEEDED\\nRun ID : frozen-run')
''');fake.chmod(0o700)
        fixture=self.root/'body-fixture.json'
        body=deepcopy(self.body);body['usage']=[{'id':'request-one','provider':'fixture','model':'qwen','input_tokens':3,'output_tokens':2}]
        fixture.write_text(json.dumps(body))
        collect=self.root/'collect.py'
        collect.write_text('''import pathlib,json,sys,shutil
body=json.loads(pathlib.Path(sys.argv[1]).read_text());target=pathlib.Path(sys.argv[2]);out=target.parent/'remote-output';out.mkdir()
for name,frame in body['smoke_evidence'][0]['observation'].items():
 source=pathlib.Path(frame['path']);dest=out/(name+'.png');shutil.copyfile(source,dest);frame['path']=str(dest)
target.write_text(json.dumps(body))
''')
        spec={**self.spec,'mdak_cli':str(fake),'collect_argv':[sys.executable,str(collect),str(fixture),'{result_file}'],
              'publish_argv':['must-not-run'], 'poll_seconds':.01}
        (self.directory/'job.json').write_text(json.dumps(spec))
        return old

    def test_same_job_collection_saves_separate_hashed_body_then_owner_reviews(self):
        old=self.collection_failure()
        rows=[tuple(row) for row in self.s.db.execute('SELECT * FROM attempts')]
        original={str(path):path.read_bytes() for path in self.directory.rglob('*') if path.is_file()}
        receipt=recollect_body(self.s,self.tid,self.aid,'Recover only saved files')
        self.assertEqual((self.root/'recollect-calls').read_text().splitlines(),['detail --job 42'])
        self.assertFalse(receipt['body_reexecuted']);self.assertFalse(receipt['reviewed'])
        self.assertEqual(self.s.task(self.tid)['state'],'unavailable')
        self.assertEqual(self.s.task(self.tid)['result'],old)
        self.assertEqual(rows,[tuple(row) for row in self.s.db.execute('SELECT * FROM attempts')])
        self.assertEqual(original,{str(path):path.read_bytes() for path in self.directory.rglob('*') if path.is_file()})
        self.assertEqual(recollect_body(self.s,self.tid,self.aid,'Repeated read'),receipt)
        self.assertEqual(self.s.db.execute('SELECT COUNT(*) FROM usage').fetchone()[0],1)
        recovered=self.record()
        self.assertEqual(recovered['state'],'done')
        self.assertEqual(recovered['body_recollection']['job_id'],42)
        self.assertEqual(rows,[tuple(row) for row in self.s.db.execute('SELECT * FROM attempts')])
        self.assertEqual(original,{str(path):path.read_bytes() for path in self.directory.rglob('*') if path.is_file()})
        self.assertEqual(self.s.db.execute('SELECT COUNT(*) FROM usage').fetchone()[0],1)

    def test_recovered_image_tampering_prevents_owner_review(self):
        self.collection_failure()
        receipt=recollect_body(self.s,self.tid,self.aid,'Recover only saved files')
        image=next(name for name in receipt['files'] if name.endswith('.png'))
        (Path(receipt['directory'])/image).write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError,'hash changed'):self.record()
        self.assertEqual(self.s.task(self.tid)['state'],'unavailable')

    def test_completed_actor_verdict_cannot_be_recollected(self):
        old=self.collection_failure();old['smoke_review']['verdict']='fail'
        self.s.db.execute('UPDATE attempts SET result=? WHERE id=?',(json.dumps(old),self.aid))
        with self.assertRaisesRegex(ValueError,'verdict cannot be replaced'):
            recollect_body(self.s,self.tid,self.aid,'Not allowed')


    def manual_body(self):
        self.collection_failure()
        binding={'candidate_id':'C3','scope':'test/qwen','artifact_sha256':'frozen-hash'}
        (self.directory/'batch.json').write_text(json.dumps({'algorithm_binding':binding}))
        body=deepcopy(self.body)
        body.update(release={'adapter_closed':True,'native_processes_released':True},
            episodes=[{'artifacts':{'native':{'candidate_manifest':{'sha256':'frozen-hash'}}}}],
            usage=[{'id':'request-one','provider':'fixture','model':'qwen','input_tokens':3,'output_tokens':2}])
        path=self.root/'manual-collected-body.json';path.write_text(json.dumps(body))
        return path,body

    def test_live_saved_body_option_uses_independent_hash_bound_copy_and_no_duplicate_usage(self):
        path,body=self.manual_body()
        self.s.db.execute('INSERT INTO usage VALUES(?,?,?,?,?,?,?,?)',
            (self.aid+':recovered-body:request-one',self.aid,'fixture','qwen',3,2,None,None))
        original={str(p):p.read_bytes() for p in self.directory.rglob('*') if p.is_file()}
        rows=[tuple(row) for row in self.s.db.execute('SELECT * FROM attempts')]
        receipt=self.record(recovered_body=path)
        recovery=self.s.meta('smoke_body_recovery:'+self.tid)
        self.assertEqual(receipt['state'],'done')
        self.assertTrue(Path(recovery['directory']).is_relative_to(self.root/'smoke-body-recoveries'))
        self.assertEqual(recovery['imported_body_sha256'],hashlib.sha256(path.read_bytes()).hexdigest())
        self.assertEqual(self.s.db.execute('SELECT COUNT(*) FROM usage').fetchone()[0],1)
        self.assertEqual(rows,[tuple(row) for row in self.s.db.execute('SELECT * FROM attempts')])
        self.assertEqual(original,{str(p):p.read_bytes() for p in self.directory.rglob('*') if p.is_file()})
        self.assertEqual(self.record(recovered_body=path),receipt)

    def test_live_saved_body_requires_frozen_candidate_hash(self):
        path,body=self.manual_body()
        body['episodes'][0]['artifacts']['native']['candidate_manifest']['sha256']='another-source'
        path.write_text(json.dumps(body))
        with self.assertRaisesRegex(ValueError,'algorithm hash differs'):self.record(recovered_body=path)
        self.assertIsNone(self.s.meta('smoke_body_recovery:'+self.tid))
        self.assertEqual(self.s.task(self.tid)['state'],'unavailable')


if __name__ == '__main__':unittest.main()
