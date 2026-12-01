import sys,tempfile,unittest
from pathlib import Path
from datetime import datetime,timezone
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from continuation import save
from experiment_progress import project

def iso(n):return datetime.fromtimestamp(n,timezone.utc).isoformat()
class ProgressTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup);self.r=Path(self.tmp.name)
  (self.r/'control').mkdir();(self.r/'reports').mkdir();self.t=1800000000
  save(self.r/'control/experiment-progress-config.json',{'enabled':True,'enabled_at':iso(self.t-1000),'sources':['reports/native.json']})
 def source(self,rows,age=0):save(self.r/'reports/native.json',{'at':iso(self.t-age),'rows':rows})
 def test_cli_is_not_native_progress_and_three_empty_reviews_stall(self):
  self.source([])
  for i in range(3):r=project(self.r,self.t,{'review_id':str(i),'status':'completed','started_at':iso(self.t-100+i*10),'ended_at':iso(self.t-95+i*10)})
  self.assertEqual(r['state'],'EXPERIMENT_STALLED');self.assertFalse(r['cli_liveness_is_experiment_progress'])
 def test_actual_native_resets_stall_and_active_elapsed_zero(self):
  self.source([{'trial_id':'a','admitted':True,'native_start_at':iso(self.t-10)}])
  r=project(self.r,self.t,{'status':'running'});self.assertEqual(r['state'],'NATIVE_ACTIVE');self.assertEqual(r['elapsed_no_experiment_seconds'],0)
 def test_review_containing_start_not_counted_empty(self):
  self.source([{'trial_id':'a','admitted':True,'native_start_at':iso(self.t-10),'native_completed_at':iso(self.t-5)}])
  r=project(self.r,self.t,{'review_id':'a','status':'completed','started_at':iso(self.t-20),'ended_at':iso(self.t)})
  self.assertEqual(r['completed_reviews_without_native_start'],0);self.assertEqual(r['elapsed_no_experiment_seconds'],5)
 def test_active_reviews_do_not_become_infrastructure_only_after_completion(self):
  self.source([{'trial_id':'a','admitted':True,'native_start_at':iso(self.t-500)}])
  for i in range(3):project(self.r,self.t,{'review_id':str(i),'status':'completed','started_at':iso(self.t-100+i*20),'ended_at':iso(self.t-90+i*20)})
  self.source([{'trial_id':'a','admitted':True,'native_start_at':iso(self.t-500),'native_completed_at':iso(self.t-1)}])
  r=project(self.r,self.t,{});self.assertEqual(r['completed_reviews_without_native_start'],0);self.assertEqual(r['state'],'NATIVE_TERMINAL')
 def test_stale_does_not_claim_current_activity(self):
  self.source([{'trial_id':'a','admitted':True,'native_start_at':iso(self.t-400)}],400)
  r=project(self.r,self.t,{});self.assertEqual(r['state'],'EVIDENCE_STALE');self.assertEqual(r['active_native_trial_ids'],[])
 def test_stale_active_does_not_suppress_stall_forever(self):
  self.source([{'trial_id':'old','admitted':True,'native_start_at':iso(self.t-600)}],400)
  for i in range(3):r=project(self.r,self.t,{'review_id':str(i),'status':'completed','started_at':iso(self.t-100+i*20),'ended_at':iso(self.t-90+i*20)})
  self.assertEqual(r['state'],'EXPERIMENT_STALLED');self.assertEqual(r['active_native_trial_ids'],[])
 def test_terminal_ledger_overrides_fresh_partial_receipt(self):
  self.source([{'trial_id':'old','admitted':True,'job_id':4,'native_start_at':iso(self.t-50)}])
  save(self.r/'control/jobs.json',{'jobs':[{'job_id':4,'status':'SUCCEEDED'}]})
  r=project(self.r,self.t,{});self.assertEqual(r['active_native_trial_ids'],[]);self.assertIn('old',r['uncertain_native_trial_ids']);self.assertIsNotNone(r['next_action'])
 def test_provisional_launch_does_not_reset_native_clock(self):
  self.source([{'trial_id':'x','admitted':False,'native_start_at':iso(self.t-5)}])
  r=project(self.r,self.t,{});self.assertIsNone(r['last_native_navigation_start_epoch']);self.assertEqual(r['driver_started_unadmitted_trial_ids'],['x'])
 def test_new_registered_source_advances_actual_native_clock(self):
  self.source([{'trial_id':'old','admitted':True,'native_start_at':iso(self.t-500),'native_completed_at':iso(self.t-400)}],400)
  save(self.r/'control/experiment-progress-config.json',{'enabled':True,'enabled_at':iso(self.t-1000),'sources':['reports/native.json','reports/next.json']})
  save(self.r/'reports/next.json',{'at':iso(self.t),'rows':[{'trial_id':'new','native_start_at':iso(self.t-15),'native_admitted_at':iso(self.t-10)}]})
  r=project(self.r,self.t,{});self.assertEqual(r['active_native_trial_ids'],['new']);self.assertEqual(r['last_native_navigation_start_epoch'],self.t-10)
 def test_completed_timeout_is_historical_not_current_blocker(self):
  self.source([{'trial_id':'old','admitted':True,'native_start_at':iso(self.t-50),'native_completed_at':iso(self.t-1),'receipt_status':'timeout'}])
  r=project(self.r,self.t,{});self.assertEqual(r['current_exact_blockers'],[]);self.assertEqual(r['historical_terminal_failures'][0]['cause'],'timeout')
 def test_terminal_job_error_is_historical_but_live_failure_stays_current(self):
  self.source([{'trial_id':'old','job_id':4,'failed_stage':'BOOTSTRAP','error':'IMPORT_ERROR'}, {'trial_id':'live','job_id':5,'current_blocker':'APPROVAL_WAIT'}],400)
  save(self.r/'control/jobs.json',{'jobs':[{'job_id':4,'status':'FAILED'},{'job_id':5,'status':'RUNNING'}]})
  r=project(self.r,self.t,{});self.assertEqual([x['trial_id']for x in r['current_exact_blockers']],['live']);self.assertEqual([x['trial_id']for x in r['historical_terminal_failures']],['old'])
if __name__=='__main__' :unittest.main()
