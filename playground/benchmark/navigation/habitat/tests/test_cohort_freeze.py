"""Synthetic prospective-cohort policy tests. No scene/model/GPU execution."""
import copy,json,sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import test_baseline_batch as fixtures
from baseline_batch import materialize,verify_trial_config,binding,digest,fixed_rows,collect,REQUIRED_GATES
from freeze import freeze_inventory,freeze_execution_cohort,validate_execution_cohort,LOCAL_EVIDENCE

class CohortFreezeTests(unittest.TestCase):
 def setUp(self):
  self.f=fixtures.BaselineBatchTests();self.f.setUp();self.addCleanup(self.f.doCleanups)
  self.root,self.plan,self.candidate=self.f.root,self.f.plan,self.f.candidate
  manifest=copy.deepcopy(self.f.manifest)
  source=self.f.write('original-archive.json',{'episodes':[u['private']['episode']for u in manifest['units']]})
  for u in manifest['units']:
   u['scene']=u['private']['episode']['scene_id'];u['source']=binding(source)
  self.inventory=freeze_inventory(manifest,self.plan,self.root/'inventory.json')
  self.candidate['status']='frozen';self.candidate['gates']={k:True for k in REQUIRED_GATES};self.candidate['sha256']=digest({k:v for k,v in self.candidate.items()if k!='sha256'})
  self.condition={'condition_id':'nav72h-local-assets-habitat033-v1','claim_scope':'local_vln_ce_like','official_equivalence':False,'runtime_version':'0.3.3','geometry_policy':'frozen_local_assets'}
  self.units=[u for u in self.inventory['units']if u['suite']=='r2r_ce'and u['cohort']=='dev']
  protocol={'suite':'r2r_ce','max_primitive_steps':500,'wall_seconds':600,'sensors':{},'metrics':{'success_distance_m':3,'stop_required':True}}
  protocol['contract_sha256']=digest(protocol);pp=self.f.write('local-protocol.json',protocol)
  effective=self.f.write('actual-effective-config.json',{'effective_contract':protocol,'habitat_sim':'0.3.3','protocol_sha256':protocol['contract_sha256'],'note':'Synthetic actual readback fixture'})
  evidence=self.f.write('existing-admission-receipt.json',{'note':'Synthetic receipt represents prior unchanged measured evidence, not new model calls'})
  ref=binding(evidence);receipts={'protocols':{'r2r_ce':{'contract_sha256':protocol['contract_sha256'],'effective_runtime':binding(effective),'evaluator':next(r for r in self.candidate['files']if r['role']=='evaluator')}},'units':{}}
  self.runtime={'units':{}}
  for u in self.units:
   uid=u['unit_id'];up=self.f.write(uid+'.original.json',{'episode':u['private']['episode']})
   env={'purpose':'local_frozen_scored','condition_sha256':digest(self.condition),'unit_path':str(up),'unit_sha256':binding(up)['sha256'],'protocol_path':str(pp),'protocol_file_sha256':binding(pp)['sha256']}
   for key in ['geometry','navmesh','stage_config','scene_instance','dataset_config','dense_gt']:
    path=self.f.write(uid+'.'+key+'.json',{'synthetic':uid+key});env[key+'_path']=str(path);env[key+'_sha256']=binding(path)['sha256']
   ep=self.f.write(uid+'.local-env.json',env);self.runtime['units'][uid]={'env_factory':'sim_env:make_env','env_config':binding(ep),'max_primitive_steps':500,'scored_admitted':False}
   receipts['units'][uid]={'source_unit_sha256':digest(u),'geometry_sha256':env['geometry_sha256'],'navmesh_sha256':env['navmesh_sha256'],'protocol_sha256':protocol['contract_sha256'],'alignment_evidence':[ref]}
  self.declaration={'cohort_id':'r2r-dev-v1','suite':'r2r_ce','cohort':'dev','condition':self.condition,'models':self.candidate['models'],'unit_ids':[u['unit_id']for u in self.units],'gate_evidence':{k:[ref]for k in LOCAL_EVIDENCE},'receipts':receipts}
 def freeze(self):
  return freeze_execution_cohort(self.inventory,self.plan,self.candidate,self.runtime,self.declaration,self.root/'cohort.json')
 def prepare(self):
  self.cohort=self.freeze()
  return materialize(self.root/'inventory.json',self.f.write('plan.json',self.plan),self.f.write('candidate.json',self.candidate),self.f.write('runtime.json',self.runtime),self.root/'prospective',scored=True,execution_cohort_path=self.root/'cohort.json')
 def test_r2r_dev_starts_with_other_suites_g1_and_holdout_pending(self):
  summary=self.prepare();self.assertEqual(summary['planned'],228);self.assertEqual(summary['prepared_habitat'],32)
  batch=json.loads((self.root/'prospective/batch.private.json').read_text());self.assertEqual(len(batch['rows']),228)
  ready=[r for r in batch['rows']if 'configuration'in r];self.assertEqual(len(ready),32);self.assertTrue(all(r['suite']=='r2r_ce'and r['cohort']=='dev'for r in ready))
  self.assertEqual(sum(r['suite']=='g1_sonic'for r in batch['rows']),48);self.assertFalse(batch['condition']['official_equivalence'])
  t,*_=verify_trial_config(ready[0]['configuration']['path']);self.assertTrue(t['scored']);self.assertEqual(t['condition_sha256'],digest(self.condition))
  self.assertEqual(collect(batch,[])['not_run'],228)
 def test_full_cohort_required_no_success_based_subset(self):
  self.declaration['unit_ids'].pop()
  with self.assertRaisesRegex(ValueError,'COMPLETE_ORIGINAL_COHORT'):self.freeze()
 def test_no_bare_passed_booleans_for_evidence(self):
  self.declaration['gate_evidence']['hardware_runtime_admission']=True
  with self.assertRaisesRegex(ValueError,'EVIDENCE_REFERENCES_REQUIRED'):self.freeze()
 def test_changed_evidence_is_rejected(self):
  ref=self.declaration['gate_evidence']['model_binding'][0];Path(ref['path']).write_text('changed')
  with self.assertRaisesRegex(ValueError,'COHORT_EVIDENCE_CHANGED'):self.freeze()
 def test_local_condition_never_claims_official_equivalence(self):
  self.declaration['condition']['official_equivalence']=True
  with self.assertRaisesRegex(ValueError,'LOCAL_CONDITION_DECLARATION'):self.freeze()
 def test_declared_sensor_readback_still_must_match(self):
  ref=self.declaration['receipts']['protocols']['r2r_ce']['effective_runtime'];value=json.loads(Path(ref['path']).read_text());value['effective_contract']['max_primitive_steps']=20;Path(ref['path']).write_text(json.dumps(value));ref.update(binding(ref['path']))
  with self.assertRaisesRegex(ValueError,'DECLARED_RUNTIME_CONTRACT_MISMATCH'):self.freeze()
 def test_source_episode_change_cannot_hide_behind_hash_update(self):
  envref=self.runtime['units'][self.units[0]['unit_id']]['env_config'];env=json.loads(Path(envref['path']).read_text());up=Path(env['unit_path']);up.write_text('{"episode":{"instruction":"different goal"}}');env['unit_sha256']=binding(up)['sha256'];Path(envref['path']).write_text(json.dumps(env));envref.update(binding(envref['path']))
  with self.assertRaisesRegex(ValueError,'ORIGINAL_EPISODE_NOT_PRESERVED'):self.freeze()
 def test_worker_checks_cohort_and_changes_after_materialization(self):
  self.prepare();batch=json.loads((self.root/'prospective/batch.private.json').read_text());row=next(r for r in batch['rows']if 'configuration'in r);uid=row['unit_id'];env=json.loads(Path(self.runtime['units'][uid]['env_config']['path']).read_text());Path(env['geometry_path']).write_text('changed')
  with self.assertRaisesRegex(ValueError,'RUNTIME_INPUT_CHANGED'):verify_trial_config(row['configuration']['path'])
 def test_prospective_ids_differ_from_prior_authoring_and_receipts_do_not_promote(self):
  self.prepare();batch=json.loads((self.root/'prospective/batch.private.json').read_text());row=next(r for r in batch['rows']if 'configuration'in r)
  old=fixed_rows(self.inventory,self.plan,self.candidate['candidate_id']);oldrow=next(r for r in old if r['unit_id']==row['unit_id']and r['model']==row['model']);self.assertNotEqual(row['trial_id'],oldrow['trial_id'])
  receipt={k:oldrow[k]for k in ['trial_id','candidate_id','model','unit_id','attempt']};receipt.update(scored=False,status='completed',finished_at='2026-09-18T00:00:00Z')
  with self.assertRaisesRegex(ValueError,'UNKNOWN_OR_DUPLICATE_RECEIPT'):collect(batch,[receipt])
 def test_worker_does_not_recheck_unexecuted_unit_files(self):
  self.prepare();batch=json.loads((self.root/'prospective/batch.private.json').read_text());ready=[r for r in batch['rows']if 'configuration'in r];row=ready[0];other=next(r for r in ready if r['unit_id']!=row['unit_id']);env=json.loads(Path(self.runtime['units'][other['unit_id']]['env_config']['path']).read_text());Path(env['geometry_path']).write_text('Other unit must fail when it executes')
  self.assertTrue(verify_trial_config(row['configuration']['path'])[0]['scored'])
  with self.assertRaisesRegex(ValueError,'RUNTIME_INPUT_CHANGED'):verify_trial_config(other['configuration']['path'])
 def test_selection_cohort_does_not_need_other_suite_runtime(self):
  self.declaration['cohort']='selection'
  with self.assertRaisesRegex(ValueError,'COMPLETE_ORIGINAL_COHORT'):self.freeze()
 def test_non_vln_scored_guard_not_silently_waived(self):
  self.declaration['suite']='unimplemented_suite'
  with self.assertRaisesRegex(ValueError,'LOCAL_COHORT_RUNTIME_NOT_IMPLEMENTED'):self.freeze()

if __name__=='__main__':unittest.main()
