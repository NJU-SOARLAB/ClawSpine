import sys,json,time,tempfile,unittest,hashlib,os
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import operations_recovery as o
import continuation as c
import supervisor as s

class OperationsTests(unittest.TestCase):
 def setUp(self):
  self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
  self.root=Path(self.temp.name)
  for p in ['control','reports']:(self.root/p).mkdir()
  self.t=1800000000
  c.save(self.root/'control/operations-config.json',{'enabled':True,'enabled_at':o.utc(self.t-100),'failed_check_threshold':2,'diagnostic_after_seconds':900})
  c.save(self.root/'control/jobs.json',{'jobs':[]})
  c.save(self.root/'control/active-review.json',{'review_id':'new','status':'running','pid':os.getpid(),'started_at':o.utc(self.t-10),'next_checkpoint_at':o.utc(self.t+2000)})
  c.save(self.root/'control/continuation-dispositions.json',{'primary':{'state':'READY','next_action':'Independent healthy worker work'}})
  c.save(self.root/'reports/fact.json',{'status':'verified'})
  self.item={'id':'nas:developer-mount','component':'NAS','scope':'developer mount only','owner':'primary','attempt':'attempt-a','title':'Developer mount failure','status':'INVESTIGATING','last_seen_at':o.utc(self.t),'first_seen_at':o.utc(self.t),'last_progress_at':o.utc(self.t),'next_action':'Check actual same-site worker mount','retry_budget':1,'expected_duration_seconds':120,'failed_checks':1,'evidence':[o.evidence(self.root,'reports/fact.json')],'attempted_actions':[]}
 def write(self,**kw):return o.upsert(self.root,{**self.item,**kw})
 def project(self,dt=0):return o.project(self.root,self.t+dt)
 def test_healthy_collector_does_not_hide_real_external_alert(self):
  c.save(self.root/'reports/report_snapshot.json',{'health':{'status':'healthy'}})
  self.write(status='NEEDS_EXTERNAL',requested_owner='infra operator',requested_action='Restart broken shared mount service',impact='Developer publication only',external_reason='Shared daemon restart outside experiment authority')
  r=self.project();self.assertEqual(r['summary']['current_human_alerts'],1)
  self.assertEqual(r['summary']['state'],'WORKING')
  self.assertTrue(r['incidents'][0]['requires_external_action'])
 def test_incomplete_external_ask_is_unknown_one_owner_audit(self):
  self.assertEqual(self.write(status='NEEDS_EXTERNAL')['status'],'UNKNOWN')
  self.project();event=o.next_automatic(self.root)
  self.assertEqual(event['kind'],'owner-audit')
  o.consume_automatic(self.root,event)
  self.assertEqual(self.project(60)['summary']['current_human_alerts'],0)
  self.assertIsNone(o.next_automatic(self.root))
 def test_repeated_failure_one_diagnostic_with_owner_and_no_gpu_retry(self):
  self.write(failed_checks=2);self.project();event=o.next_automatic(self.root)
  self.assertEqual(event['kind'],'bounded-diagnosis');self.assertIn('Owner primary',event['reason'])
  o.consume_automatic(self.root,event)
  self.write(failed_checks=3,last_seen_at=o.utc(self.t+60));self.project(60)
  self.assertIsNone(o.next_automatic(self.root))
 def test_age_wakes_bounded_investigation_not_healthy_queued_job(self):
  self.write();self.project(899);self.assertIsNone(o.next_automatic(self.root))
  self.project(901);self.assertEqual(o.next_automatic(self.root)['kind'],'bounded-diagnosis')
 def test_queued_job_and_local_coding_are_not_stalls(self):
  c.save(self.root/'control/jobs.json',{'jobs':[{'job_id':1,'status':'PENDING','submitted_at':o.utc(self.t),'deadline':o.utc(self.t+2000)}]})
  r=self.project(901);self.assertEqual(r['summary']['active_job_count'],1)
  self.assertEqual(r['incidents'],[]);self.assertIsNone(o.next_automatic(self.root))
 def test_recovery_clears_alert_and_wakes_once(self):
  self.write(status='NEEDS_EXTERNAL',requested_owner='infra',requested_action='Repair mount',impact='Developer publish',external_reason='Shared service authority')
  self.project();self.write(status='RESOLVED',last_seen_at=o.utc(self.t+10),recovery_verified_at=o.utc(self.t+10),resolution='Read/write/fsync verified')
  r=self.project(10);self.assertEqual(r['summary']['current_human_alerts'],0)
  event=o.next_automatic(self.root);self.assertEqual(event['kind'],'recovered')
  o.consume_automatic(self.root,event)
  self.project(20);self.assertIsNone(o.next_automatic(self.root))
  with self.assertRaises(ValueError):self.write(last_seen_at=o.utc(self.t-1))
 def test_devmount_failure_worker_healthy_not_global_pause(self):
  self.write(failed_checks=2)
  c.save(self.root/'control/jobs.json',{'jobs':[{'job_id':9,'status':'RUNNING','scope':'healthy worker'}]})
  r=self.project();self.assertEqual(r['summary']['state'],'WORKING');self.assertEqual(r['summary']['current_human_alerts'],0)
  self.assertIn('Independent healthy',r['summary']['next_action'])
 def test_manual_request_preserved_then_diagnostic_queued(self):
  c.save(self.root/'control/review-request.json',{'event_id':'manual-user'})
  self.write(failed_checks=2);self.project()
  self.assertEqual(c.read(self.root/'control/review-request.json')['event_id'],'manual-user')
  c.save(self.root/'control/review-request-consumed.json',{'event_id':'manual-user'})
  self.project(60);self.assertEqual(o.next_automatic(self.root)['kind'],'bounded-diagnosis')
 def test_exact_closed_attempt_and_new_attempt_and_live_job(self):
  c.save(self.root/'control/closed.json',{'request_complete':True,'rows':[{'unit_id':'u','disposition':'SKIPPED_THIS_ROUND'}]})
  h=hashlib.sha256((self.root/'control/closed.json').read_bytes()).hexdigest()
  obs={'branch_id':'memory','attempt':'old','fingerprint':'exact','unit_state':'inactive','session_running':False,'active_job_ids':[],'unknown_job_ids':[],'blocked_without_new_evidence':False,'receipt':{'ownership_released':True,'unfinished_actions':['old work'],'can_continue_without_external_change':True},'unit':'unit','session_id':'sid'}
  c.save(self.root/'control/continuation-closures.json',{'closures':[{'branch_id':'memory','attempt':'old','fingerprint':'exact','ledger':'control/closed.json','ledger_sha256':h,'covered_rows':['u']}]})
  obs['exact_closure']=o.closed_attempt(self.root,obs)
  self.assertEqual(c.classify(obs,{},self.t)['state'],'CLOSED')
  self.assertIsNone(o.closed_attempt(self.root,{**obs,'attempt':'new'}))
  self.assertEqual(c.classify({**obs,'active_job_ids':[123]}, {},self.t)['state'],'OWNED_WORKING')
  self.assertEqual(c.classify({**obs,'session_running':True}, {},self.t)['state'],'OWNED_WORKING')
 def test_terminal_array_beats_legacy_running(self):
  c.save(self.root/'control/jobs.json',{'jobs':[{'job_id':53212,'status':'RUNNING'},{'job_id':53217,'status':'SUCCEEDED'}]})
  c.save(self.root/'reports/blocker-closeout.json',{'focused_navigation_job':{'job_id':53212,'status':'RUNNING'},'focused_navigation_terminal':[{'job_id':53212,'scheduler_status':'FAILED','ended_at':o.utc(self.t)}]})
  self.assertEqual(self.project()['summary']['active_job_count'],0)
 def test_malformed_and_stale_incidents_reported_without_fake_alert(self):
  (self.root/'control/operations-incidents.json').write_text('{')
  r=self.project();self.assertEqual(r['incidents'][0]['status'],'UNKNOWN');self.assertEqual(r['summary']['current_human_alerts'],0)
  (self.root/'control/operations-incidents.json').unlink()
  self.write(last_seen_at=o.utc(self.t-8000),first_seen_at=o.utc(self.t-8000),last_progress_at=o.utc(self.t-8000))
  self.assertEqual(self.project()['incidents'][0]['freshness'],'stale')
 def test_public_secrets_sanitized_and_private_payload_omitted(self):
  self.write(title='Failure api_key=TOPSECRET Bearer abcdefgh',impact='private_goal: forbidden-goal-value')
  raw=json.dumps(self.project())
  self.assertNotIn('TOPSECRET',raw);self.assertNotIn('abcdefgh',raw);self.assertNotIn('forbidden-goal-value',raw)
 def test_no_seed_from_historical_terminal_review_new_error_audited(self):
  c.save(self.root/'control/active-review.json',{'review_id':'old','status':'completed','ended_at':o.utc(self.t-1000),'result':{'blocker':'Old NAS'}})
  self.assertEqual(self.project()['incidents'],[])
  c.save(self.root/'control/active-review.json',{'review_id':'new','status':'completed','ended_at':o.utc(self.t),'result':{'blocker':'Model protocol failure'}})
  r=self.project();self.assertEqual(r['incidents'][0]['status'],'UNKNOWN');self.assertEqual(r['summary']['current_human_alerts'],0)
  self.assertEqual(len(self.project()['incidents']),1)
 def test_same_text_new_failure_after_resolution_reopens_once(self):
  review={'review_id':'first','status':'completed','ended_at':o.utc(self.t),'result':{'blocker':'Same protocol error'}}
  c.save(self.root/'control/active-review.json',review)
  first=self.project()['incidents'][0];event=o.next_automatic(self.root);o.consume_automatic(self.root,event)
  o.upsert(self.root,{**first,'status':'RESOLVED','last_seen_at':o.utc(self.t+5),'recovery_verified_at':o.utc(self.t+5),'resolution':'Verified response corrected'})
  self.project(5)
  event=o.next_automatic(self.root)
  if event:o.consume_automatic(self.root,event)
  c.save(self.root/'control/active-review.json',{**review,'review_id':'second','ended_at':o.utc(self.t+10)})
  r=self.project(10);second=r['incidents'][0]
  self.assertEqual(second['id'],first['id']);self.assertEqual(second['attempt'],'second')
  event=o.next_automatic(self.root);self.assertEqual(event['kind'],'owner-audit');o.consume_automatic(self.root,event)
  self.project(20);self.assertIsNone(o.next_automatic(self.root))
 def test_confirmed_capacity_failure_has_specific_external_action(self):
  c.save(self.root/'control/active-review.json',{'review_id':'quota','status':'failed','ended_at':o.utc(self.t),'failure_kind':'capacity_exhausted','failure':'Provider capacity exhausted'})
  r=self.project();i=r['incidents'][0]
  self.assertEqual(i['status'],'NEEDS_EXTERNAL');self.assertTrue(i['requested_action']);self.assertTrue(i['external_reason'])
 def test_unknown_registry_and_primary_not_all_clear(self):
  c.save(self.root/'control/jobs.json',{})
  (self.root/'control/active-review.json').unlink()
  r=self.project();self.assertEqual(r['summary']['state'],'UNKNOWN');self.assertIsNone(r['summary']['active_job_count'])
 def test_old_recovery_cannot_clear_new_pod_attempt(self):
  self.write(status='RESOLVED',recovery_verified_at=o.utc(self.t),retrospective=True)
  self.write(attempt='new-pod',last_seen_at=o.utc(self.t+100),first_seen_at=o.utc(self.t+100))
  with self.assertRaises(ValueError):
   self.write(status='RESOLVED',last_seen_at=o.utc(self.t+101),recovery_verified_at=o.utc(self.t))
  with self.assertRaises(ValueError):
   self.write(attempt='new-pod',status='RESOLVED',last_seen_at=o.utc(self.t+101),recovery_verified_at=o.utc(self.t))
  self.assertEqual(self.project(102)['incidents'][0]['attempt'],'new-pod')
 def test_compact_context_is_bounded_and_history_not_replayed(self):
  c.save(self.root/'reports/operations-status.json',{'incidents':[{'id':str(i),'status':'UNKNOWN','attempted_actions':['x'*10000]} for i in range(100)],'history':[{'id':str(i),'status':'RESOLVED','attempted_actions':['x'*10000]} for i in range(100)]})
  result=o.compact(self.root)
  self.assertEqual(len(result['incidents']),12);self.assertEqual(len(result['recent_resolved']),3)
  self.assertLess(len(json.dumps(result)),3000)
 def test_retrospective_recovery_no_new_alert_or_historical_wake(self):
  self.write(status='RESOLVED',recovery_verified_at=o.utc(self.t),retrospective=True,resolution='Verified recovery')
  r=self.project();self.assertEqual(r['summary']['current_human_alerts'],0);self.assertEqual(len(r['history']),1)
  self.assertIsNone(o.next_automatic(self.root))
 def test_actual_watchdog_tick_hook_and_compact_context(self):
  self.write(failed_checks=2)
  c.save(self.root/'run.json',{'run_id':'r','deadline':'2099-01-01T00:00:00Z','limits':{'max_gpu_hours':576}})
  c.save(self.root/'control/supervisor.json',{'mode':'autonomous'})
  with patch.object(s,'ROOT',self.root),patch.object(s,'review') as review:
   s.tick(allow_review=False);review.assert_not_called();context=s.compact_context()
  self.assertIn('operations',context);self.assertEqual(context['operations']['incidents'][0]['owner'],'primary')
  self.assertIsNotNone(o.next_automatic(self.root))
 def test_concurrent_uncooperative_manual_writer_is_never_overwritten(self):
  import threading
  entered=threading.Event();written=threading.Event()
  original=o.save
  def slow_save(path,value):
   if path.parent.name=='automatic-review-requests':
    entered.set();self.assertTrue(written.wait(3))
   return original(path,value)
  def raw_manual():
   entered.wait(3)
   (self.root/'control/review-request.json').write_text(json.dumps({'event_id':'manual-racing','reason':'manual priority'}))
   written.set()
  thread=threading.Thread(target=raw_manual);thread.start()
  with patch.object(o,'save',side_effect=slow_save):
   o.queue(self.root,{'event_id':'auto-racing','reason':'auto diagnosis','created_at':o.utc(self.t)})
  thread.join(3)
  self.assertEqual(c.read(self.root/'control/review-request.json')['event_id'],'manual-racing')
  c.save(self.root/'run.json',{'run_id':'r','t0':o.utc(self.t),'phase':'evolution','deadline':'2099-01-01T00:00:00Z','limits':{'max_gpu_hours':576}})
  c.save(self.root/'control/supervisor.json',{'mode':'autonomous'})
  # This test reaches the serialized dispatch boundary after the in-flight turn.
  c.save(self.root/'control/active-review.json',{'review_id':'new','status':'completed'})
  with patch.object(s,'ROOT',self.root),patch.object(s,'profile_metadata',return_value={}),patch.object(s,'review') as review:
   s.tick();self.assertEqual(review.call_args.args[0],'manual priority')
   s.tick();self.assertEqual(review.call_args.args[0],'auto diagnosis')
  self.assertIsNone(o.next_automatic(self.root))
 def test_invalid_evidence_hash_rejected(self):
  with self.assertRaises(ValueError):self.write(evidence=[{'path':'reports/fact.json','observed_at':o.utc(self.t),'sha256':'wrong'}])

if __name__=='__main__':unittest.main()
