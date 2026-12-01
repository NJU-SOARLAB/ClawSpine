"""Offline acceptance: native receipt wire through the real dashboard collector."""
import copy, json, subprocess, sys, time, os
from pathlib import Path
from unittest.mock import patch
from test_benchmark_cycle import BenchmarkTests, BenchmarkSupervisorTests, b, n, sv
from benchmark_trends import publish_trends
ROOT = Path(__file__).resolve().parents[2]

class AcceptanceTests(BenchmarkTests):
 def native(self, frozen, statuses=None):
  base=self.root/'private/benchmark-checkpoints'/self.cp['id'];base.mkdir(parents=True,exist_ok=True)
  configurations={};receipts=[]
  for i,row in enumerate(r for r in frozen['rows'] if r.get('availability')!='unavailable'):
   cfg={k:row[k] for k in ['trial_id','model','unit_id','candidate_id','configuration_sha256']}
   path=base/(row['trial_id']+'.json');b.save(path,cfg);configurations[row['trial_id']]={'path':str(path.relative_to(self.root)),'sha256':b.sha(path)}
   status,success=(statuses or {}).get(i,('completed',int(row['arm']=='candidate')))
   receipt={**cfg,'finished_at':b.utc(self.now+4+i),'wire':[{'at':b.utc(self.now+2)}],
    'inputs_unchanged':True,'prompt_wire_verified':True,'model_binding_verified':True,'released':True,'admitted':True,'scored':True,
    'status':status,'body_receipt':{'status':status,'metrics':{'success':success,'spl':.5,'ndtw':.6,'distance_to_goal':2.5}}}
   rp=base/(row['trial_id']+'-receipt.json');b.save(rp,receipt);receipts.append({'path':str(rp.relative_to(self.root)),'sha256':b.sha(rp)})
  b.save(base/'materialization.private.json',{'configurations':configurations})
  n.ingest_receipts(self.root,frozen,{'receipts':receipts})
  return receipts
 def test_timeout_success_raw_and_collection(self):
  v=self.freeze_value();receipts=self.native(v,{0:('timeout',1),1:('model_incomplete',1),2:('timeout',0)})
  events=[json.loads(x) for x in (self.root/v['event_sources'][0]).read_text().splitlines()]
  done=[e for e in events if e['type']=='trial_finished']
  for i in [0,1]:
   self.assertEqual(done[i]['payload']['status'],'invalidated');self.assertFalse(done[i]['payload']['scored'])
   self.assertIsNone(done[i]['payload']['success']);self.assertEqual(done[i]['payload']['observed_success'],1)
   self.assertEqual(done[i]['payload']['metrics']['spl'],.5)
   self.assertEqual(done[i]['occurred_at'],b.read(self.root/receipts[i]['path'])['finished_at'])
  self.assertEqual(done[2]['payload']['status'],'timed_out');self.assertFalse(done[2]['payload']['success'])
  result=n.collect_events(self.root,v);self.assertEqual(result['valid'],6);self.assertEqual(result['rows'][0]['observed_metrics']['spl'],.5)
 def test_native_schedule_uses_all_rows_with_bounded_lanes(self):
  commands=[{'trial_id':str(i),'required_seconds':770} for i in range(120)]
  result=n.schedule_commands(commands,{'gpus':8,'wall_seconds':21600},.3)
  self.assertEqual(result['logical_shards'],120);self.assertEqual(len({c['trial_id'] for c in commands}),120)
  self.assertEqual(set(c['gpu_lane'] for c in commands),set(range(8)))
  self.assertLess(result['required_wall_seconds_with_margin'],21600)
  with self.assertRaisesRegex(ValueError,'SCHEDULE_EXCEEDS'):n.schedule_commands(commands,{'gpus':4,'wall_seconds':21600},.3)
 def test_direct_timeout_success_contradiction(self):
  v=self.freeze_value();self.events(v,mutate=lambda e:e['payload'].update(status='timed_out',success=True))
  self.assertEqual(n.collect_events(self.root,v)['valid'],0)
 def test_budget_amendment_preserves_claim_and_history(self):
  work=b.dispatch(self.root);b.claim(self.root,work,'original-owner')
  before=b.state_read(self.root)['checkpoints'][0];original=(self.root/before['plan']['path']).read_bytes()
  after=b.amend_budget(self.root,self.cp['id'],self.now+1)
  self.assertEqual(after['claims'],before['claims']);self.assertEqual(after['active_claim'],before['active_claim']);self.assertEqual(after['revision'],before['revision'])
  self.assertEqual((self.root/before['plan']['path']).read_bytes(),original);self.assertEqual(b.plan(self.root,after)['budget']['gpus'],8)
  self.freeze()
  with self.assertRaisesRegex(ValueError,'PREFREEZE'):b.amend_budget(self.root,self.cp['id'])
 def test_budget_amendment_blocked_no_claim_and_registered_job_boundary(self):
  state=b.state_read(self.root);state['checkpoints'][0].update(status='blocked',active_claim=None);b.save(self.root/b.STATE,state)
  self.assertEqual(b.amend_budget(self.root,self.cp['id'])['status'],'blocked')
  b.save(self.root/'control/jobs.json',{'jobs':[{'checkpoint_id':self.cp['id'],'status':'RUNNING'}]})
  with self.assertRaisesRegex(ValueError,'PREFREEZE'):b.amend_budget(self.root,self.cp['id'])
 def test_capacity_lifecycle_margin_actual_occupancy_and_reserve(self):
  p=copy.deepcopy(self.plan);p['budget']['gpus']=8
  cap=b.workload_capacity(self.root,p,self.now);self.assertEqual(cap['available_gpus'],8)
  self.assertAlmostEqual(cap['required_gpu_hours_with_margin'],8*171/3600*1.3)
  b.save(self.root/'control/jobs.json',{'jobs':[{'run_id':'test','gpus':5,'status':'RUNNING'}]})
  self.assertEqual(b.workload_capacity(self.root,p,self.now)['available_gpus'],3)
  self.assertFalse(b.workload_capacity(self.root,p,self.now+28999)['full_executable_fits'])
 def collector(self):
  script="""import {Collector} from './dashboard/src/collector.mjs';import {buildBenchmarkHistory} from './dashboard/src/benchmark-history.mjs';const c=new Collector(process.argv[1]);try{c.collect();const s=c.snapshot;s.generated_at=process.argv[2];console.log(JSON.stringify({points:s.evolution.points,groups:s.evolution.groups,history:buildBenchmarkHistory(s)}));}finally{c.close();}"""
  p=subprocess.run([str(ROOT/'dashboard/node_modules/node/bin/node'),'--input-type=module','-e',script,str(self.root),b.utc(self.now+100)],cwd=ROOT,capture_output=True,text=True,timeout=30)
  self.assertEqual(p.returncode,0,p.stderr);return json.loads(p.stdout)
 def test_native_receipt_to_collector_to_history_complete_suite_with_missing_g1(self):
  run=b.read(self.root/'run.json');run.update(t0=b.utc(self.now-3600),models=self.inventory['models'],stage_id='evolution',baseline_candidate_id='control',status='running');b.save(self.root/'run.json',run)
  inv=copy.deepcopy(self.inventory);inv['suites'].append({'suite':'G1','selection':1})
  inv['rows'] += [{'row_id':'g1'+m,'scope':'selection','suite':'G1','model':m,'unit_id':None,'planned_slot':'g1','wall_seconds':600,'task_sha256':None} for m in inv['models']];inv['planned']=len(inv['rows'])
  b.save(self.root/'control/inventory.json',inv);self.inventory=inv;self.cfg['inventory']=b.ref(self.root,'control/inventory.json')
  v=self.freeze_value()
  for r in v['rows']:
   if r['suite']=='G1':r.update(availability='unavailable',reason='frozen task unavailable',trial_id=None)
  # Distinct integrated candidate source is allowed; no B0 deployment equality flags.
  v['artifacts']['candidate']['source_revision']='algorithm-v2';v['artifacts']['candidate']['sha256']=b.digest({k:x for k,x in v['artifacts']['candidate'].items() if k!='sha256'})
  for r in v['rows']:
   if r['arm']=='candidate':r['candidate_sha256']=v['artifacts']['candidate']['sha256']
  state=b.state_read(self.root);c=state['checkpoints'][0];b.save(self.root/'control/frozen.json',v);c['freeze']=b.ref(self.root,'control/frozen.json')
  self.assertEqual(publish_trends(self.root,state)['points'],[]);self.assertEqual(self.collector()['points'],[])
  self.native(v);collection=n.collect_events(self.root,v);self.assertFalse(collection['full_comparable'])
  b.save(self.root/'control/collection.json',collection);c['collection']=b.ref(self.root,'control/collection.json')
  projection=publish_trends(self.root,state);self.assertEqual(projection['gaps'],[]);self.assertEqual(len(projection['points']),4)
  result=self.collector();self.assertEqual(len(result['points']),4);self.assertEqual(result['history']['summary']['measured'],2)
  self.assertEqual(result['history']['summary']['improved'],2)
  for p in result['points']:
   self.assertFalse(p['formal_promotion']);self.assertEqual(p['metrics']['ne'],2.5);self.assertEqual(p['metrics']['ndtw'],.6)
  if os.environ.get('BENCHMARK_ACCEPTANCE_WITNESS'):
   b.save(Path(os.environ['BENCHMARK_ACCEPTANCE_WITNESS']),{'kind':'offline_native_receipt_fixture_not_live_benchmark','native_receipts':8,'unavailable_g1_paired_rows':4,'collection':collection,'public_projection':projection,'collector_history':result})
  # Source mutation invalidates the public projection at the consumer.
  b.save(self.root/'control/collection.json',{**collection,'changed':True});self.assertEqual(self.collector()['points'],[])
 def test_partial_group_never_scores(self):
  v=self.freeze_value();self.events(v,missing=v['rows'][0]['trial_id']);result=n.collect_events(self.root,v)
  state=b.state_read(self.root);c=state['checkpoints'][0]
  b.save(self.root/'control/frozen.json',v);b.save(self.root/'control/collection.json',result)
  c.update(freeze=b.ref(self.root,'control/frozen.json'),collection=b.ref(self.root,'control/collection.json'))
  projection=publish_trends(self.root,state)
  self.assertEqual(len(projection['points']),2);self.assertTrue(all(p['model']=='deepseek' for p in projection['points']))

class CapAcceptanceTests(BenchmarkSupervisorTests):
 def test_real_child_stops_at_benchmark_owner_cap(self):
  original=subprocess.Popen
  def fake(args,**kwargs):return original([sys.executable,'-c','import sys,time;sys.stdin.read();time.sleep(8)'],**kwargs)
  work={'checkpoint_id':'fixture','phase':'integration','wall_seconds':.05}
  started=time.monotonic()
  with patch.object(sv.subprocess,'Popen',side_effect=fake),patch('benchmark_cycle.claim'),patch('benchmark_cycle.prompt',return_value='offline'),patch('benchmark_cycle.finish',return_value={'status':'blocked'}):
   result=sv.review('bounded benchmark fixture',benchmark_work=work)
  self.assertEqual(result['failure'],'deadline_or_review_cap');self.assertLess(time.monotonic()-started,4)
