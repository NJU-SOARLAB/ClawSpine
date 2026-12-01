import sys,tempfile,unittest,json
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from live_plan import latest_checkpoint,project
class LivePlanTests(unittest.TestCase):
 def test_execution_checkpoint_supersedes_older_preparation(self):
  with tempfile.TemporaryDirectory()as t:
   r=Path(t)
   for n,name,date in [('a','checkpoint.json','2026-09-19T01:00:00Z'),('b','execution-checkpoint.json','2026-09-19T02:00:00Z')]:
    p=r/'control/habitat'/n/name;p.parent.mkdir(parents=True);p.write_text(json.dumps({'at':date,'summary':n}))
   self.assertEqual(latest_checkpoint(r)[2]['summary'],'b')
 def test_empty_previous_checkpoint_does_not_crash_projection(self):
  with tempfile.TemporaryDirectory()as t:
   r=Path(t);(r/'reports').mkdir();(r/'reports/live-plan.json').write_text('{"checkpoint_at":null}')
   (r/'src/ClawSpine/docs/self-evolution').mkdir(parents=True)
   self.assertIsNone(project(r)['checkpoint_at'])
if __name__=='__main__':unittest.main()
