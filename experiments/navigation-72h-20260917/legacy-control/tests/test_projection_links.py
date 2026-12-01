import sys,json,tempfile,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from live_plan import project,atomic
class ProjectionLinks(unittest.TestCase):
 def test_latest_infrastructure_checkpoint_without_comparison(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d)
   atomic(root/'control/habitat/old/checkpoint.json',json.dumps({'at':'2026-09-18T18:00:00Z','summary':'old cohort'}))
   atomic(root/'control/habitat/old/live-comparison.json',json.dumps({'planned':32,'finished':32}))
   path='control/habitat/evidence-pipeline-v1/checkpoint.json'
   atomic(root/path,json.dumps({'at':'2026-09-18T18:51:40Z','summary':'Generic DEV evidence interface delivered'}))
   v=project(root);doc=(root/'src/ClawSpine/docs/self-evolution/live-plan.md').read_text()
   self.assertEqual(v['checkpoint_path'],path);self.assertEqual(v['progress'],'Generic DEV evidence interface delivered')
   self.assertFalse(v['comparison_available']);self.assertIsNone(v['computed_progress']['finished']);self.assertNotIn('](../../../../control/habitat/evidence-pipeline-v1/live-comparison.json)',doc)
   self.assertIn('`control/habitat/evidence-pipeline-v1/live-comparison.json` — unavailable',doc)
   self.assertIn('[control/habitat/evidence-pipeline-v1/checkpoint.json]',doc)
 def test_invalid_then_valid_comparison_source_rendering(self):
  with tempfile.TemporaryDirectory() as d:
   root=Path(d);base=root/'control/habitat/current';atomic(base/'checkpoint.json',json.dumps({'at':'2026-09-18T18:51:40Z'}))
   for data in ('invalid','[]','{}'):
    atomic(base/'live-comparison.json',data);v=project(root)
    self.assertFalse(v['comparison_available']);self.assertFalse(v['sources'][-1]['available'])
    self.assertNotIn('](../../../../control/habitat/current/live-comparison.json)',(root/'src/ClawSpine/docs/self-evolution/live-plan.md').read_text())
   atomic(base/'live-comparison.json',json.dumps({'planned':12,'finished':4,'valid':3}));v=project(root)
   self.assertTrue(v['comparison_available']);self.assertEqual(v['computed_progress']['finished'],4)
   self.assertIn('](../../../../control/habitat/current/live-comparison.json)',(root/'src/ClawSpine/docs/self-evolution/live-plan.md').read_text())
if __name__=='__main__':unittest.main()
