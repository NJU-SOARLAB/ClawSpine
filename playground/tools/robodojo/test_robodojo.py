import hashlib
import io
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from robodojo import DEFAULT_CACHE, HERE, PIN, doctor, git_blob_sha, inventory, mirror_assets, safe_relative, save, source_path, verify_source


class SourceContractTests(unittest.TestCase):
    def test_path_escape_is_rejected(self):
        for path in ("/tmp/source", "../source", "a/../../source", "."):
            with self.subTest(path=path), self.assertRaises(ValueError):
                safe_relative(path)

    def test_native_git_blob_hash(self):
        data = b"RoboDojo source fixture\n"
        result = subprocess.check_output(["git", "hash-object", "--stdin"], input=data).decode().strip()
        self.assertEqual(git_blob_sha(data), result)

    def test_changed_source_is_detected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for target, spec in ((root, PIN), (root / "XPolicyLab", PIN["xpolicylab"])):
                target.mkdir(exist_ok=True)
                (target / "fixture.py").write_text("original\n")
                save(target / ".clawspine-source.json", {"revision": spec["revision"], "files": [
                    {"path": "fixture.py", "sha256": hashlib.sha256(b"original\n").hexdigest()}]})
            verify_source(root)
            (root / "XPolicyLab/fixture.py").write_text("changed\n")
            with self.assertRaisesRegex(RuntimeError, "Source changed"):
                verify_source(root)

    def test_missing_assets_never_pass_doctor(self):
        with tempfile.TemporaryDirectory() as directory:
            result = doctor(Path(directory))
            self.assertFalse(result["passed"])
            self.assertIsNone(result["taskSuccess"])

    def test_report_not_overwritten(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "report.json"
            path.write_text("earlier evidence\n")
            result = subprocess.run([sys.executable, str(HERE / "robodojo.py"), "doctor", "--output", str(path)], capture_output=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(path.read_text(), "earlier evidence\n")

    def test_mirror_rejects_wrong_payload(self):
        original = b"original payload"
        oid = hashlib.sha256(original).hexdigest()
        row = {"path": "Assets/example.bin", "size": len(original), "lfs": {"oid": oid}}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "assets-git"
            with patch("robodojo.request", return_value=io.BytesIO(b"incorrect bytes!")):
                with self.assertRaisesRegex(RuntimeError, "mirror assets failed"):
                    mirror_assets([row], root)
            self.assertFalse((root / ".git/lfs/objects" / oid[:2] / oid[2:4] / oid).exists())

    def test_mirror_deduplicates_and_verifies_payload(self):
        data = b"verified payload"
        oid = hashlib.sha256(data).hexdigest()
        rows = [{"path": f"Assets/{name}.bin", "size": len(data), "lfs": {"oid": oid}} for name in ("a", "b")]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / "assets-git"
            with patch("robodojo.request", return_value=io.BytesIO(data)) as request:
                mirror_assets(rows, root)
            self.assertEqual(request.call_count, 1)
            self.assertEqual((root / ".git/lfs/objects" / oid[:2] / oid[2:4] / oid).read_bytes(), data)

    def test_verified_existing_asset_is_reused_before_mirror(self):
        data = b"pinned HF bytes"
        oid = hashlib.sha256(data).hexdigest()
        row = {"path": "Assets/robot.urdf", "size": len(data), "lfs": {"oid": oid}}
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            working = root / "working"
            (working / "Assets").mkdir(parents=True)
            (working / row["path"]).write_bytes(data)
            with patch("robodojo.request", side_effect=AssertionError("Must not download again")):
                mirror_assets([row], root / "assets-git", working_root=working)
            self.assertEqual((root / "assets-git/.git/lfs/objects" / oid[:2] / oid[2:4] / oid).read_bytes(), data)


@unittest.skipUnless((source_path(DEFAULT_CACHE) / ".clawspine-source.json").exists(), "run robodojo.py setup for upstream checks")
class PinnedUpstreamTests(unittest.TestCase):
    def test_official_task_registry(self):
        catalog = inventory(source_path(DEFAULT_CACHE))
        self.assertEqual(catalog["canonicalTasks"], 42)
        self.assertEqual(catalog["runnableConfigurations"], 54)
        self.assertEqual(catalog["dimensions"], {"generalization": 12, "memory": 6, "precision": 8, "long-horizon": 8, "open": 8})

    def test_upstream_eval_command_resolution(self):
        root = source_path(DEFAULT_CACHE)
        result = subprocess.run(["bash", str(root / "scripts/robodojo.sh"), "client", "--task", "stack_bowls",
                                 "--policy-name", "demo_policy", "--policy-host", "127.0.0.1", "--policy-port", "19000",
                                 "--action-type", "joint", "--eval-num", "1", "--dry-run"], cwd=root,
                                capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("--task_name stack_bowls", result.stdout)
        self.assertIn("dry-run", result.stdout)


if __name__ == "__main__":
    unittest.main()
