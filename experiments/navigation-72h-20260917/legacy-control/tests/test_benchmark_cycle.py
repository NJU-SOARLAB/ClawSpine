"""CPU-only outer lifecycle, native identity, coverage and supervisor integration."""
import copy
import importlib
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import benchmark_cycle as b
import navigation_benchmark as n
from test_supervisor_profile import ProfileTests, sv


class BenchmarkTests(unittest.TestCase):
 def setUp(self):
  temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup);self.root=Path(temp.name)
  for x in ['control','reports','results/events']:(self.root/x).mkdir(parents=True)
  self.now=time.time();self.deadline=b.utc(self.now+36000)
  b.save(self.root/'run.json',{'run_id':'test','deadline':self.deadline,'limits':{'max_concurrent_gpus':8,'max_gpu_hours':576}})
  b.save(self.root/'control/supervisor.json',{'mode':'autonomous'})
  b.save(self.root/'control/jobs.json',{'jobs':[]})
  b.save(self.root/'control/source.json',{'source':1})
  self.source=b.ref(self.root,'control/source.json')
  self.inventory={'planned':4,'models':['qwen','deepseek'],'suites':[{'suite':'R2R-CE','selection':2}],
    'rows':[{'row_id':str(i)+m,'scope':'selection','suite':'R2R-CE','model':m,'unit_id':str(i),'planned_slot':str(i),'wall_seconds':1,'task_sha256':'a'*64} for i in range(2) for m in ['qwen','deepseek']]}
  b.save(self.root/'control/inventory.json',self.inventory)
  self.cfg={'enabled':True,'inventory':b.ref(self.root,'control/inventory.json'),'cadence_anchor_at':b.utc(self.now),
   'max_dev_cycles':3,'max_dev_seconds':14400,'final_reserve_seconds':7200,'budget':{'gpu_hours':60,'gpus':4,'wall_seconds':21600,'owner_turn_seconds':1800},
   'stage_checkpoints':[{'id':'selection','due_at':b.utc(self.now-1)}], 'comparison_policy':{'kind':'full'},
   'adapter':{'materializer':self.source,'worker':self.source}}
  b.save(self.root/b.CONFIG,self.cfg);b.project(self.root,self.now)
  self.cp=b.state_read(self.root)['checkpoints'][0];self.plan=b.plan(self.root,self.cp)
 def freeze_value(self):
  arts={}
  for arm in ['control','candidate']:
   a={'status':'integrated_frozen','models':self.inventory['models'],'files':[{'role':r,**self.source}for r in n.ROLES],'native_candidate_sha256':'b'*64}
   a['sha256']=b.digest(a);arts[arm]=a
  rows=[]
  for original in self.inventory['rows']:
   for arm in arts:
    rows.append({**original,'arm':arm,'trial_id':original['row_id']+arm,'availability':'ready','candidate_id':arm,
     'candidate_sha256':arts[arm]['sha256'],'configuration_sha256':'c'*64,'condition_sha256':b.digest({'condition_id':'test'}),
     'evaluator_sha256':self.source['sha256'],'evaluator':self.source,'observation_sha256':self.source['sha256'],'observation':self.source,
     'required_metrics':['spl']})
  return {'checkpoint_id':self.cp['id'],'run_id':'test','generation':1,'scope':'selection','inventory':self.cfg['inventory'],'models':self.inventory['models'],
    'decision_rule':self.cfg['comparison_policy'],'artifacts':arts,'rows':rows,'frozen_at':b.utc(self.now+1),
    'condition':{'condition_id':'test'},'event_sources':['results/events/integrated-benchmark-native.jsonl']}
 def freeze(self):
  v=self.freeze_value();b.update(self.root,self.cp['id'],'freeze',v,current=self.now+1);return v
 def events(self,frozen,missing=None,mutate=None):
  rows=[]
  for r in frozen['rows']:
   if r['trial_id']==missing:continue
   for kind in ['trial_admitted','trial_finished']:
    e={'event_id':r['trial_id']+kind,'type':kind,'attempt_id':r['trial_id'],'run_id':'test','split':'selection','model':r['model'],
     'candidate_id':r['candidate_id'],'suite':r['suite'],'episode_id':r['unit_id'],'occurred_at':b.utc(self.now+2),
     'payload':{'configuration_sha256':r['configuration_sha256'],'condition_sha256':r['condition_sha256'],
      'scored':True,'status':'completed','success':r['arm']=='candidate','released':True,'receipt_sha256':'e'*64,'metrics':{'spl':0.5}}}
    if mutate:mutate(e)
    rows.append(e)
  (self.root/frozen['event_sources'][0]).write_text(''.join(json.dumps(e)+'\n' for e in rows))
 def test_project_restart_idempotent(self):
  first=b.read(self.root/b.STATE);b.project(self.root,self.now+100);importlib.reload(b);b.project(self.root,self.now+200)
  self.assertEqual(first,b.read(self.root/b.STATE))
 def test_claim_is_once_and_completion_not_benchmark(self):
  w=b.dispatch(self.root);b.claim(self.root,w,'turn')
  with self.assertRaises(ValueError):b.claim(self.root,w,'second')
  b.finish(self.root,w,{'review_id':'turn','status':'completed'},self.root)
  self.assertTrue(b.dispatch(self.root)['blocked']);self.assertEqual(b.state_read(self.root)['checkpoints'][0]['status'],'blocked')
 def test_inflight_turn_defers_then_dispatches(self):
  b.save(self.root/'control/active-review.json',{'status':'running'});self.assertEqual(b.dispatch(self.root)['status'],'in_flight_turn')
  b.save(self.root/'control/active-review.json',{'status':'completed'});self.assertEqual(b.dispatch(self.root)['phase'],'integration')
 def test_changed_artifact_rejected(self):
  v=self.freeze_value();b.save(self.root/'control/source.json',{'source':2})
  with self.assertRaisesRegex(ValueError,'FROZEN_ARTIFACT'):n.validate_freeze(self.root,self.plan,v)
 def test_changed_candidate_hash_rejected(self):
  v=self.freeze_value();v['artifacts']['candidate']['native_candidate_sha256']='f'*64
  with self.assertRaisesRegex(ValueError,'HASH_BINDING'):n.validate_freeze(self.root,self.plan,v)
 def test_full_coverage_including_unavailable(self):
  v=self.freeze_value();v['rows'].pop()
  with self.assertRaisesRegex(ValueError,'COVERAGE'):n.validate_freeze(self.root,self.plan,v)
  v=self.freeze_value();v['rows'][0].update(availability='unavailable',reason='missing',trial_id=None)
  n.validate_freeze(self.root,self.plan,v);self.assertFalse(n.collect_events(self.root,v)['full_comparable'])
 def test_no_cross_scope_or_model_merge(self):
  for field,value in [('scope','dev'),('model','other')]:
   v=self.freeze_value();v['rows'][0][field]=value
   with self.assertRaisesRegex(ValueError,'ROW_IDENTITY'):n.validate_freeze(self.root,self.plan,v)
 def test_missing_invalid_and_mismatch_results(self):
  v=self.freeze_value();self.events(v,missing=v['rows'][0]['trial_id']);self.assertFalse(n.collect_events(self.root,v)['full_comparable'])
  for mutate in [lambda e:e.update(model='other'),lambda e:e.update(split='dev'),lambda e:e['payload'].update(success=None),lambda e:e['payload'].update(metrics={'spl':float('nan')})]:
   self.events(v,mutate=mutate);self.assertFalse(n.collect_events(self.root,v)['full_comparable'])
 def test_full_groups_and_keep_gate(self):
  v=self.freeze();self.events(v);result=n.collect_events(self.root,v)
  self.assertTrue(result['full_comparable']);self.assertEqual(len(result['groups']),2);self.assertTrue(result['nonregression_and_gain'])
  state=b.state_read(self.root);c=state['checkpoints'][0];b.save(self.root/'control/collection.json',result)
  c.update(status='decision_ready',collection=b.ref(self.root,'control/collection.json'));b.save(self.root/b.STATE,state)
  request={'decision':'keep','reason':'all groups nonregress','next_action':'final freeze','evidence':[self.source]}
  b.update(self.root,c['id'],'decide',request);self.assertEqual(b.update(self.root,c['id'],'decide',request)['status'],'decided')
 def test_lifecycle_never_scores(self):
  v=self.freeze_value();self.events(v,mutate=lambda e:e.update(type='candidate'))
  self.assertEqual(n.collect_events(self.root,v)['valid'],0)
 def test_no_keep_without_collection(self):
  with self.assertRaisesRegex(ValueError,'EVENT_GATE'):
   b.update(self.root,self.cp['id'],'decide',{'decision':'keep'})
 def test_inconclusive_retains_full_inventory(self):
  c=b.update(self.root,self.cp['id'],'decide',{'decision':'inconclusive','reason':'missing integration','next_action':'final frozen parent','evidence':[self.source]})
  self.assertEqual(c['status'],'incomplete');self.assertEqual(b.read(self.root/b.REPORT)['checkpoints'][0]['comparison_planned'],8)
 def test_deadline_reserve(self):
  self.freeze()
  with self.assertRaisesRegex(ValueError,'RESOURCE_RESERVE'):
   b.update(self.root,self.cp['id'],'start',{'reservation':{'gpu_hours':1,'gpus':1,'wall_seconds':1000},'deadline':self.deadline},current=self.now+29000)
 def test_resource_cap_and_existing_reservations(self):
  self.freeze();b.save(self.root/'control/jobs.json',{'jobs':[{'run_id':'test','gpus':1,'status':'FAILED','reserved_gpu_hours':575}]})
  with self.assertRaisesRegex(ValueError,'RESOURCE_RESERVE'):
   b.update(self.root,self.cp['id'],'start',{'reservation':{'gpu_hours':2,'gpus':1,'wall_seconds':1000},'deadline':self.deadline},current=self.now+2)
  self.assertEqual(b.read(self.root/'control/jobs.json')['jobs'][0]['reserved_gpu_hours'],575)
 def test_failed_materialization_retains_reserve(self):
  self.freeze()
  with patch.object(n,'materialize',side_effect=ValueError('missing')):
   with self.assertRaises(ValueError):b.update(self.root,self.cp['id'],'start',{'reservation':{'gpu_hours':2,'gpus':2,'wall_seconds':1000},'deadline':self.deadline},current=self.now+2)
  c=b.state_read(self.root)['checkpoints'][0];self.assertEqual(c['reserved_gpu_hours'],2);self.assertEqual(c['status'],'blocked')
 def test_materializer_is_real_start_dispatch_target(self):
  self.freeze()
  with patch.object(n,'materialize',return_value={'prepared':8,'submitted':False}) as native:
   c=b.update(self.root,self.cp['id'],'start',{'reservation':{'gpu_hours':2,'gpus':2,'wall_seconds':1000},'deadline':self.deadline},current=self.now+2)
   native.assert_called_once();self.assertEqual(c['status'],'running')
 def test_holdout_path_and_symlink_rejected(self):
  (self.root/'private').mkdir();b.save(self.root/'private/answers.json',{'answer':1});(self.root/'control/alias.json').symlink_to(self.root/'private/answers.json')
  for p in ['private/answers.json','control/alias.json','../answers.json']:
   with self.assertRaises(ValueError):b.public_path(self.root,p)
 def test_operator_pause_and_explicit_stop(self):
  b.save(self.root/'control/supervisor.json',{'mode':'autonomous','pause_current':True});self.assertIsNone(b.dispatch(self.root))
  b.update(self.root,self.cp['id'],'stop',{});b.project(self.root,self.now+9999);self.assertEqual(b.research_barrier(self.root),'explicit_benchmark_operator_stop')
 def test_failed_dormant_candidate_not_offer(self):
  state=b.state_read(self.root);state['checkpoints'][0]['status']='incomplete';b.save(self.root/b.STATE,state)
  for status in ['failed','dormant','improved','closed']:
   b.save(self.root/'control/benchmark-candidate-offer.json',{'status':status,'artifact':self.source});b.project(self.root,self.now+2)
   self.assertEqual(len(b.state_read(self.root)['checkpoints']),1)
 def test_native_receipt_event_chain_and_repeat(self):
  v=self.freeze_value();base=self.root/'private/benchmark-checkpoints'/self.cp['id'];base.mkdir(parents=True)
  configurations={};receipts=[]
  for row in v['rows']:
   cfg={k:row[k]for k in ['trial_id','model','unit_id','candidate_id','configuration_sha256']}
   path=base/(row['trial_id']+'.json');b.save(path,cfg);configurations[row['trial_id']]={'path':str(path.relative_to(self.root)),'sha256':b.sha(path)}
   receipt={**cfg,'finished_at':b.utc(self.now+4),'wire':[{'at':b.utc(self.now+2)}],
    'inputs_unchanged':True,'prompt_wire_verified':True,'model_binding_verified':True,'released':True,'admitted':True,'scored':True,
    'status':'completed','body_receipt':{'status':'completed','metrics':{'success':int(row['arm']=='candidate'),'spl':0.5}}}
   rp=base/(row['trial_id']+'-receipt.json');b.save(rp,receipt);receipts.append({'path':str(rp.relative_to(self.root)),'sha256':b.sha(rp)})
  b.save(base/'materialization.private.json',{'configurations':configurations})
  n.ingest_receipts(self.root,v,{'receipts':receipts});before=(self.root/v['event_sources'][0]).read_bytes()
  n.ingest_receipts(self.root,v,{'receipts':receipts});self.assertEqual(before,(self.root/v['event_sources'][0]).read_bytes())
  self.assertTrue(n.collect_events(self.root,v)['full_comparable']);self.assertNotIn(b'private/',before)
  receipts[0]['sha256']='0'*64
  with self.assertRaises(ValueError):n.ingest_receipts(self.root,v,{'receipts':receipts})
 def test_duplicate_conflicting_event_invalidates(self):
  v=self.freeze_value();self.events(v);p=self.root/v['event_sources'][0];rows=p.read_text().splitlines();changed=json.loads(rows[-1]);changed['payload']['success']=False
  with p.open('a')as stream:stream.write(json.dumps(changed)+'\n')
  self.assertFalse(n.collect_events(self.root,v)['full_comparable'])
 def test_selection_cap_cannot_underreserve(self):
  self.freeze()
  with self.assertRaisesRegex(ValueError,'EXCEEDS_RESERVED_CAPS'):
   b.update(self.root,self.cp['id'],'start',{'reservation':{'gpu_hours':0.01,'gpus':1,'wall_seconds':1000},'deadline':self.deadline},current=self.now+2)
 def test_final_reserve_prevents_new_dev(self):
  state=b.state_read(self.root);state['checkpoints'][0]['status']='incomplete';b.save(self.root/b.STATE,state)
  self.assertEqual(b.research_barrier(self.root,self.now+29000),'final_freeze_time_reserved')
 def test_final_due_wakes_blocked_once(self):
  state=b.state_read(self.root);state['checkpoints'][0]['status']='blocked';b.save(self.root/b.STATE,state)
  cfg=self.cfg;cfg['stage_checkpoints'].append({'id':'final-artifact-freeze','due_at':b.utc(self.now+10)});b.save(self.root/b.CONFIG,cfg)
  b.project(self.root,self.now+11);self.assertEqual(b.dispatch(self.root)['phase'],'finalization');rev=b.state_read(self.root)['checkpoints'][0]['revision']
  b.project(self.root,self.now+12);self.assertEqual(b.state_read(self.root)['checkpoints'][0]['revision'],rev)


class BenchmarkSupervisorTests(ProfileTests):
 def test_benchmark_precedes_research_and_oversight(self):
  w={'reason':'full benchmark','task_kind':'development','research_effort':None,'phase':'integration'}
  with patch('benchmark_cycle.dispatch',return_value=w),patch.object(sv,'review') as review,patch('oversight_dispatch.next_task') as other:
   sv.tick();self.assertEqual(review.call_args.kwargs['benchmark_work'],w);other.assert_not_called()
 def test_manual_request_retained_priority(self):
  sv.save(self.root/'control/review-request.json',{'event_id':'operator','reason':'manual','task_kind':'repair'})
  with patch('benchmark_cycle.dispatch',return_value={'blocked':True}) as queued,patch.object(sv,'review') as review:
   sv.tick();self.assertEqual(review.call_args.args[0],'manual');queued.assert_not_called()
 def test_benchmark_barrier_preserves_oversight_request(self):
  with patch('benchmark_cycle.dispatch',return_value={'blocked':True}),patch.object(sv,'review') as review,patch('oversight_dispatch.next_task') as next_work:
   sv.tick();review.assert_not_called();next_work.assert_not_called()

if __name__=='__main__':unittest.main()
