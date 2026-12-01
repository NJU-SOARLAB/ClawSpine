import copy
from unittest.mock import patch
from test_benchmark_cycle import BenchmarkTests, b

class PreparationRecoveryTests(BenchmarkTests):
 def recovery_case(self):
  self.freeze();s=b.state_read(self.root);c=s['checkpoints'][0]
  req={'reservation':{'gpu_hours':1,'gpus':4,'wall_seconds':1000},'deadline':self.deadline,'native_request':{'path':'private/request.json','sha256':'a'*64}}
  c.update(status='blocked',blocker='MATERIALIZATION_FAILED_RESERVATION_RETAINED',reserved_gpu_hours=1,reservation=req['reservation'],evaluation_deadline=b.utc(self.now+1000))
  b.save(self.root/b.STATE,s)
  proof={'checkpoint_id':c['id'],'freeze':c['freeze'],'request_sha256':b.digest(req),'cause':'MATERIALIZER_LAZY_IMPORT_PATH_LIFETIME'}
  b.save(self.root/'control/proof.json',proof);req['preparation_recovery']=b.ref(self.root,'control/proof.json')
  base=self.root/'private/benchmark-checkpoints'/c['id'];(base/'batch-000').mkdir(parents=True);(base/'batch-000/partial').write_text('retained')
  return req,c
 def test_recovery_retains_reservation_deadline_idempotent(self):
  req,c=self.recovery_case()
  with patch('navigation_benchmark.materialize',return_value={'prepared':8}):
   result=b.update(self.root,c['id'],'start',req,current=self.now+3)
   again=b.update(self.root,c['id'],'start',req,current=self.now+4)
  self.assertEqual(result,again);self.assertEqual(result['reserved_gpu_hours'],1);self.assertEqual(result['evaluation_deadline'],c['evaluation_deadline'])
  self.assertEqual(result['status'],'running');self.assertTrue((self.root/'private/benchmark-checkpoints'/c['id']/'failed-preparation-001/batch-000/partial').exists())
 def test_bad_request_or_source_no_recovery(self):
  req,c=self.recovery_case();req['reservation']['gpu_hours']=2
  with self.assertRaisesRegex(ValueError,'BINDING'):b.update(self.root,c['id'],'start',req,current=self.now+3)
 def test_paid_attempt_refuses_recovery(self):
  req,c=self.recovery_case();b.save(self.root/'control/jobs.json',{'jobs':[{'checkpoint_id':c['id']}]})
  with self.assertRaisesRegex(ValueError,'BINDING'):b.update(self.root,c['id'],'start',req,current=self.now+3)
 def test_second_failed_recovery_stops(self):
  req,c=self.recovery_case()
  with patch('navigation_benchmark.materialize',side_effect=ImportError('same')):
   with self.assertRaises(ImportError):b.update(self.root,c['id'],'start',req,current=self.now+3)
  with self.assertRaisesRegex(ValueError,'BINDING'):b.update(self.root,c['id'],'start',req,current=self.now+4)
