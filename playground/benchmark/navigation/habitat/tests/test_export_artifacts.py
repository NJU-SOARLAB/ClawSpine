import sys,tarfile,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from export_artifacts import export
class ExportTests(unittest.TestCase):
 def test_preserves_receipts_and_actor_data_without_runtime_or_symlink_dereference(self):
  with tempfile.TemporaryDirectory()as d:
   root=Path(d);trial=root/'input/s0/trial';jail=trial/'instance/jail-trial';workspace=jail/'workspace';workspace.mkdir(parents=True)
   (trial/'receipt.private.json').write_text('{"status":"timeout"}');(jail/'public/source').mkdir(parents=True);(jail/'public/source/large-runtime').write_text('RUNTIME-MUST-NOT-BE-COPIED')
   (workspace/'program.py').write_text('print(1)');outside=root/'outside';outside.write_text('OUTSIDE-CANARY-MUST-NOT-BE-READ');(workspace/'escape').symlink_to(outside)
   (jail/'dsh-home/profiles/node_modules').mkdir(parents=True);(jail/'dsh-home/profiles/node_modules/skip').write_text('dependency')
   r=export(root/'input',root/'output');self.assertEqual(r['trials_exported'],1);self.assertTrue((root/'output/s0/trial/receipt.private.json').exists())
   with tarfile.open(root/'output/s0/trial/evidence.private.tgz')as a:
    self.assertFalse(any('public/source'in n or'node_modules'in n for n in a.getnames()));self.assertTrue(a.getmember('instance/jail-trial/workspace/escape').issym());self.assertEqual(a.extractfile('instance/jail-trial/workspace/program.py').read(),b'print(1)')
 def test_all_shard_receipts_and_usage_survive_first_archive_failure(self):
  with tempfile.TemporaryDirectory()as d:
   root=Path(d)
   for shard in ['s0','s1']:
    trial=root/'input'/shard/'trial';memory=trial/'instance/memory-private';memory.mkdir(parents=True)
    (trial/'receipt.private.json').write_text('{"status":"completed"}')
    (memory/'provider_usage.jsonl').write_text('{"request_id":"one"}\n')
   with patch('export_artifacts.tarfile.open',side_effect=OSError('archive storage exhausted')):
    with self.assertRaises(OSError):export(root/'input',root/'output')
   for shard in ['s0','s1']:
    self.assertTrue((root/'output'/shard/'trial/receipt.private.json').exists())
    self.assertEqual((root/'output'/shard/'trial/instance/memory-private/provider_usage.jsonl').read_text(),'{"request_id":"one"}\n')
if __name__=='__main__':unittest.main()
