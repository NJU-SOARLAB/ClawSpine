"""Synthetic OVON prospective-cohort gates; no simulator/model execution."""
import copy,json,sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import test_cohort_freeze as fixtures
from baseline_batch import binding,digest,materialize,verify_trial_config
from suite_env import validate_suite_runtime_purpose,declared_suite_runtime_contract

class OVONCohortTests(unittest.TestCase):
 def setUp(self):
  self.base=fixtures.CohortFreezeTests();self.base.setUp();self.addCleanup(self.base.doCleanups)
  b=self.base;self.root=b.root
  self.units=[u for u in b.inventory['units']if u['suite']=='hm3d_ovon'and u['cohort']=='dev']
  goals=[{'object_id':str(i),'view_points':[{'agent_state':{'position':[i,0,1]}},{'agent_state':{'position':[i,0,2]}}]}for i in range(2)]
  for u in self.units:u['private']['resolved_goals']=copy.deepcopy(goals)
  b.inventory['inventory_sha256']=digest({k:v for k,v in b.inventory.items()if k!='inventory_sha256'});b.f.write('inventory.json',b.inventory)
  p={'suite':'hm3d_ovon','wall_seconds':600,'max_primitive_steps':500,'sensors':{},'actions':['MOVE_FORWARD','TURN_LEFT','TURN_RIGHT','STOP'],'metrics':{'distance_to':'VIEW_POINTS','stop_required':True,'success_distance_m':.1}}
  p['sensors']={'rgb':{'width':360,'height':640,'hfov_degrees':42,'position_m':[0,1.31,0],'orientation_radians':[0,0,0]}};p['proposed_depth_extension']={**copy.deepcopy(p['sensors']['rgb']),'min_depth_m':0,'max_depth_m':10,'normalize_depth':True}
  p['contract_sha256']=digest(p);pp=b.f.write('object-protocol.json',p)
  declared=declared_suite_runtime_contract(p,{'depth_policy':'aligned_rgbd_extension_v1'});declared_path=b.f.write('declared-rgbd.json',declared)
  raw=b.f.write('object-actual-raw.json',declared);effective=b.f.write('object-historical-effective.json',{'effective':{'habitat_sim':'0.3.3','protocol_sha256':p['contract_sha256'],'effective_sensors':{'declared_only':True},'passed':False,'scored_supported':False}})
  ref=b.declaration['gate_evidence']['model_binding'][0]
  receipts={'protocols':{'hm3d_ovon':{'contract_sha256':p['contract_sha256'],'effective_runtime':binding(effective),'raw_runtime_contract':binding(raw),'runtime_declared_contract':binding(declared_path),'evaluator':next(x for x in b.candidate['files']if x['role']=='evaluator')}},'units':{}}
  b.runtime={'units':{}}
  for u in self.units:
   uid=u['unit_id'];up=b.f.write(uid+'.original.json',{k:u[k]for k in ['unit_id','suite','cohort','subgoal_count','source']}|{'episode':u['private']['episode'],'resolved_goals':u['private']['resolved_goals']})
   env={'purpose':'local_frozen_scored','build_navmesh_for_admission':False,'depth_policy':'aligned_rgbd_extension_v1','condition_sha256':digest(b.condition),'unit_path':str(up),'unit_sha256':binding(up)['sha256'],'protocol_path':str(pp),'protocol_file_sha256':binding(pp)['sha256']}
   for key in ['geometry','navmesh','stage_config','scene_instance','dataset_config']:
    path=b.f.write(uid+'.'+key+'.json',{'synthetic':uid+key});env[key+'_path']=str(path);env[key+'_sha256']=binding(path)['sha256']
   ep=b.f.write(uid+'.local-env.json',env);b.runtime['units'][uid]={'env_factory':'suite_env:make_env','env_config':binding(ep),'max_primitive_steps':500,'scored_admitted':False}
   receipts['units'][uid]={'source_unit_sha256':digest(u),'geometry_sha256':env['geometry_sha256'],'navmesh_sha256':env['navmesh_sha256'],'protocol_sha256':p['contract_sha256'],'alignment_evidence':[ref]}
  b.declaration.update(suite='hm3d_ovon',unit_ids=[u['unit_id']for u in self.units],receipts=receipts)
 def change_env(self,fn):
  ref=self.base.runtime['units'][self.units[0]['unit_id']]['env_config'];env=json.loads(Path(ref['path']).read_text());fn(env);Path(ref['path']).write_text(json.dumps(env));ref.update(binding(ref['path']))
 def change_unit(self,fn):
  def update(env):
   p=Path(env['unit_path']);u=json.loads(p.read_text());fn(u);p.write_text(json.dumps(u));env['unit_sha256']=binding(p)['sha256']
  self.change_env(update)
 def test_complete_objectnav_cohort_no_dense_gt_materializes_16_and_keeps_228(self):
  s=self.base.prepare();self.assertEqual(s['prepared_habitat'],32);self.assertEqual(s['planned'],228)
  batch=json.loads((self.root/'prospective/batch.private.json').read_text());ready=[x for x in batch['rows']if'configuration'in x]
  self.assertEqual(len(ready),32);self.assertEqual(verify_trial_config(ready[0]['configuration']['path'])[0]['suite'],'hm3d_ovon')
 def test_partial_cohort_rejected(self):
  self.base.declaration['unit_ids'].pop()
  with self.assertRaisesRegex(ValueError,'COMPLETE_ORIGINAL_COHORT'):self.base.freeze()
 def test_missing_catalog_rejected(self):
  self.change_unit(lambda u:u.pop('resolved_goals'))
  with self.assertRaisesRegex(ValueError,'COMPLETE_GOAL_CATALOG'):self.base.freeze()
 def test_shortened_object_or_viewpoint_list_rejected_even_rehashed(self):
  self.change_unit(lambda u:u['resolved_goals'][0]['view_points'].pop())
  with self.assertRaisesRegex(ValueError,'ORIGINAL_OBJECTNAV_GOALS'):self.base.freeze()
 def test_changed_source_binding_rejected(self):
  self.change_unit(lambda u:u['source'].update(sha256='0'*64))
  with self.assertRaisesRegex(ValueError,'ORIGINAL_OBJECTNAV_GOALS'):self.base.freeze()
 def test_wrong_factory_rejected(self):
  self.base.runtime['units'][self.units[0]['unit_id']]['env_factory']='sim_env:make_env'
  with self.assertRaisesRegex(ValueError,'COHORT_RUNTIME_BINDING'):self.base.freeze()
 def test_purpose_and_condition_must_match(self):
  self.change_env(lambda e:e.update(purpose='preflight_admission'))
  with self.assertRaisesRegex(ValueError,'LOCAL_RUNTIME_PURPOSE'):self.base.freeze()
 def test_missing_actual_raw_readback_cannot_use_declared_sensors(self):
  self.base.declaration['receipts']['protocols']['hm3d_ovon'].pop('raw_runtime_contract')
  with self.assertRaisesRegex(ValueError,'RAW_RUNTIME_CONTRACT'):self.base.freeze()
 def test_mismatched_actual_raw_readback_rejected_even_rehashed(self):
  ref=self.base.declaration['receipts']['protocols']['hm3d_ovon']['raw_runtime_contract'];p=Path(ref['path']);v=json.loads(p.read_text());v['max_primitive_steps']=20;p.write_text(json.dumps(v));ref.update(binding(p))
  with self.assertRaisesRegex(ValueError,'DECLARED_RUNTIME_CONTRACT'):self.base.freeze()
 def test_unsupported_non_vln_still_rejected(self):
  for suite in ['unimplemented_suite']:
   with self.subTest(suite=suite):
    self.base.declaration['suite']=suite
    with self.assertRaisesRegex(ValueError,'LOCAL_COHORT_RUNTIME_NOT_IMPLEMENTED'):self.base.freeze()
 def test_suite_purpose_guard_preserves_preflight_and_rejects_unsafe_local(self):
  cfg={'purpose':'local_frozen_scored','condition_sha256':'a'*64,'build_navmesh_for_admission':False}
  self.assertTrue(validate_suite_runtime_purpose(cfg,'hm3d_ovon'))
  for suite in ['goat_bench','mp3d_eqa']:
   self.assertFalse(validate_suite_runtime_purpose({'purpose':'preflight_admission'},suite))
   self.assertTrue(validate_suite_runtime_purpose(cfg,suite))
  for update in [{'condition_sha256':'bad'},{'build_navmesh_for_admission':True},{'purpose':'scored'}]:
   with self.assertRaisesRegex(ValueError,'SUITE_SCORED_RUNTIME_NOT_ADMITTED'):validate_suite_runtime_purpose(cfg|update,'hm3d_ovon')

 def test_missing_rgbd_declaration_rejected(self):
  self.base.declaration['receipts']['protocols']['hm3d_ovon'].pop('runtime_declared_contract')
  with self.assertRaisesRegex(ValueError,'OVON_EXPLICIT_RGBD_DECLARATION'):self.base.freeze()
 def test_depth_policy_must_be_explicit(self):
  self.change_env(lambda e:e.pop('depth_policy'))
  with self.assertRaisesRegex(ValueError,'EXPLICIT_ALIGNED_DEPTH_EXTENSION'):self.base.freeze()
 def test_bound_rgbd_declaration_cannot_change_rgb_geometry(self):
  ref=self.base.declaration['receipts']['protocols']['hm3d_ovon']['runtime_declared_contract'];p=Path(ref['path']);v=json.loads(p.read_text());v['sensors']['rgb']['height']=12;p.write_text(json.dumps(v));ref.update(binding(p))
  with self.assertRaisesRegex(ValueError,'OVON_RGBD_DECLARATION_MISMATCH'):self.base.freeze()
 def test_original_category_wording_is_unchanged(self):
  self.change_unit(lambda u:u['episode'].update(object_category='invented alternative'))
  with self.assertRaisesRegex(ValueError,'ORIGINAL_EPISODE_NOT_PRESERVED'):self.base.freeze()

if __name__=='__main__':unittest.main()
