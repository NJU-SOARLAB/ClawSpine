"""Pure serialization tests; actual USD/RTX verification has separate artifacts."""
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("kitchen_inspect", Path(__file__).with_name("inspect_kitchen_asset.py"))
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class KitchenInspectionTests(unittest.TestCase):
    def test_nonfinite_physics_defaults_are_explicit_strings(self):
        self.assertEqual(module.safe_value([float("inf"), float("-inf"), 1.25]), ["inf", "-inf", 1.25])
        json.dumps(module.safe_value([float("nan")]), allow_nan=False)

    def test_preserves_plain_attributes(self):
        self.assertEqual(module.safe_value([None, True, 1, "axis"]), [None, True, 1, "axis"])

    def test_artifacts_refuse_overwrite_and_hash_actual_bytes(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "result.json"
            module.dump(path, {"formalBenchmark": False})
            self.assertEqual(module.digest(path), hashlib.sha256(path.read_bytes()).hexdigest())
            with self.assertRaises(FileExistsError):
                module.dump(path, {"formalBenchmark": True})
            self.assertFalse(json.loads(path.read_text())["formalBenchmark"])

    def test_scene_operations_require_isolated_container(self):
        # Keep tests from importing Kit/starting a GPU runtime on the host.
        self.assertNotIn("isaacsim", module.__dict__)


if __name__ == "__main__":
    unittest.main()
