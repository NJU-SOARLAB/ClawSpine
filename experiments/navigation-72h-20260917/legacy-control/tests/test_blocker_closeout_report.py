import sys,unittest,json,subprocess
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import report_progress as report
class CloseoutReport(unittest.TestCase):
 def test_shared_projection_and_historical_fallback(self):
  root=Path(__file__).resolve().parents[2]
  script="""import fs from 'node:fs';import {readCloseoutFacts,projectCloseout} from './dashboard/src/blocker-closeout.mjs';const events=fs.readFileSync('results/events/local-baseline.jsonl','utf8').trim().split('\\n').map(JSON.parse);console.log(JSON.stringify(projectCloseout(readCloseoutFacts(process.cwd(),JSON.parse(fs.readFileSync('run.json')),events),{planned:228,executed:178,valid:177,failed_before_admission:2},{not_run:50})));"""
  c=json.loads(subprocess.check_output(['node','--input-type=module','-e',script],cwd=root,text=True))
  self.assertEqual(c['validated_dispositions'],50)
  rendered=report.render_blocker_closeout({'baseline_family':{'closeout':c}})
  for word in ['原计划覆盖','228','原始未执行','50','本轮跳过','48','FAILED_TERMINAL','用户完整请求']:self.assertIn(word,rendered)
  for completed,label in [(False,'尚未记录完成'),(True,'主线程记录完成')]:
   self.assertIn(label,report.render_blocker_closeout({'baseline_family':{'closeout':{**c,'request_complete':completed}}}))
  self.assertNotIn('/data/nas',rendered);self.assertNotIn('private/g1',rendered)
  historical=report.render_blocker_closeout({});self.assertIn('此快照未包含',historical);self.assertNotIn('本轮跳过',historical)
if __name__=='__main__':unittest.main()
