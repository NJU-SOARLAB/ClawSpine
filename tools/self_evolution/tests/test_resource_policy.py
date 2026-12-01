import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tools.self_evolution import resource_policy as policy


class ResourcePolicyTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        self.site = self.root / 'system.toml'
        self.config = {'limits': {'max_gpus': 16}, 'system_config_file': str(self.site)}
        self.site.write_text('# site comment\nschema = "clawspine.system.v1"\n\n[evolution.resources] # user control\nmax_gpus = 16  # keep this\n\n[other]\nvalue = "unchanged"\n')
        (self.root / 'evolution.json').write_text(json.dumps(self.config))

    def tearDown(self):
        self.directory.cleanup()

    def test_user_edit_preserves_other_bytes_and_applies_only_on_admission(self):
        original = self.site.read_text()
        current = policy.snapshot(self.root)
        changed = policy.set_max_gpus(self.root, 64, current['revision'])
        self.assertEqual(self.site.read_text(), original.replace('max_gpus = 16', 'max_gpus = 64'))
        self.assertEqual(changed['status'], 'pending')
        self.assertIsNone(changed['applied_revision'])
        policy.record_applied(self.root, changed)
        self.assertEqual(policy.snapshot(self.root)['status'], 'applied')
        self.assertEqual(json.loads((self.root / 'reports/resource-policy-changes.jsonl').read_text())['old_value'], 16)

    def test_stale_compare_and_swap_never_overwrites_another_edit(self):
        first = policy.snapshot(self.root)
        policy.set_max_gpus(self.root, 32, first['revision'])
        with self.assertRaises(policy.PolicyError) as error:
            policy.set_max_gpus(self.root, 64, first['revision'])
        self.assertEqual(error.exception.status, 409)
        self.assertEqual(policy.snapshot(self.root)['max_gpus'], 32)

    def test_zero_is_pause_new_admission_not_failure(self):
        current = policy.snapshot(self.root)
        changed = policy.set_max_gpus(self.root, 0, current['revision'])
        self.assertEqual(changed['max_gpus'], 0)
        for invalid in [-1, 1.5, True, '32']:
            with self.assertRaises(policy.PolicyError):
                policy.set_max_gpus(self.root, invalid, changed['revision'])

    def test_direct_invalid_edit_keeps_last_applied_ceiling_and_error(self):
        current = policy.snapshot(self.root)
        policy.record_applied(self.root, current)
        self.site.write_text('[evolution.resources]\nmax_gpus = "large"\n')
        result = policy.snapshot(self.root)
        self.assertEqual(result['status'], 'invalid')
        self.assertEqual(result['max_gpus'], 16)
        self.assertTrue(result['error'])
        with self.assertRaises(policy.PolicyError):
            policy.record_applied(self.root, result)


    def test_missing_field_is_added_only_by_explicit_edit(self):
        original = '# unchanged\n[other]\nvalue = 3\n'
        self.site.write_text(original)
        current = policy.snapshot(self.root)
        self.assertTrue(current['legacy_fallback'])
        self.assertEqual(self.site.read_text(), original)
        policy.set_max_gpus(self.root, 8, current['revision'])
        self.assertTrue(self.site.read_text().startswith(original))
        self.assertEqual(policy.snapshot(self.root)['max_gpus'], 8)

    def test_unknown_or_unreadable_policy_does_not_expand_capacity(self):
        self.site.unlink()
        current = policy.snapshot(self.root)
        self.assertEqual(current['status'], 'invalid')
        self.assertIsNone(current['max_gpus'])


if __name__ == '__main__':
    unittest.main()
