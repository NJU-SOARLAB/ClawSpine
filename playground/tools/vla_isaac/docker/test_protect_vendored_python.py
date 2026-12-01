import json
from pathlib import Path
import tempfile
import unittest

from protect_vendored_python import export_snapshot, restore_snapshot


class ProtectVendoredPythonTests(unittest.TestCase):
    def fixture(self):
        temporary = tempfile.TemporaryDirectory(prefix="clawspine-vendor-fixture-")
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name) / "image"
        original = root / "shared" / "_structures.py"
        original.parent.mkdir(parents=True)
        original.write_bytes(b"meaning = 42\n")
        link = root / "torch" / "_vendor" / "packaging" / "_structures.py"
        link.parent.mkdir(parents=True)
        link.symlink_to(original)
        snapshot = Path(temporary.name) / "snapshot"
        return root, original, link, snapshot

    def test_restores_dangling_link_without_recreating_deleted_public_package(self):
        root, original, link, snapshot = self.fixture()
        manifest = export_snapshot(root, snapshot)
        self.assertEqual(len(manifest["files"]), 1)
        original.unlink()
        self.assertFalse(link.exists())
        result = restore_snapshot(root, snapshot)
        self.assertEqual(result["files"], 1)
        self.assertEqual(link.read_bytes(), b"meaning = 42\n")
        self.assertFalse(link.is_symlink())
        self.assertFalse(original.exists())

    def test_restore_is_idempotent(self):
        root, _, link, snapshot = self.fixture()
        export_snapshot(root, snapshot)
        restore_snapshot(root, snapshot)
        restore_snapshot(root, snapshot)
        self.assertFalse(link.is_symlink())

    def test_corrupt_snapshot_fails_before_changing_vendor_link(self):
        root, _, link, snapshot = self.fixture()
        export_snapshot(root, snapshot)
        (snapshot / "files" / link.relative_to(root)).write_bytes(b"corrupt")
        with self.assertRaisesRegex(ValueError, "checksum"):
            restore_snapshot(root, snapshot)
        self.assertTrue(link.is_symlink())

    def test_rejects_native_library_manifest_entry(self):
        root, _, link, snapshot = self.fixture()
        export_snapshot(root, snapshot)
        manifest = json.loads((snapshot / "manifest.json").read_text())
        manifest["files"][0]["path"] = "torch/_vendor/native.so"
        (snapshot / "manifest.json").write_text(json.dumps(manifest))
        with self.assertRaisesRegex(ValueError, "native libraries"):
            restore_snapshot(root, snapshot)
        self.assertTrue(link.is_symlink())

    def test_rejects_vendor_directory_alias(self):
        root, _, _, snapshot = self.fixture()
        (root / "another").mkdir()
        (root / "another" / "_vendor").symlink_to(root / "torch" / "_vendor", target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "Directory symlinks"):
            export_snapshot(root, snapshot)


if __name__ == "__main__":
    unittest.main()
