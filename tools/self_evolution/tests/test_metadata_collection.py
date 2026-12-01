"""Execute actual transport selection/tar code locally; never SSH or run robots."""
import copy
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch
from tools.self_evolution import habitat_transport as transport

class MetadataCollectionTests(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
  self.root=Path(self.tmp.name);self.source=self.root/'source';self.source.mkdir()
  self.body={'outcome':'completed','evaluations':[{'episode_id':str(i),'valid':True,'success':False} for i in range(24)],
             'usage':[{'id':str(i),'input_tokens':i} for i in range(1000)],'release':{'adapter_closed':True,'native_processes_released':True}}
  (self.source/'batch-result.json').write_text(json.dumps(self.body))
  self.target=self.root/'collected.json'
  def local(host,code,**kwargs):
   run=subprocess.run([sys.executable,'-c',code],capture_output=True,timeout=8)
   if run.returncode:raise RuntimeError(run.stderr.decode())
   return run.stdout
  patcher=patch.object(transport,'remote',local);patcher.start();self.addCleanup(patcher.stop)
 def collect(self,**kwargs):return transport.collect(str(self.source),str(self.target),'local-fixture',**kwargs)
 def test_metadata_success_with_more_than256mib_images_remote_retained(self):
  image=self.source/'huge.png'
  with image.open('wb') as stream:stream.truncate(300*1024*1024)
  self.body['artifacts']={'rgb':str(image)};(self.source/'batch-result.json').write_text(json.dumps(self.body))
  result=self.collect()
  self.assertEqual(json.loads(self.target.read_text()),self.body)
  self.assertEqual(result['remote_retained_files'],1)
  self.assertTrue(image.exists());self.assertFalse((self.target.parent/'remote-output/huge.png').exists())
  manifest=json.loads(Path(result['inventory']).read_text());row=next(r for r in manifest['files'] if r['relative_path']=='huge.png')
  self.assertFalse(row['copied']);self.assertEqual(row['reason'],'image_budget_remote_retained')
  self.assertEqual(manifest['image_bytes'],0);self.assertFalse(manifest['remote_files_deleted'])
 def test_capture_priority_preserves_all24_before_duplicate_metadata(self):
  for i in range(24):
   directory=self.source/'episodes'/str(i);directory.mkdir(parents=True)
   (directory/'native-follow.private.json').write_bytes(b'x'*(1024*1024))
   (directory/'generation-wire.private.json').write_bytes(b'x'*(512*1024))
  for i in range(4):(self.source/f'aaa-duplicate-{i}.json').write_bytes(b'x'*(10*1024*1024))
  result=self.collect();manifest=json.loads(Path(result['inventory']).read_text())
  self.assertLessEqual(manifest['metadata_bytes'],64*1024*1024)
  for name in ('native-follow.private.json','generation-wire.private.json'):
   self.assertEqual(sum(Path(row['relative_path']).name==name and row['copied'] for row in manifest['files']),24)
  self.assertGreater(result['remote_retained_files'],0)
  self.assertEqual(json.loads(self.target.read_text()),self.body)
 def test_explicit_image_subset_and_exact_inventory(self):
  (self.source/'a.png').write_bytes(b'a'*700000);(self.source/'b.png').write_bytes(b'b'*700000)
  result=self.collect(image_budget_mib=1);manifest=json.loads(Path(result['inventory']).read_text())
  self.assertEqual(manifest['image_bytes'],700000)
  self.assertTrue((self.target.parent/'remote-output/a.png').is_file());self.assertFalse((self.target.parent/'remote-output/b.png').exists())
  self.assertEqual(json.loads(self.target.read_text()),self.body)
 def test_oversized_primary_receipt_rejected_without_trimming(self):
  path=self.source/'batch-result.json'
  with path.open('wb') as stream:stream.truncate(16*1024*1024+1)
  with self.assertRaisesRegex(RuntimeError,'exceeds 16 MiB'):self.collect()
  self.assertFalse(self.target.exists());self.assertEqual(path.stat().st_size,16*1024*1024+1)
 def test_large_optional_metadata_retained_and_credentials_never_copied(self):
  with (self.source/'verbose.jsonl').open('wb') as stream:stream.truncate(20*1024*1024)
  (self.source/'auth.json').write_text('PRIVATE_FIXTURE')
  result=self.collect();manifest=json.loads(Path(result['inventory']).read_text())
  self.assertEqual(json.loads(self.target.read_text()),self.body)
  self.assertTrue((self.source/'verbose.jsonl').exists())
  self.assertNotIn('auth.json',json.dumps(manifest));self.assertNotIn('PRIVATE_FIXTURE',self.target.read_text())
  self.assertEqual(result['remote_retained_files'],1)
 def test_invalid_budget_and_unsafe_archive_fail(self):
  for value in (-1,65,True,'64'):
   with self.assertRaises(ValueError):self.collect(image_budget_mib=value)
  stream=io.BytesIO()
  with tarfile.open(fileobj=stream,mode='w:gz') as archive:
   member=tarfile.TarInfo('../escaped');member.size=1;archive.addfile(member,io.BytesIO(b'x'))
  with patch.object(transport,'remote',return_value=stream.getvalue()):
   with self.assertRaisesRegex(ValueError,'unsafe members'):self.collect()
  self.assertFalse((self.root/'escaped').exists())
