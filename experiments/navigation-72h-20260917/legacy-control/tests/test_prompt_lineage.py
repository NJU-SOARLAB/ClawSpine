import importlib.util
import json
from pathlib import Path
import shutil
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('lineage_ingestor', ROOT / 'control/ingest_prompt_lineage.py')
lineage = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(lineage)


class LineageEvidenceTests(unittest.TestCase):
    def test_actual_sources_preserve_fork_decisions_time_and_cost_unknowns(self):
        events = lineage.build_events(ROOT)
        self.assertEqual(len(events), 5)
        self.assertEqual({e['type'] for e in events}, {'candidate'})
        nodes = {e['candidate_id']: e for e in events}
        self.assertEqual(set(nodes), {'B0', 'P1-progress', 'P2-route-recovery'})
        for name in ('P1-progress', 'P2-route-recovery'):
            p = nodes[name]['payload']
            self.assertEqual(p['parent_candidate_id'], 'B0')
            self.assertFalse(p['scored'])
            self.assertFalse(p['formal_promotion'])
            self.assertIsNone(p['hypothesis_at'])
            self.assertTrue(p['prompt']['verified'])
            for model in p['per_model']:
                for arm in ('baseline', 'candidate'):
                    self.assertIsNone(model[arm]['cost_known_cny'])
        self.assertEqual(nodes['P1-progress']['payload']['decision'], 'retain_unpromoted_not_adopted')
        self.assertEqual(nodes['P1-progress']['occurred_at'], '2026-09-18T01:09:36.186200+00:00')
        self.assertEqual(nodes['P2-route-recovery']['payload']['decision'], 'rejected')
        self.assertEqual(nodes['P2-route-recovery']['occurred_at'], '2026-09-18T01:55:04.713407+00:00')
        self.assertEqual(nodes['P1-progress']['payload']['prompt_bytes'], 3360)
        self.assertTrue(all(x['candidate']['mean_ndtw'] < x['baseline']['mean_ndtw'] for x in nodes['P2-route-recovery']['payload']['per_model']))

    def fixture(self, target):
        shutil.copy(ROOT / 'run.json', target / 'run.json')
        for stage, names in [('prompt-authoring-a1', ['hypothesis.json', 'comparison.json', 'decision.json', 'source-manifest.json', 'source.tgz']),
                             ('prompt-authoring-a2', ['hypothesis.json', 'comparison.json', 'source-files.json', 'release.json', 'source.tgz'])]:
            out = target / 'control/habitat' / stage
            out.mkdir(parents=True)
            for name in names:
                shutil.copy(ROOT / 'control/habitat' / stage / name, out / name)

    def test_repeat_is_byte_identical_and_changed_evidence_cannot_rewrite_facts(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp)
            self.fixture(target)
            self.assertEqual(lineage.ingest(target)['events_added'], 5)
            output = target / 'results/events/prompt-development-lineage-v1.jsonl'
            before = output.read_bytes()
            self.assertEqual(lineage.ingest(target)['events_added'], 0)
            self.assertEqual(output.read_bytes(), before)
            decision = target / 'control/habitat/prompt-authoring-a1/decision.json'
            data = json.loads(decision.read_text())
            data['reason'].append('altered historical evidence')
            decision.write_text(json.dumps(data))
            with self.assertRaisesRegex(ValueError, 'Historical source changed'):
                lineage.ingest(target)
            self.assertEqual(output.read_bytes(), before)

    def test_corrupt_archive_fails_before_emitting_events(self):
        with tempfile.TemporaryDirectory() as temp:
            target = Path(temp)
            self.fixture(target)
            archive = target / 'control/habitat/prompt-authoring-a2/source.tgz'
            with archive.open('ab') as file:
                file.write(b'corruption')
            with self.assertRaisesRegex(ValueError, 'archive hash mismatch'):
                lineage.ingest(target)
            self.assertFalse((target / 'results/events/prompt-development-lineage-v1.jsonl').exists())


if __name__ == '__main__':
    unittest.main()
