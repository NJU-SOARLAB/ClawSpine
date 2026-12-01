import json
from pathlib import Path
import tempfile
import unittest

from tools.self_evolution.campaign_report import summarize


class CampaignReportTests(unittest.TestCase):
    def test_rehearsal_gain_never_becomes_clean_gain(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            phases = [{'id': name, 'root': str(root / name)} for name in ('burn_in', 'clean')]
            (root / 'phase-plan.json').write_text(json.dumps({'phases': phases}))
            (root / 'campaign.json').write_text(json.dumps({'status': 'finished'}))
            for definition in phases:
                reports = Path(definition['root']) / 'reports'
                reports.mkdir(parents=True)
                facts = {'run': {'status': 'finished'}, 'snapshot_id': definition['id'],
                         'comparisons': [{'complete': definition['id'] == 'burn_in',
                                          'delta_sr': 1 if definition['id'] == 'burn_in' else None}]}
                (reports / 'evolution.json').write_text(json.dumps(facts))
            result = summarize(root)
            self.assertEqual(result['conclusion'], 'no_complete_comparison')
            self.assertEqual(result['clean_positive_comparisons'], 0)
            clean = root / 'clean/reports/evolution.json'
            facts = json.loads(clean.read_text())
            facts['comparisons'] = [{'complete': True, 'delta_sr': 0}]
            clean.write_text(json.dumps(facts))
            self.assertEqual(summarize(root)['conclusion'], 'no_measured_gain')


if __name__ == '__main__':
    unittest.main()
