import importlib.util,unittest,xml.etree.ElementTree as ET
from pathlib import Path
from unittest.mock import patch
spec=importlib.util.spec_from_file_location('report_baseline_counts_module',Path(__file__).resolve().parents[1]/'report_progress.py');r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)
class BaselineReportCountTests(unittest.TestCase):
 def fixture(self):
  run={'run_id':'t','plan_sha256':'x','t0':'2026-09-17T18:30:02Z','deadline':'2026-09-20T18:30:02Z','phase':'baseline','status':'development','dashboard':{'authentication':'none','urls':['http://10.0.0.1:8895']},'models':['m']}
  progress={'planned_b0':228,'admitted':272,'completed':260,'valid':240,'infra_failures':20,'not_run':48,'b0':{'planned':228,'admitted':180,'completed':170}}
  snap={'snapshot_id':'snapshot-test','generated_at':'2026-09-18T01:00:00Z','run':{'run_id':'t'},'progress':progress,'models':[],'usage':{},'suite_metrics':[]}
  return run,snap
 def test_render_separates_baseline_and_aggregate_even_above228(self):
  run,snap=self.fixture()
  with patch.object(r,'call',side_effect=AssertionError('No Feishu call allowed')):
   _,body=r.render(1,run,snap)
  tables=ET.fromstring('<root>'+body+'</root>').findall('table')
  text=lambda tr:[''.join(x.itertext())for x in tr]
  baseline=[text(row)for row in tables[0].iter('tr')];aggregate=[text(row)for row in tables[1].iter('tr')]
  self.assertEqual(baseline[0],['正式B0计划','B0已准入','B0已完成','B0原始未准入（非活跃队列）']);self.assertEqual(baseline[1],['228','180','170','48'])
  self.assertEqual(aggregate[1],['272','260','240','20']);self.assertTrue(all('所有候选'in x for x in aggregate[0]))
 def test_missing_b0_stays_unknown_not_aggregate_fallback(self):
  _,snap=self.fixture();snap['progress'].pop('b0');counts=r.reporting_counts(snap['progress']);self.assertIsNone(counts['b0_admitted']);self.assertIsNone(counts['b0_completed']);self.assertEqual(counts['aggregate_admitted'],272)
 def test_new_delivery_count_readback_and_immutable_legacy_payload_supported(self):
  run,snap=self.fixture();delivery={'delayed':False,'scheduled_cutoff':'2026-09-18T01:00:00Z','prepared_at':'2026-09-18T01:01:00Z'}
  with patch.object(r,'call',side_effect=AssertionError('No Feishu call allowed')):_,body=r.render(1,run,snap,delivery)
  r.verify_reporting_counts(body,snap['progress'])
  with self.assertRaisesRegex(RuntimeError,'b0_admitted'):r.verify_reporting_counts(body.replace('b0_admitted=180','b0_admitted=1800'),snap['progress'])
  legacy='；'.join(f'{k}={snap["progress"].get(k)}'for k in ['planned_b0','admitted','completed','valid','infra_failures','not_run']);r.verify_reporting_counts(legacy,snap['progress'])
if __name__=='__main__':unittest.main()
