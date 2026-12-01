import importlib.util
import json
import tempfile
import unittest
from datetime import timezone
from pathlib import Path
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('report_progress',Path(__file__).resolve().parents[1]/'report_progress.py')
r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)

class ReportTests(unittest.TestCase):
    def test_iso_instants_python310(self):
        for text in ['2026-09-18T02:31:00.726Z','2026-09-18T02:31:00.726+00:00','2026-09-18T10:31:00.726+08:00']:
            self.assertEqual(r.local(text),'2026-09-18 10:31:00 CST')
            self.assertEqual(r.instant(text).microsecond,726000)
        self.assertEqual(r.local('2026-09-18T02:31:00Z'),'2026-09-18 10:31:00 CST')
        self.assertEqual(r.instant('2026-09-18T02:31:00.123456Z').microsecond,123456)
        for text in ['2026-09-18T02:31:00','2026-09-18',None,'bad']:
            with self.assertRaises((ValueError,TypeError)):r.instant(text)
    def test_snapshot_cutoff_and_no_backdating(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);out=root/'reports/outbox';out.mkdir(parents=True);(root/'reports/snapshots').mkdir()
            run={'run_id':'run','t0':'2026-09-17T18:30:02Z'}
            for sid,at in [('before','2026-09-18T02:29:59.999Z'),('after','2026-09-18T02:30:00.001Z')]:
                r.save(root/f'reports/snapshots/{sid}.json',{'run':run,'snapshot_id':sid,'generated_at':at})
            with patch.object(r,'ROOT',root),patch.object(r,'OUT',out):
                s,d=r.select_snapshot(2,run);self.assertEqual(s['snapshot_id'],'before')
                self.assertEqual(d['scheduled_cutoff'],'2026-09-18T02:30:00+00:00')
                with self.assertRaises(RuntimeError):r.select_snapshot(1,run)
    def test_echoed_keyword_is_not_slot_marker(self):
        doc={'content':'<fragment keyword="run / T+04h"></fragment>','revision_id':1}
        with patch.object(r,'call',return_value={'data':{'document':doc}}):
            _,_,exists=r.fetch_slot('run / T+04h');self.assertFalse(exists)
    def test_duplicate_heading_refuses_append(self):
        doc={'content':'<h2>run / T+04h</h2><h2>run / T+04h</h2>','revision_id':1}
        with patch.object(r,'call',return_value={'data':{'document':doc}}):
            with self.assertRaises(RuntimeError):r.fetch_slot('run / T+04h')
    def test_existing_uncertain_write_uses_document_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);out=root/'reports/outbox';out.mkdir(parents=True);(root/'reports/snapshots').mkdir()
            run={'run_id':'run','t0':'2026-09-17T18:30:02Z'}
            r.save(root/'run.json',run)
            snap={'run':run,'snapshot_id':'snapshot-abc123','generated_at':'2026-09-18T02:20:00Z','progress':{'planned_b0':228,'completed':3}}
            r.save(root/'reports/snapshots/snapshot-abc123.json',snap)
            r.save(root/'reports/report_snapshot.json',{**snap,'snapshot_id':'snapshot-new','generated_at':'2026-09-18T02:50:00Z'})
            doc={'content':'<h2>run / T+08h</h2><p>snapshot-abc123</p>','revision_id':4}
            fetched={'ok':True,'identity':'user','data':{'document':doc}}
            with patch.object(r,'ROOT',root),patch.object(r,'OUT',out),patch.object(r,'fetch_slot',return_value=(fetched,doc,True)),patch.object(r,'call',side_effect=AssertionError('duplicate append')):
                receipt=r.publish(2)
                self.assertEqual(receipt['snapshot_id'],'snapshot-abc123')
                self.assertEqual(receipt['counts']['completed'],3)
                self.assertTrue(receipt['readback_verified'])

    def test_existing_receipt_restores_sync_without_network(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);out=root/'reports/outbox';out.mkdir(parents=True)
            r.save(root/'run.json',{'run_id':'run'})
            receipt={'status':'synced','identity':'user','slot':2,'snapshot_id':'old','synced_at':'2026-09-18T02:40:00Z'}
            r.save(out/'slot-02.receipt.json',receipt)
            with patch.object(r,'ROOT',root),patch.object(r,'OUT',out),patch.object(r,'call',side_effect=AssertionError('network')):
                self.assertEqual(r.publish(2),receipt)
                self.assertEqual(r.read(root/'reports/sync_status.json',{})['last_snapshot_id'],'old')

if __name__=='__main__':unittest.main()
