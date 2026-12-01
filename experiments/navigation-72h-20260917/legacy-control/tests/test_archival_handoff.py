import json,hashlib,sys,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from analysis_evidence import packet,safe_result,scoped_packet
ROOT=Path(__file__).resolve().parents[2]
class Handoff(unittest.TestCase):
 def evidence(self):return packet(ROOT,'control/habitat/prospective-paired-a5/final-decision.json')
 def result(self,p):return {'summary':'Unverified prose','next_task_kind':'coordination','analysis_scope':'purely_statistical','next_actions':['Record exact counts'],'evidence_paths':['receipt.json'],'needs_user':False,'blocker':None,'work_remaining':False,'statistics':[{**f,'source_sha256':p['source_sha256']} for f in p['facts']]}
 def test_exact_code_and_dependency_handoff(self):
  raw={'next_task_kind':'repair','next_actions':['Fix only parser.py with supplied fixture'],'evidence_paths':['external-dependency.json'],'needs_user':True,'blocker':'External owner must supply missing receipt'}
  safe,v=safe_result(raw,packet(ROOT),'/review/raw.json','/review/validation.json')
  self.assertEqual(safe['next_task_kind'],'development');self.assertEqual(safe['next_actions'],raw['next_actions']);self.assertTrue(safe['needs_user']);self.assertEqual(safe['blocker'],raw['blocker']);self.assertIn('external-dependency.json',safe['evidence_paths']);self.assertEqual(safe['analysis_handoff']['raw_result_path'],'/review/raw.json');self.assertTrue(v['astra_review_required'])
 def test_valid_statistical_routes_and_scientific_default(self):
  p=self.evidence();r=self.result(p)
  for kind in ('analysis','coordination'):
   r['next_task_kind']=kind;s,v=safe_result(r,p);self.assertEqual(s['next_task_kind'],kind);self.assertFalse(v['astra_review_required']);self.assertFalse(s['work_remaining'])
  r['analysis_scope']='scientific_interpretation';self.assertEqual(safe_result(r,p)[0]['next_task_kind'],'science')
 def test_arithmetic_failure_and_dependency_need_astra(self):
  p=self.evidence();r=self.result(p);r['statistics'][0]['percent']+=1
  self.assertEqual(safe_result(r,p)[0]['next_task_kind'],'science')
  r=self.result(p);r['needs_user']=True;r['blocker']='Await source owner';s,v=safe_result(r,p);self.assertEqual(s['next_task_kind'],'science');self.assertTrue(s['needs_user']);self.assertEqual(s['blocker'],'Await source owner')
 def test_missing_unsupported_and_expense_do_not_get_latest_habitat(self):
  for p in (packet(ROOT),packet(ROOT,'reports/expense.json'),packet(ROOT,'control/habitat/absent.json'),scoped_packet(ROOT,{'review_request':{'task_kind':'analysis','evidence_paths':['reports/expense.json']},'previous_result':{'next_task_kind':'analysis','evidence_paths':['control/habitat/prospective-paired-a5/final-decision.json']}})):
   self.assertEqual(p['status'],'unavailable');self.assertEqual(p['facts'],[]);self.assertEqual(safe_result({'statistics':[]},p)[0]['next_task_kind'],'science')
 def test_json_and_hash_use_same_single_read(self):
  with tempfile.TemporaryDirectory() as d:
   data=json.dumps({'planned':2,'terminal_statuses':{'completed':1}}).encode()
   with patch.object(Path,'read_bytes',return_value=data) as read:
    p=packet(d,'control/habitat/example/live-comparison.json')
   self.assertEqual(read.call_count,1);self.assertEqual(p['source_sha256'],hashlib.sha256(data).hexdigest());self.assertEqual(p['facts'][0]['percent'],50)
if __name__=='__main__':unittest.main()
