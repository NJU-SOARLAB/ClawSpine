import importlib.util,io,json,pathlib,tarfile,tempfile,unittest
from unittest.mock import patch
P=pathlib.Path(__file__).resolve().parents[1]/'dashboard_media_index.py';spec=importlib.util.spec_from_file_location('media_index',P);m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class Tests(unittest.TestCase):
 def row(self):return dict(run_id='navigation-20260917T183002Z',namespace='local-b0-v1',source_path='/data/nas_ray/home/user/ClawSpineVLN72h/navigation-20260917T183002Z/habitat/local-b0-v1/results/dev-g00/s0/'+'a'*32+'/receipt.private.json',trial_id='a'*32,split='dev')
 def test_holdout_and_path_escape_rejected(self):
  r=self.row();self.assertTrue(m.validate_source(r));r['split']='holdout'
  with self.assertRaises(ValueError):m.validate_source(r)
  r=self.row();r['source_path']=r['source_path'].replace('/s0/','/s0/../')
  with self.assertRaises(ValueError):m.validate_source(r)
 def test_tar_never_extracts_links_or_unsafe_paths(self):
  with tempfile.TemporaryDirectory() as td:
   p=pathlib.Path(td)/'a.tar'
   with tarfile.open(p,'w') as t:
    x=tarfile.TarInfo('attachment');x.type=tarfile.SYMTYPE;x.linkname='/etc/passwd';t.addfile(x)
   with tarfile.open(p) as t:self.assertEqual(list(m.safe_members(t)),[])
   with tarfile.open(p,'w') as t:t.addfile(tarfile.TarInfo('../escaped'))
   with tarfile.open(p) as t:
    with self.assertRaises(ValueError):list(m.safe_members(t))
 def test_missing_metadata_and_stale_session_fail_closed(self):
  self.assertEqual(m.parse_frames({'header':{'id':'s'},'records':[]},{'session_id':'s'}),[])
  with self.assertRaises(ValueError):m.parse_frames({'header':{'id':'old'},'records':[]},{'session_id':'new'})
 def test_closed_trial_late_arrival_discovery_is_not_job_status_filtered(self):
  with tempfile.TemporaryDirectory() as td:
   root=pathlib.Path(td)/'navigation-20260917T183002Z';p=root/'private/habitat/local-b0-v1/observed/latest-facts.private.json';p.parent.mkdir(parents=True)
   self.assertEqual(m.discover(root)[0],[]);r=self.row();receipt={'trial_id':r['trial_id'],'candidate_id':'B0','model':'m','finished_at':'2026-09-18T00:00:00Z','unit_id':'u','configuration_sha256':'hash'}
   p.write_text(json.dumps({'facts':[{'receipt':receipt,'cohort':'dev','source_path':r['source_path']}]}));self.assertEqual(len(m.discover(root)[0]),1)
 def test_idempotence_dedup_actual_frames_without_transcoding(self):
  data={'frames':[{'sha256':'h'}]};row={'trial_id':'t','candidate_id':'c','model':'m'}
  with tempfile.TemporaryDirectory() as td:
   root=pathlib.Path(td);(root/'results').mkdir();h=m.sha(json.dumps(['h']).encode())
   with patch.object(m.subprocess,'run',side_effect=AssertionError('must not transcode duplicate')):
    self.assertEqual(m.publish(root,row,data,{'old':{'capture_hash':h}})['status'],'duplicate_frames')
if __name__=='__main__':unittest.main()
