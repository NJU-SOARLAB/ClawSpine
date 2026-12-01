"""Offline safety and resumability tests; no simulator or network dependencies."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch
import zipfile

SPEC = importlib.util.spec_from_file_location("scene_download", Path(__file__).parents[1] / "scripts/scene-assets/download.py")
M = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(M)


class Response(io.BytesIO):
    def __init__(self, data, status=200, **headers):
        super().__init__(data)
        self.status, self.headers = status, headers


class TestSceneAssets(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.budget = M.Budget(self.root, 2**30, 0)

    def tearDown(self):
        self.temp.cleanup()

    def archive(self, members):
        path = self.root / "test.zip"
        with zipfile.ZipFile(path, "w") as z:
            for name, data in members:
                z.writestr(name, data)
        return path

    def test_path_rejects_traversal_and_absolute(self):
        for name in ["../x", "/tmp/x", "a/../../x", "a\\x", "C:/x", "a\x00b"]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                M.safe_member(name)
        self.assertEqual(str(M.safe_member("assets/textures/a.png")), "assets/textures/a.png")

    def test_extract_hashes_and_reuses_verified_bytes(self):
        archive = self.archive([("assets/scene.usd", "hello")])
        inv = M.extract_zip(archive, self.root / "output", self.budget)
        self.assertEqual(inv[0]["sha256"], hashlib.sha256(b"hello").hexdigest())
        self.assertEqual(M.extract_zip(archive, self.root / "output", self.budget), inv)

    def test_extract_preserves_conflicting_user_bytes(self):
        archive = self.archive([("a", "new")])
        out = self.root / "output"
        out.mkdir()
        (out / "a").write_text("old")
        with self.assertRaisesRegex(RuntimeError, "without overwrite"):
            M.extract_zip(archive, out, self.budget)
        self.assertEqual((out / "a").read_text(), "old")

    def test_zip_symlink_rejected(self):
        link = zipfile.ZipInfo("assets/link")
        link.create_system = 3
        link.external_attr = (stat.S_IFLNK | 0o777) << 16
        archive = self.archive([(link, "../../private")])
        with self.assertRaisesRegex(ValueError, "symlink"):
            M.extract_zip(archive, self.root / "output", self.budget)

    def test_destination_symlink_rejected(self):
        archive = self.archive([("assets/a", "content")])
        out = self.root / "output"
        out.mkdir()
        (out / "assets").symlink_to(self.root, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "symlink"):
            M.extract_zip(archive, out, self.budget)

    def test_budget_enforced_before_extraction(self):
        archive = self.archive([("big", "123456789")])
        self.budget.limit = 8
        with self.assertRaisesRegex(RuntimeError, "budget"):
            M.extract_zip(archive, self.root / "output", self.budget)
        self.assertFalse((self.root / "output/big").exists())

    def test_reserve_enforced(self):
        with patch.object(M.shutil, "disk_usage", return_value=type("Disk", (), {"free": 41})()):
            self.budget.reserve = 40
            with self.assertRaisesRegex(RuntimeError, "reserve"):
                self.budget.acquire(2)

    def test_successful_download_hash_bound(self):
        with patch.object(M, "request", return_value=Response(b"abc", **{"Content-Length": "3"})):
            result = M.download("https://example.org/a?secret=hidden", self.root / "a", self.budget, expected_size=3, expected_sha=hashlib.sha256(b"abc").hexdigest())
        self.assertEqual(result["bytes"], 3)
        self.assertNotIn("secret", json.dumps(result))

    def test_resume_checks_content_range(self):
        (self.root / "a.part").write_bytes(b"ab")
        with patch.object(M, "request", return_value=Response(b"cd", status=206, **{"Content-Length": "2", "Content-Range": "bytes 2-3/4"})) as req:
            M.download("https://example.org/a", self.root / "a", self.budget, expected_size=4)
        self.assertEqual(req.call_args.kwargs["headers"]["Range"], "bytes=2-")
        self.assertEqual((self.root / "a").read_bytes(), b"abcd")

    def test_server_ignoring_resume_cannot_corrupt_partial(self):
        (self.root / "a.part").write_bytes(b"ab")
        with patch.object(M, "request", return_value=Response(b"abcd", **{"Content-Length": "4"})), self.assertRaisesRegex(RuntimeError, "resume"):
            M.download("https://example.org/a", self.root / "a", self.budget, expected_size=4)
        self.assertEqual((self.root / "a.part").read_bytes(), b"ab")

    def test_bad_download_sha_not_promoted(self):
        with patch.object(M, "request", return_value=Response(b"abc", **{"Content-Length": "3"})), self.assertRaisesRegex(RuntimeError, "SHA256"):
            M.download("https://example.org/a", self.root / "a", self.budget, expected_sha="0" * 64)
        self.assertFalse((self.root / "a").exists())
        self.assertTrue((self.root / "a.part").exists())

    def test_oversized_body_stopped_before_write(self):
        with patch.object(M, "request", return_value=Response(b"abcdef", **{"Content-Length": "3"})), self.assertRaisesRegex(RuntimeError, "exceeds"):
            M.download("https://example.org/a", self.root / "a", self.budget, expected_size=3)
        self.assertFalse((self.root / "a").exists())
        self.assertEqual((self.root / "a.part").stat().st_size, 0)

    def test_existing_final_requires_manifest_hash(self):
        (self.root / "a").write_text("bad")
        with self.assertRaisesRegex(RuntimeError, "without overwrite"):
            M.download("https://example.org/a", self.root / "a", self.budget, expected_sha=hashlib.sha256(b"good").hexdigest())
        self.assertEqual((self.root / "a").read_text(), "bad")

    def test_live_process_identity_has_start_ticks(self):
        result = M.process_identity(M.os.getpid())
        self.assertEqual(result["pid"], M.os.getpid())
        self.assertTrue(result["startTicks"].isdigit())
        self.assertEqual(len(result["commandSha256"]), 64)

    def test_sources_and_hf_content_pinned(self):
        for recipe in M.recipes(True):
            if not recipe.get("lightwheel"):
                self.assertEqual(len(recipe["sha256"]), 64)
                self.assertGreater(recipe["size"], 0)

    def test_behavior_scene_asset_requires_explicit_flag(self):
        self.assertFalse(any(x.get("encrypted") for x in M.recipes(False)))
        self.assertTrue(any(x.get("encrypted") for x in M.recipes(True)))
        self.assertTrue(all("resolve/main" not in x.get("url", "") for x in M.recipes(True)))


if __name__ == "__main__":
    unittest.main()
