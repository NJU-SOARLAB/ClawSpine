import json,sys,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import model_routing as mr
import supervisor as sv
from test_supervisor_profile import ProfileTests, sv
class RoutingTests(unittest.TestCase):
 def test_complete_routes_and_unknown_mixed(self):
  for k in ['development','repair','code','prompt','complex_fault',None,'mixed','unknown',{},[]]:
   c=mr.select({},k);self.assertEqual((c['model'],c['reasoning_effort']),('gpt-6-astra','high'))
  self.assertEqual(mr.select({},'analysis')['model'],'gpt-5.6-terra')
  self.assertEqual(mr.select({},'analysis')['reasoning_effort'],'high')
  self.assertEqual(mr.select({},'coordination')['model'],'gpt-5.6-sol')
  self.assertEqual(mr.select({},'coordination')['reasoning_effort'],'medium')
 def test_science_escalation_and_no_unbudgeted_ultra(self):
  self.assertEqual(mr.select({},'science','xhigh')['reasoning_effort'],'xhigh')
  for k,e in [('analysis','xhigh'),('science','ultra'),('development','xhigh')]:
   with self.assertRaises(ValueError):mr.select({},k,e)
 def test_scripts_never_wake_models(self):
  for k in mr.SCRIPT_TASKS:
   with self.assertRaises(ValueError):mr.select({},k)
 def test_cheaper_roles_handoff_to_code_and_science(self):
  for k in ['analysis','coordination']:
   self.assertIn('Do not edit code',mr.role_prompt(mr.select({},k)))
   self.assertEqual(mr.select({},mr.next_kind({'next_task_kind':'development'}))['model'],'gpt-6-astra')
   self.assertEqual(mr.next_kind({'next_task_kind':k,'requires_code':True}),'development')
   self.assertEqual(mr.next_kind({'next_task_kind':'science'}),'science')
 def test_primary_mapping_stays_exact(self):
  self.assertEqual(mr.session_key('evolution',mr.select({},'science')),'evolution')
  self.assertEqual(mr.session_key('evolution',mr.select({},'coordination')),'evolution:coordination')
  self.assertEqual(mr.session_key('evolution',mr.select({},'analysis')),'evolution:analysis')
 def test_incremental_usage_model_switch_duplicate_and_history(self):
  with tempfile.TemporaryDirectory() as d,patch.object(sv,'ROOT',Path(d)):
   r=Path(d);(r/'control/reviews/old').mkdir(parents=True)
   sv.save(r/'run.json',{'run_id':'test','phase':'evolution'})
   sv.save(r/'control/reviews/old/completion.json',{'review_id':'old','session_id':'same','ended_at':'2026-01-01','model':'gpt-6-astra','usage':{'input_tokens':100,'output_tokens':10}})
   sv.emit_usage('new',{'input_tokens':120,'output_tokens':15},'gpt-5.6-terra','same','krill')
   sv.emit_usage('new',{'input_tokens':120,'output_tokens':15},'gpt-5.6-terra','same','krill')
   sv.emit_usage('next',{'input_tokens':130,'output_tokens':17},'gpt-6-astra','same','krill')
   rows=[json.loads(x) for x in (r/'results/events/codex-supervisor.jsonl').read_text().splitlines()]
   self.assertEqual([x['model'] for x in rows],['gpt-5.6-terra','gpt-6-astra'])
   self.assertEqual([x['payload']['input_tokens'] for x in rows],[20,10])
   self.assertEqual(sv.read(r/'control/reviews/old/completion.json')['model'],'gpt-6-astra')
   with self.assertRaises(ValueError):sv.emit_usage('bad',{})
