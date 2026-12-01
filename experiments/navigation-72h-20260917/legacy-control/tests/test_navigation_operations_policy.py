"""Regression checks of the actual continuation prompt text, not a scheduler gate."""
import ast
from pathlib import Path
import unittest

ROOT = Path(__file__).resolve().parents[2]

class NavigationOperationsPolicyTests(unittest.TestCase):
    def setUp(self):
        tree = ast.parse((ROOT / 'control/supervisor.py').read_text())
        self.prompt = next(''.join(x.value for x in node.value.values if isinstance(x, ast.Constant) and isinstance(x.value, str))
                           for node in ast.walk(tree) if isinstance(node, ast.Assign)
                           and any(isinstance(t, ast.Name) and t.id == 'prompt' for t in node.targets)
                           and isinstance(node.value, ast.JoinedStr))

    def test_component_parallel_and_full_mission_join(self):
        self.assertIn('Memory tool availability gates full native G1 missions ONLY', self.prompt)
        self.assertIn('independent render/sensor/semantic-authoring/lifecycle diagnostics proceed in parallel', self.prompt)
        self.assertIn('Formal trials require actual native memory tools, real scene RGB and valid observation/evaluator evidence', self.prompt)
        self.assertNotIn('before GPU retry', self.prompt)

    def test_frozen_coverage_and_latest_operational_preferences(self):
        for text in ['Preserve original48 G1/228 B0 denominator', 'Freeze inputs and evaluation before scored trials',
                     '0.0.0.0:8895', 'no login or incoming-source restrictions', 'code/repairs/prompt implementation and scientific decisions Astra high',
                     'control/operations-policy.md each round', 'unavailable suites do not impose a global baseline/stage gate']:
            self.assertIn(text, self.prompt)
        self.assertNotIn('private Tailscale+utun listeners', self.prompt)

    def test_existing_mandatory_policy_carries_live_override(self):
        policy = (ROOT / 'control/context-budget-policy.md').read_text()
        for text in ['operations-policy.md', 'full native mission critical path ONLY',
                     'without the memory gate', '0.0.0.0:8895']:
            self.assertIn(text, policy)
        self.assertNotIn('maintenance in progress', policy)

if __name__ == '__main__':
    unittest.main()
