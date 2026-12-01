"""Offline shared-storage handoff tests, not proof of a live cluster mount."""
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/cluster/nas_handoff.py"
spec = importlib.util.spec_from_file_location("nas_handoff", SCRIPT)
handoff = importlib.util.module_from_spec(spec)
spec.loader.exec_module(handoff)


class HandoffTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.payload = self.root / "payload"
        self.payload.mkdir()
        (self.payload / "scene.json").write_text('{"scene":"fixture"}')
        (self.payload / "empty").mkdir()
        (self.payload / "nested").mkdir()
        (self.payload / "nested/data.bin").write_bytes(b"\x00\xff" * 2048)
        self.manifest = self.root / "manifest.json"

    def test_consumer_mount_alias_observes_same_manifest_without_copy(self):
        alias = self.root / "consumer-view"
        alias.symlink_to(self.payload, target_is_directory=True)
        sealed = handoff.seal(self.payload, self.manifest)
        checked = handoff.verify(alias, self.manifest)
        self.assertEqual(sealed["manifestSha256"], checked["manifestSha256"])
        self.assertEqual(sealed["bytes"], checked["bytes"])
        self.assertTrue(checked["verified"])
        self.assertEqual(self.manifest.stat().st_mode & 0o777, 0o600)
        # Consumer acknowledges outside the sealed payload; producer can read it
        # in the same storage namespace. This is only a local mount-view fixture.
        receipt = alias.parent / "consumer-receipt.json"
        receipt.write_text(json.dumps(checked))
        self.assertEqual(json.loads((self.root / "consumer-receipt.json").read_text())["manifestSha256"], sealed["manifestSha256"])

    def test_relocated_copy_verifies_without_embedded_source_path(self):
        handoff.seal(self.payload, self.manifest)
        destination = self.root / "worker-copy"
        shutil.copytree(self.payload, destination)
        self.assertTrue(handoff.verify(destination, self.manifest)["verified"])
        self.assertNotIn(str(self.payload), self.manifest.read_text())

    def test_changed_missing_and_added_files_are_detected(self):
        handoff.seal(self.payload, self.manifest)
        for change in ("changed", "missing", "additional"):
            with self.subTest(change=change):
                destination = self.root / change
                shutil.copytree(self.payload, destination)
                if change == "changed":
                    (destination / "scene.json").write_text("different")
                elif change == "missing":
                    (destination / "scene.json").unlink()
                else:
                    (destination / "extra").write_text("extra")
                with self.assertRaisesRegex(ValueError, "differs"):
                    handoff.verify(destination, self.manifest)

    def test_duplicate_seal_does_not_overwrite_receipt(self):
        handoff.seal(self.payload, self.manifest)
        original = self.manifest.read_bytes()
        with self.assertRaises(FileExistsError):
            handoff.seal(self.payload, self.manifest)
        self.assertEqual(self.manifest.read_bytes(), original)
        self.assertEqual(list(self.root.glob(".nas-handoff-*")), [])

    def test_unpublished_or_partial_manifest_is_not_ready(self):
        with self.assertRaises(FileNotFoundError):
            handoff.verify(self.payload, self.manifest)
        self.manifest.write_text('{"schema":')
        with self.assertRaises(ValueError):
            handoff.verify(self.payload, self.manifest)

    def test_symlink_is_recorded_not_followed_and_retarget_is_detected(self):
        target = self.root / "outside"
        target.write_text("not included in payload")
        link = self.payload / "external"
        link.symlink_to(target)
        handoff.seal(self.payload, self.manifest)
        self.assertNotIn("not included in payload", self.manifest.read_text())
        target.write_text("outside bytes are explicitly not covered")
        self.assertEqual(handoff.verify(self.payload, self.manifest)["symlinks"], 1)
        link.unlink()
        link.symlink_to(self.root / "other")
        with self.assertRaises(ValueError):
            handoff.verify(self.payload, self.manifest)

    def test_executable_mode_change_is_detected(self):
        handoff.seal(self.payload, self.manifest)
        (self.payload / "scene.json").chmod(0o700)
        with self.assertRaises(ValueError):
            handoff.verify(self.payload, self.manifest)

    def test_manifest_must_be_outside_payload_and_never_overwrites_symlink(self):
        with self.assertRaises(ValueError):
            handoff.seal(self.payload, self.payload / "manifest.json")
        self.manifest.symlink_to(self.root / "absent")
        with self.assertRaises(FileExistsError):
            handoff.seal(self.payload, self.manifest)

    def test_verifier_does_not_follow_paths_from_supplied_manifest(self):
        self.manifest.write_text(json.dumps({"schema": handoff.SCHEMA, "entries": [{"path": "../outside", "kind": "file"}]}))
        with self.assertRaisesRegex(ValueError, "differs"):
            handoff.verify(self.payload, self.manifest)

    def test_cli_receipts_and_failed_transfer(self):
        for operation in ("seal", "verify"):
            result = subprocess.run([sys.executable, str(SCRIPT), operation, str(self.payload), str(self.manifest)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("manifestSha256", json.loads(result.stdout))
        (self.payload / "scene.json").write_text("do-not-print-payload-secret")
        result = subprocess.run([sys.executable, str(SCRIPT), "verify", str(self.payload), str(self.manifest)], capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("do-not-print-payload-secret", result.stdout + result.stderr)


if __name__ == "__main__":
    unittest.main()
