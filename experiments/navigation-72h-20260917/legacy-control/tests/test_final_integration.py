import json,sys,tempfile,unittest,hashlib
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from analysis_evidence import packet,validate,safe_result
from live_plan import project,atomic
ROOT=Path(__file__).resolve().parents[2]
class FinalIntegration(unittest.TestCase):
 def test_actual_failed_sample_swap_and_ambiguous_label_are_separate(self):
  p=packet(ROOT,'control/habitat/prospective-paired-a5/final-decision.json')
  raw=json.loads((ROOT/'control/maintenance/role-smoke-terra-20260918T1803Z/result.json').read_text())
  safe,v=safe_result(raw,p)
  self.assertIn('prose_lifecycle_count_conflict:timeout',v['errors'])
  self.assertIn('prose_lifecycle_count_conflict:model_incomplete',v['errors'])
  self.assertIn('prose_semantic_success_mislabeled_completion',v['errors'])
  self.assertNotIn('timeout = 6/32',safe['summary']);self.assertIn('lifecycle.timeout=16/32 (50.00%)',safe['summary'])
  self.assertEqual(safe['next_task_kind'],'science');self.assertEqual(safe['needs_user'],raw['needs_user']);self.assertEqual(safe['blocker'],raw['blocker'])
 def test_exact_structured_counts_pass_but_prose_never_auto_publishes(self):
  p=packet(ROOT,'control/habitat/prospective-paired-a5/final-decision.json')
  raw={'summary':'candidate promoted: invented conclusion','statistics':[{**f,'source_sha256':p['source_sha256']} for f in p['facts']]}
  safe,v=safe_result(raw,p);self.assertEqual(v['structured_status'],'passed');self.assertNotIn('promoted',safe['summary'])
  raw['statistics'][0]['percent']=float('nan');self.assertIn('rate_conflict',validate(raw,p)['errors'])
  raw['statistics'][0]['source_sha256']='wrong';self.assertIn('source_binding_conflict',validate(raw,p)['errors'])
 def test_source_dimension_and_rate_conflicts_fail(self):
  p=packet(ROOT,'control/habitat/prospective-paired-a5/final-decision.json')
  r={'statistics':[{**f,'source_sha256':p['source_sha256']} for f in p['facts']]}
  r['statistics'][0]['dimension']='semantic_success';r['statistics'][1]['percent']=999
  v=validate(r,p);self.assertIn('count_or_semantic_dimension_conflict',v['errors']);self.assertIn('rate_conflict',v['errors'])
 def test_live_projection_ignores_newer_maintenance_handoff_and_older_checkpoint(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);p=root/'control/habitat/cohort/checkpoint.json'
   atomic(p,json.dumps({'at':'2026-09-18T19:00:00Z','summary':'new science','next_action':'collect current cohort'}))
   atomic(root/'control/HANDOFF.md','maintenance says obsolete experiment')
   atomic(p.parent/'live-comparison.json',json.dumps({'at':'2026-09-18T19:01:00Z','planned':32,'finished':23}))
   v=project(root);self.assertEqual(v['progress'],'new science')
   self.assertEqual(v['computed_progress']['finished'],23)
   atomic(p,json.dumps({'at':'2026-09-18T18:00:00Z','summary':'old science'}))
   atomic(root/'control/HANDOFF.md','newest maintenance text')
   self.assertEqual(project(root)['progress'],'new science')
   self.assertEqual((root/'control/HANDOFF.md').read_text(),'newest maintenance text')
 def test_priority_and_policy_are_current_without_modifying_historical_evidence(self):
  s=(ROOT/'control/supervisor.py').read_text();self.assertNotIn('not only infrastructure',s);self.assertIn('User prioritizes a reusable pipeline',s)
  p=(ROOT/'control/context-budget-policy.md').read_text();self.assertLess(p.index('Current G1 guidance'),p.index('Dated historical lesson'))
  d=(ROOT/'src/ClawSpine/docs/self-evolution/model-routing.md').read_text();self.assertIn((ROOT/'control/maintenance/model-routing-docs-20260918T175445Z/ROLE_MATRIX.md').read_text(),d)
if __name__=='__main__':unittest.main()
