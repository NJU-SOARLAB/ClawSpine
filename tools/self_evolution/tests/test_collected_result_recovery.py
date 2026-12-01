"""CPU fixture for saved remote result recovery."""
import json
from pathlib import Path
import tempfile
import time
import unittest
from tools.self_evolution.collected_result_recovery import record_result
from tools.self_evolution.store import Store

class RecoveryTest(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory();self.addCleanup(tmp.cleanup);self.root=Path(tmp.name)
        (self.root/'evolution.json').write_text(json.dumps({'deadline':time.time()+3600}))
        self.s=Store(self.root);self.addCleanup(self.s.close)
        candidate=self.root/'candidate';candidate.mkdir();(candidate/'prompt.md').write_text('fixture')
        self.s.add_candidate('C2',candidate,scope='test/model')
        binding={'candidate_id':'C2','scope':'test/model','artifact_sha256':'frozen-hash'}
        spec={'kind':'mdak','model':'model','split':'dev','units':[{'episode_id':'one'}],
              'gpus':1,'algorithm_binding':binding}
        self.tid=self.s.enqueue('evaluate',spec,scope='test/model',candidate_id='C2')
        self.aid=self.s.claim('worker',{'max_workers':4,'max_gpus':1})['attempt_id']
        directory=self.root/'attempts'/self.aid;directory.mkdir(parents=True)
        (directory/'batch.json').write_text(json.dumps({'algorithm_binding':binding}))
        (directory/'scheduler.json').write_text(json.dumps({'job_id':42,'run_id':'frozen-run','state':'SUCCEEDED'}))
        self.s.finish(self.tid,self.aid,{'outcome':'infra_error','failure':{'code':'RESULT_COLLECTION_FAILED'},
            'scheduler':{'job_id':42,'run_id':'frozen-run','state':'SUCCEEDED'},'release':{'scheduler_released':True}})
        self.body={'outcome':'completed','failure':None,'release':{'adapter_closed':True,'native_processes_released':True},
            'evaluations':[{'episode_id':'one','model':'model','split':'dev','valid':True,'success':False,'metrics':{}}],
            'episodes':[{'evaluations':[{'episode_id':'one','model':'model','split':'dev','valid':True,'success':False,'metrics':{}}],
                'artifacts':{'native':{'candidate_manifest':{'sha256':'frozen-hash'}}}}],
            'usage':[{'id':'call-one','provider':'model-provider','model':'model','input_tokens':3,'output_tokens':2}]}
        self.path=self.root/'recovered.json';self.save()
        self.turn=self.s.enqueue('controller',{'kind':'command'});self.s.claim('owner',{'max_workers':4,'max_gpus':1})
        self.s.heartbeat(self.turn,'owner',{'session_id':'owner-session','provider':'krill'})
        self.s.set_meta('native_controller',{'active_turn_task_id':self.turn})
    def save(self):self.path.write_text(json.dumps(self.body))
    def recover(self):return record_result(self.s,self.tid,self.aid,self.turn,'owner-session',self.path)
    def test_recovery_preserves_attempt_and_is_idempotent(self):
        before=[tuple(r) for r in self.s.db.execute('SELECT * FROM attempts')]
        self.s.db.execute('INSERT INTO evaluations(task_id,attempt_id,candidate_id,scope,model,split,episode_id,valid,success,metrics,failure,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
            (self.tid,self.aid,'C2','test/model','model','dev','one',1,0,'{}',None,time.time()))
        receipt=self.recover();self.assertEqual(receipt['state'],'done')
        self.assertEqual(before,[tuple(r) for r in self.s.db.execute('SELECT * FROM attempts')])
        self.assertEqual(self.s.task(self.tid)['result']['first_error']['code'],'RESULT_COLLECTION_FAILED')
        self.assertEqual(self.s.db.execute('SELECT COUNT(*) FROM evaluations').fetchone()[0],1)
        self.assertEqual(self.s.db.execute('SELECT COUNT(*) FROM usage').fetchone()[0],1)
        self.assertEqual(self.recover(),receipt)
    def test_oversized_saved_receipt_recovery_is_narrow_and_keeps_failure(self):
        original={'outcome':'infra_error','failure':{'code':'MISSING_OR_INVALID_REMOTE_RESULT',
            'message':'worker result exceeds 2 MiB','retryable':True},
            'scheduler':{'job_id':42,'run_id':'frozen-run','state':'SUCCEEDED'},
            'release':{'scheduler_released':True}}
        self.s.db.execute('UPDATE tasks SET result=?,failure=? WHERE id=?',
            (json.dumps(original),json.dumps(original['failure']),self.tid))
        self.s.db.execute('UPDATE attempts SET result=? WHERE id=?',(json.dumps(original),self.aid))
        receipt=self.recover()
        self.assertEqual(receipt['state'],'done')
        self.assertEqual(self.s.task(self.tid)['result']['first_error'],original['failure'])
        self.assertEqual(self.s.task(self.tid)['result']['evaluations'][0]['episode_id'],'one')
    def test_unrelated_invalid_worker_result_cannot_be_recovered(self):
        original={'outcome':'infra_error','failure':{'code':'MISSING_OR_INVALID_REMOTE_RESULT',
            'message':'malformed scientific result','retryable':True},
            'scheduler':{'job_id':42,'run_id':'frozen-run','state':'SUCCEEDED'},
            'release':{'scheduler_released':True}}
        self.s.db.execute('UPDATE tasks SET result=?,failure=? WHERE id=?',
            (json.dumps(original),json.dumps(original['failure']),self.tid))
        self.s.db.execute('UPDATE attempts SET result=? WHERE id=?',(json.dumps(original),self.aid))
        with self.assertRaisesRegex(ValueError,'Only a transport collection or oversized worker receipt'):
            self.recover()
    def test_conflicting_measurement_rejected(self):
        self.s.db.execute('INSERT INTO evaluations(task_id,attempt_id,candidate_id,scope,model,split,episode_id,valid,success,metrics,failure,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
            (self.tid,self.aid,'C2','test/model','model','dev','one',1,1,'{}',None,time.time()))
        with self.assertRaisesRegex(ValueError,'conflicts'):self.recover()
        self.assertEqual(self.s.task(self.tid)['state'],'unavailable')
        self.assertEqual(self.s.db.execute('SELECT COUNT(*) FROM usage').fetchone()[0],0)
    def test_hash_and_release_required(self):
        self.body['episodes'][0]['artifacts']['native']['candidate_manifest']['sha256']='wrong';self.save()
        with self.assertRaisesRegex(ValueError,'hash'):self.recover()
        self.body['episodes'][0]['artifacts']['native']['candidate_manifest']['sha256']='frozen-hash'
        self.body['release']['native_processes_released']=False;self.save()
        with self.assertRaisesRegex(ValueError,'native release'):self.recover()
    def test_aggregate_cannot_replace_native_failure_with_success(self):
        self.body['evaluations'][0]['success']=True;self.save()
        with self.assertRaisesRegex(ValueError,'aggregate differs'):self.recover()
        self.assertEqual(self.s.db.execute('SELECT COUNT(*) FROM evaluations').fetchone()[0],0)
    def test_another_job_or_expired_owner_cannot_import_measurements(self):
        self.body['scheduler']={'job_id':99,'run_id':'another-run'};self.save()
        with self.assertRaisesRegex(ValueError,'another remote job'):self.recover()
        self.body.pop('scheduler');self.save()
        self.s.set_meta('status','finished')
        with self.assertRaisesRegex(ValueError,'Inactive'):self.recover()
