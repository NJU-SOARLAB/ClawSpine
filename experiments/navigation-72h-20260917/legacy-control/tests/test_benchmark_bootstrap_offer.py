from test_benchmark_cycle import BenchmarkTests,b
class BootstrapOfferTests(BenchmarkTests):
 def setup_offer(self):
  self.freeze();s=b.state_read(self.root);c=s['checkpoints'][0];b.save(self.root/'control/decision.json',{'decision':'inconclusive'});c.update(status='incomplete',decision=b.ref(self.root,'control/decision.json'),reserved_gpu_hours=40);b.save(self.root/b.STATE,s)
  b.save(self.root/'control/jobs.json',{'jobs':[{'job_id':123,'run_id':'test','status':'SUCCEEDED','gpus':1}]});b.save(self.root/'control/diagnostic.json',{'gate_status':'PASS','scheduler_status':'SUCCEEDED','job_id':123,'native_calls':0,'model_calls':0,'embedding_calls':0,'runner_source_sha256':self.source['sha256'],'gate_source_sha256':self.source['sha256']});b.save(self.root/'control/authorization.json',{'task':'explicit user repair'})
  r={'parent_checkpoint_id':c['id'],'parent_freeze':c['freeze'],'parent_decision':c['decision'],'authorization_kind':'explicit_user_cause_specific_continuation','authorization':b.ref(self.root,'control/authorization.json'),'diagnostic':b.ref(self.root,'control/diagnostic.json'),'runner':self.source,'hardware_gate':self.source,'remaining_work':['prepare exact inherited candidate']};b.save(self.root/'control/repair.json',r);b.save(self.root/'control/benchmark-candidate-offer.json',{'status':'ready_integrated','kind':'cause_specific_bootstrap_repair','artifact':b.ref(self.root,'control/repair.json')});return c
 def test_actual_offer_idempotent_and_history_preserved(self):
  old=self.setup_offer();b.project(self.root,self.now+10);s=b.state_read(self.root);self.assertEqual(len(s['checkpoints']),2);self.assertEqual(s['checkpoints'][0],old);self.assertEqual(s['checkpoints'][-1]['status'],'queued');b.project(self.root,self.now+11);self.assertEqual(len(b.state_read(self.root)['checkpoints']),2)
 def test_bad_diagnostic_rejected(self):
  self.setup_offer();b.save(self.root/'control/diagnostic.json',{'gate_status':'FAILED','scheduler_status':'FAILED'})
  with self.assertRaises(ValueError):b.project(self.root,self.now+10)
 def test_wrong_parent_rejected(self):
  self.setup_offer();p=self.root/'control/repair.json';r=b.read(p);r['parent_checkpoint_id']='wrong';b.save(p,r);offer=b.read(self.root/'control/benchmark-candidate-offer.json');offer['artifact']=b.ref(self.root,'control/repair.json');b.save(self.root/'control/benchmark-candidate-offer.json',offer)
  with self.assertRaises(ValueError):b.project(self.root,self.now+10)