class RuntimeRouteTests(ProfileTests):
 def test_compact_context_transfers_bounded_handoff_without_bulk_snapshot(self):
  sv.save(self.root/'reports/report_snapshot.json',{'snapshot_id':'test','usage':{'large':list(range(10000))},'notes':['irrelevant']*10000})
  sv.save(self.root/'control/active-review.json',{'result':{'summary':'bounded current work','next_task_kind':'analysis','next_actions':['Compute fixed denominator'],'evidence_paths':['control/frozen-counts.json']}})
  value=sv.compact_context()
  self.assertEqual(value['previous_result']['evidence_paths'],['control/frozen-counts.json'])
  self.assertNotIn('large',json.dumps(value));self.assertLess(len(json.dumps(value)),8000)
 def test_role_model_override_with_same_provider(self):
  for k in ['analysis','coordination']:
   cfg=mr.select(self.cfg,k);args=sv.codex_command(cfg,self.root/'work')
   self.assertEqual(args[args.index('-m')+1],cfg['model'])
   self.assertEqual(args[1:3],['--profile','krill'])
  with self.assertRaises(sv.CodexProfileError):sv.codex_command({**self.cfg,'model':'invented-gpt6-terra'},self.root/'work')
 def test_scheduled_contract_dispatches_real_role_argument(self):
  sv.save(self.root/'control/active-review.json',{'next_review_at':'2020-01-01T00:00:00Z','result':{'next_task_kind':'analysis','next_actions':['summarize closed counts']}})
  with patch.object(sv,'review') as review:sv.tick()
  self.assertEqual(review.call_args.args[1],'analysis')
 def test_manual_request_precedes_automatic_role(self):
  import operations_recovery as ops
  sv.save(self.root/'control/review-request.json',{'event_id':'manual','reason':'repair now','task_kind':'repair'})
  ops.queue(self.root,{'event_id':'auto','reason':'summarize','task_kind':'coordination'})
  with patch.object(sv,'review') as review:sv.tick()
  self.assertEqual(review.call_args.args[1],'repair')
  self.assertEqual(ops.next_automatic(self.root)['event_id'],'auto')
 def test_role_turn_keeps_primary_then_hands_development_back_to_original_sid(self):
  import subprocess
  original=subprocess.Popen;commands=[]
  def child(args,**kwargs):
   commands.append(args)
   role=args[args.index('-m')+1]!='gpt-6-astra'
   sid='role-test-sid' if role else self.sessions['baseline']['session_id']
   out=args[args.index('-o')+1]
   result={'summary':'Found bounded code fix','next_task_kind':'development','next_actions':['Fix parser in owned file with fixture'],'next_review_minutes':5}
   events=[{'type':'thread.started','thread_id':sid},{'type':'turn.completed','usage':{'input_tokens':10,'output_tokens':2}}]
   code='import json,sys,pathlib;sys.stdin.read();pathlib.Path('+repr(out)+').write_text('+repr(json.dumps(result))+');[print(json.dumps(e),flush=True) for e in '+repr(events)+']'
   return original([sys.executable,'-c',code],**kwargs)
  with patch.object(sv.subprocess,'Popen',side_effect=child):
   first=sv.review('read-only analysis','analysis')
   self.assertIn('No source-bound statistics available',first['result']['summary'])
   self.assertNotIn('Found bounded code fix',first['result']['summary'])
   self.assertEqual(first['result']['next_task_kind'],'development')
   self.assertEqual(first['result']['next_actions'],['Fix parser in owned file with fixture'])
   work=self.root/'control/reviews'/first['review_id']
   self.assertEqual(sv.read(work/'analysis-result.json')['summary'],'Found bounded code fix')
   self.assertEqual(sv.read(work/'analysis-validation.json')['structured_status'],'failed')
   self.assertLess(sv.epoch(first['next_review_at'])-sv.epoch(first['ended_at']),1)
   mapping=sv.read(self.root/'control/phase-sessions.json')
   self.assertEqual(mapping['baseline'],self.sessions['baseline'])
   self.assertEqual(mapping['baseline:analysis']['session_id'],'role-test-sid')
   second=sv.review('bounded code fix',mr.next_kind(first['result']))
  self.assertEqual(second['model'],'gpt-6-astra');self.assertEqual(second['reasoning_effort'],'high')
  self.assertEqual(second['session_id'],self.sessions['baseline']['session_id'])
  self.assertEqual(commands[1][-3:],['resume',self.sessions['baseline']['session_id'],'-'])
 def test_unavailable_cheaper_backend_is_scoped_without_subscription_fallback(self):
  import subprocess
  original=subprocess.Popen;commands=[]
  def child(args,**kwargs):
   commands.append(args)
   events=[{'type':'thread.started','thread_id':'role-test-sid'},{'type':'turn.failed','error':{'message':'requested model is unsupported by krill'}}]
   code='import json,sys;sys.stdin.read();[print(json.dumps(e),flush=True) for e in '+repr(events)+']'
   return original([sys.executable,'-c',code],**kwargs)
  with patch.object(sv.subprocess,'Popen',side_effect=child):result=sv.review('role test','analysis')
  self.assertEqual(len(commands),1);self.assertEqual(commands[0][1:3],['--profile','krill'])
  self.assertEqual(result['status'],'failed');self.assertEqual(result['result']['next_task_kind'],'development')
  self.assertEqual(sv.read(self.root/'control/supervisor.json')['mode'],'autonomous')
  self.assertTrue((self.root/'control/role-blocks/analysis.json').exists())
if __name__=='__main__':unittest.main()
