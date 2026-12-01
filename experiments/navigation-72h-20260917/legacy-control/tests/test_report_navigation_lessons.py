"""Local render-only checks: no network, runtime services or benchmark execution."""
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('report_lessons',Path(__file__).resolve().parents[1]/'report_progress.py')
r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)

class NavigationReportTests(unittest.TestCase):
    def test_lesson_reference_survives_later_notes_and_private_fields_are_not_read(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp)
            run={'run_id':'test','t0':'2026-09-17T18:30:02Z','deadline':'2026-09-20T18:30:02Z','phase':'evolution','status':'running','plan_sha256':'frozen','dashboard':{'bind_ips':['10.8.8.135'],'urls':[]}}
            dashboard={'listeners':[{'bind_ip':'0.0.0.0','port':8895}],'authentication':'none','source_restrictions':False,'password':'SECRET_SENTINEL','private_goal':'GOAL_SENTINEL'}
            r.save(root/'reports/report_snapshot.json',{'run':{'dashboard':dashboard}})
            r.save(root/'private/test.json',{'secret':'PRIVATE_FILE_SENTINEL'})
            snap={'run':run,'snapshot_id':'public-snapshot','generated_at':'2026-09-18T11:00:00Z','progress':{},'usage':{},'holdout':{'answer':'ANSWER_SENTINEL'},'notes':[{'title':'old lessons','body':'old summary'}]+[{'title':'later','body':str(i)} for i in range(9)]}
            with patch.object(r,'ROOT',root),patch.object(r,'call',side_effect=AssertionError('No API')):
                _,body=r.render(5,run,snap)
            self.assertNotIn('old summary',body)
            self.assertEqual(body.count('src/ClawSpine/docs/benchmarks/navigation-operations-lessons-20260918.md'),1)
            for text in ['完整native G1 formal mission','48 G1/228 B0','0.0.0.0:8895','免登录','无来源限制','非历史成绩']:
                self.assertIn(text,body)
            for text in ['SECRET_SENTINEL','GOAL_SENTINEL','PRIVATE_FILE_SENTINEL','ANSWER_SENTINEL','10.8.8.135','仅绑定指定私网地址']:
                self.assertNotIn(text,body)

    def test_nonwildcard_metadata_is_not_described_as_unrestricted(self):
        body=r.render_dashboard_connection({'bind_ips':['192.0.2.1'],'port':8895,'authentication':'required','source_restrictions':True,'urls':['http://192.0.2.1:8895']})
        self.assertIn('192.0.2.1:8895',body)
        self.assertIn('启用来源限制',body)
        self.assertNotIn('免登录',body)
        self.assertNotIn('通配监听所有',body)

if __name__=='__main__':unittest.main()
