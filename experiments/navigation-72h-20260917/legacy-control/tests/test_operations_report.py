import sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from report_progress import render_operations
class OperationsReport(unittest.TestCase):
 def test_saved_snapshot_action_and_age(self):
  i={'active':True,'requires_external_action':True,'status':'NEEDS_EXTERNAL','title':'释放失败','requested_owner':'管理员','requested_action':'检查资源','evidence':[{'path':'proof'}]}
  snap={'generated_at':'2026-09-18T17:00:00Z','operations':{'updated_at':'2026-09-18T16:00:00Z','availability':'available','incidents':[i]}}
  body=render_operations(snap);self.assertIn('需要外部协助',body);self.assertIn('待核验',body);self.assertIn('检查资源',body)
 def test_missing_not_all_clear(self):
  self.assertIn('待核验',render_operations({}))
 def test_closed_not_action(self):
  self.assertNotIn('需要外部协助',render_operations({'operations':{'history':[{'status':'RESOLVED','title':'NAS'}]}}))
if __name__=='__main__': unittest.main()
