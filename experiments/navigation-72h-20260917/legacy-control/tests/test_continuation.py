"""No CLI/model/scheduler calls: real files and deterministic owner observations."""
import sys,json,tempfile,time,unittest,os
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import continuation as c
import operations_recovery as o
import supervisor as s

class ContinuationTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
  self.root=Path(self.tmp.name);(self.root/'control').mkdir();(self.root/'reports').mkdir()
  c.save(self.root/'control/continuation-config.json',{'enabled':True,'branches':[{'branch_id':'memory','task_dir':'control/worker'}]})
  self.folder=self.root/'control/worker';self.folder.mkdir()
  c.save(self.folder/'dispatch-recovery-now.json',{'at':'2026-01-01T00:00:00Z','session_id':'same-sid','unit':'owner.service'})
  c.save(self.root/'control/jobs.json',{'jobs':[]})
  self.receipt={'branch_id':'memory','session_id':'same-sid','status':'completed_this_turn','unfinished_actions':['Integrate production memory'],
   'blocking_dependencies':[],'can_continue_without_external_change':True,'ownership_released':True,'artifacts':['bundle.json'],'job_ids':[]}
  self.write_receipt()
  self.unit=patch.object(c,'unit_state',return_value='inactive').start();self.addCleanup(patch.stopall)
  self.sessions=patch.object(c,'running_sessions',return_value=set()).start()
 def write_receipt(self):
  c.save(self.folder/'continuation.json',self.receipt)
  c.save(self.folder/'result-recovery.json',{'work_remaining':True,'summary':'bounded turn complete'})
 def scan(self,t=1000):return c.scan(self.root,t)
 def test_ready_triggers_exactly_once_and_consumption_persists(self):
  first=self.scan();event=o.next_automatic(self.root)
  self.assertEqual(first['branches'][0]['state'],'READY_FOR_PRIMARY')
  o.consume_automatic(self.root,event)
  second=self.scan(2000);self.assertTrue(second['branches'][0]['event_consumed'])
  c.save(self.root/'control/review-request.json',{'event_id':'later'})
  c.save(self.root/'control/review-request-consumed.json',{'event_id':'later'})
  self.assertTrue(self.scan(3000)['branches'][0]['event_consumed'])
  self.assertIsNone(o.next_automatic(self.root))
 def test_active_local_code_owner_and_shared_sid_suppress(self):
  self.unit.return_value='active'
  self.assertEqual(self.scan()['branches'][0]['state'],'OWNED_WORKING')
  self.unit.return_value='inactive';self.sessions.return_value={'same-sid'}
  self.assertEqual(self.scan()['branches'][0]['state'],'OWNED_WORKING')
  self.assertIsNone(o.next_automatic(self.root))
 def test_registered_running_job_suppresses_even_released_cli(self):
  self.receipt['job_ids']=[123];self.write_receipt()
  c.save(self.root/'control/jobs.json',{'jobs':[{'job_id':123,'status':'RUNNING','gpus':1}]})
  report=self.scan();self.assertEqual(report['active_registered_gpu'],1)
  self.assertEqual(report['branches'][0]['state'],'OWNED_WORKING')
 def test_waiting_branch_does_not_hide_ready_other(self):
  self.receipt.update(can_continue_without_external_change=False,blocking_dependencies=['Shanghai NAS'])
  self.write_receipt()
  config=c.read(self.root/'control/continuation-config.json');config['branches'].append({'branch_id':'observation','task_dir':'control/other'})
  c.save(self.root/'control/continuation-config.json',config)
  other=self.root/'control/other';other.mkdir()
  for name in ('dispatch-recovery-now.json','result-recovery.json'):(other/name).write_bytes((self.folder/name).read_bytes())
  c.save(other/'continuation.json',{**self.receipt,'branch_id':'observation','can_continue_without_external_change':True,'blocking_dependencies':[]})
  report=self.scan();self.assertEqual([b['state'] for b in report['branches']],['WAITING_EXTERNAL','READY_FOR_PRIMARY'])
  self.assertEqual([b['branch_id'] for b in o.next_automatic(self.root)['branches']],['observation'])
 def test_renderer_no_new_evidence_never_retries(self):
  config=c.read(self.root/'control/continuation-config.json');config['branches'][0]['blocked_report']='reports/render.json'
  c.save(self.root/'control/continuation-config.json',config)
  c.save(self.root/'reports/render.json',{'status':'TEMPORARILY_UNAVAILABLE','remaining_unblock_condition':'native renderer evidence'})
  (self.folder/'continuation.json').unlink()
  for t in (1000,2000,99999):self.assertEqual(self.scan(t)['branches'][0]['state'],'WAITING_EXTERNAL')
  self.assertIsNone(o.next_automatic(self.root))
 def test_malformed_missing_and_stale_output_are_explicit_and_debounced(self):
  for mode in ('malformed','missing','stale'):
   with self.subTest(mode=mode):
    self.write_receipt()
    if mode=='malformed':(self.folder/'continuation.json').write_text('{')
    if mode=='missing':(self.folder/'continuation.json').unlink()
    if mode=='stale':os.utime(self.folder/'continuation.json',(1,1))
    report=self.scan(1000);self.assertEqual(report['branches'][0]['state'],'SETTLING')
    report=self.scan(1121);self.assertEqual(report['branches'][0]['state'],'ORPHAN_REVIEW')
    self.assertIn(mode,report['branches'][0]['receipt_issue'])
 def test_failed_or_timedout_owner_requests_inspection_once(self):
  self.unit.return_value='failed'
  (self.folder/'continuation.json').unlink()
  (self.folder/'result-recovery.json').unlink()
  self.assertEqual(self.scan(1000)['branches'][0]['state'],'SETTLING')
  report=self.scan(1121);self.assertEqual(report['branches'][0]['state'],'ORPHAN_REVIEW')
  event=o.next_automatic(self.root)
  o.consume_automatic(self.root,event)
  self.scan(99999)
  self.assertIsNone(o.next_automatic(self.root))
 def test_unknown_owner_or_job_does_not_duplicate_work(self):
  self.unit.return_value='unknown'
  self.assertEqual(self.scan()['branches'][0]['state'],'OWNERSHIP_UNVERIFIED')
  self.unit.return_value='inactive';self.receipt['job_ids']=[999];self.write_receipt()
  self.assertEqual(self.scan()['branches'][0]['state'],'OWNERSHIP_UNVERIFIED')
  self.assertIsNone(o.next_automatic(self.root))
 def test_old_result_not_used_for_resumed_attempt(self):
  (self.folder/'result-recovery.json').unlink()
  c.save(self.folder/'result.json',{'work_remaining':True})
  report=self.scan(1000);self.assertFalse(report['branches'][0]['result_present'])
  self.assertEqual(report['branches'][0]['receipt_issue'],'missing_result')
 def test_all_waiting_adaptive_interval_requires_fresh_primary_disposition(self):
  self.receipt['can_continue_without_external_change']=False;self.write_receipt()
  report=self.scan();self.assertEqual(report['recommended_review_minutes'],90)
  disposition={'review_id':'current','primary':{'state':'WAITING_EXTERNAL','dependency':'Shanghai NAS'}}
  self.assertEqual(c.review_interval(5,report,disposition,'current'),90)
  self.assertEqual(c.review_interval(5,report,disposition,'other'),5)
 def test_maintenance_completed_is_not_branch_done(self):
  self.assertEqual(self.scan()['branches'][0]['state'],'READY_FOR_PRIMARY')
  self.receipt['unfinished_actions']=[];self.write_receipt()
  self.assertEqual(self.scan()['branches'][0]['state'],'BRANCH_DONE')
 def test_pending_foreign_request_is_not_overwritten(self):
  c.save(self.root/'control/review-request.json',{'event_id':'foreign'})
  self.scan();self.assertEqual(c.read(self.root/'control/review-request.json')['event_id'],'foreign')
  c.save(self.root/'control/review-request-consumed.json',{'event_id':'foreign'})
  self.scan();self.assertNotEqual(o.next_automatic(self.root)['event_id'],'foreign')
 def test_existing_watchdog_tick_executes_hook_without_review(self):
  c.save(self.root/'run.json',{'run_id':'r','deadline':'2099-01-01T00:00:00Z','limits':{'max_gpu_hours':576}})
  c.save(self.root/'control/supervisor.json',{'mode':'autonomous'})
  with patch.object(s,'ROOT',self.root),patch.object(s,'review') as review:
   s.tick(allow_review=False);review.assert_not_called()
  self.assertIsNotNone(o.next_automatic(self.root))

if __name__=='__main__':unittest.main()
