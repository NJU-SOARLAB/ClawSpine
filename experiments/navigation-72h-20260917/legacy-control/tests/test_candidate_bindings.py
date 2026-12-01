import importlib.util
import json
import shutil
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('candidate_bindings', ROOT / 'control/ingest_candidate_bindings.py')
BINDINGS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BINDINGS)


class CandidateBindingsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        shutil.copy2(ROOT / 'run.json', self.root / 'run.json')
        for directory, filenames in [
            ('prompt-authoring-a1', ['source.tgz', 'source-manifest.json', 'comparison.json']),
            ('prompt-authoring-a2', ['source.tgz', 'source-files.json', 'release.json', 'comparison.json']),
            ('local-b0-v1', ['source-overlay.tgz', 'native-tree.json', 'release.json', 'freeze-receipt.json'])]:
            target = self.root / 'control/habitat' / directory
            target.mkdir(parents=True)
            for filename in filenames:
                shutil.copy2(ROOT / 'control/habitat' / directory / filename, target / filename)

    def tearDown(self):
        self.tmp.cleanup()

    def test_real_sealed_bindings_preserve_facts_and_ingest_idempotently(self):
        events = BINDINGS.build_events(self.root)
        self.assertEqual([e['candidate_id'] for e in events], ['B0', 'P1-progress', 'P2-route-recovery', 'B0-local-v1', 'B0'])
        for event in events:
            self.assertEqual(len(event['payload']['module_bindings']), 8)
            self.assertNotIn('decision', event['payload'])
            self.assertNotIn('scored', event['payload'])
            self.assertNotIn('hypothesis_at', event['payload'])
        self.assertEqual(BINDINGS.ingest(self.root)['added'], 5)
        target = self.root / 'results/events/candidate-module-bindings-v1.jsonl'
        before = target.stat().st_mtime_ns, target.read_bytes()
        self.assertEqual(BINDINGS.ingest(self.root)['added'], 0)
        self.assertEqual((target.stat().st_mtime_ns, target.read_bytes()), before)

    def test_tampered_inventory_is_not_published(self):
        p = self.root / 'control/habitat/prompt-authoring-a1/source-manifest.json'
        value = json.loads(p.read_text())
        value['files'][BINDINGS.PREFIX + 'habitat/plugin.mjs'] = '0' * 64
        p.write_text(json.dumps(value))
        with self.assertRaisesRegex(ValueError, 'Module inventory/archive identity mismatch'):
            BINDINGS.ingest(self.root)
        self.assertFalse((self.root / 'results/events/candidate-module-bindings-v1.jsonl').exists())

    def test_tampered_archive_is_not_published(self):
        p = self.root / 'control/habitat/prompt-authoring-a1/source.tgz'
        p.write_bytes(p.read_bytes() + b'unexpected')
        with self.assertRaisesRegex(ValueError, 'Archive identity mismatch'):
            BINDINGS.ingest(self.root)


if __name__ == '__main__':
    unittest.main()
