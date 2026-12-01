import base64
import io
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from sidecar import MemorySidecar, evidence_image_delivery
from socket_gateway import Gateway
import atlas


class ImageDeliveryTests(unittest.TestCase):
    def image(self, root, size, mode="RGB", extension="png"):
        channels = 4 if mode == "RGBA" else 3
        pixels = np.arange(size[0] * size[1] * channels, dtype=np.uint8).reshape(size[1], size[0], channels)
        path = root / ("source." + extension)
        Image.fromarray(pixels, mode=mode).save(path)
        return path

    def test_observed_11_by_8_jpeg_preserves_original_and_decoded_pixels(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = self.image(root, (11, 8), extension="jpg")
            original = source.read_bytes()
            decoded = np.asarray(Image.open(source).convert("RGB"))
            result = evidence_image_delivery(source, "evidence/crops/object.jpg", root / "delivery")
            self.assertEqual(source.read_bytes(), original)
            self.assertEqual(result["mime_type"], "image/png")
            self.assertEqual(result["relative_path"], "evidence/crops/object.jpg")
            self.assertEqual(result["delivery"]["content_box_xyxy"], [0, 1, 11, 9])
            delivered = Image.open(result["path"])
            self.assertEqual(delivered.size, (11, 11))
            self.assertTrue(np.array_equal(np.asarray(delivered)[1:9, :], decoded))
            self.assertTrue((np.asarray(delivered)[0] == 127).all())
            self.assertTrue((np.asarray(delivered)[9:] == 127).all())
            self.assertEqual(evidence_image_delivery(source, "evidence/crops/object.jpg", root / "delivery"), result)

    def test_one_pixel_thin_and_threshold_crops_have_accurate_roi_and_alpha(self):
        for size in [(1, 1), (8, 11), (10, 12), (70, 1)]:
            with self.subTest(size=size), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                source = self.image(root, size, mode="RGBA")
                decoded = np.asarray(Image.open(source))
                result = evidence_image_delivery(source, "crop.png", root / "delivery")
                delivered = Image.open(result["path"])
                left, top, right, bottom = result["delivery"]["content_box_xyxy"]
                self.assertGreater(delivered.width, 10)
                self.assertGreater(delivered.height, 10)
                self.assertEqual(delivered.size, (result["delivery"]["width"], result["delivery"]["height"]))
                self.assertTrue(np.array_equal(np.asarray(delivered)[top:bottom, left:right], decoded))
                self.assertEqual(result["delivery"]["scale"], 1)

    def test_normal_png_and_jpeg_are_returned_byte_identical_without_derived_file(self):
        for size in [(11, 11), (224, 224)]:
            for extension in ["png", "jpg"]:
                with self.subTest(size=size, extension=extension), tempfile.TemporaryDirectory() as directory:
                    root = Path(directory)
                    source = self.image(root, size, extension=extension)
                    original = source.read_bytes()
                    result = evidence_image_delivery(source, source.name, root / "delivery")
                    self.assertEqual(Path(result["path"]), source)
                    self.assertEqual(Path(result["path"]).read_bytes(), original)
                    self.assertFalse(result["delivery"]["padded"])
                    self.assertFalse((root / "delivery").exists())

    def test_query_and_socket_preserve_packet_identity_snapshot_and_delivery_metadata_for_both_models(self):
        for model in ["qwen3.8-flash", "deepseek-v4.1-flash"]:
            with self.subTest(model=model), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                snapshot = root / "snapshots/snapshot-000001"
                snapshot.mkdir(parents=True)
                source = self.image(snapshot, (11, 8), extension="jpg")
                original = source.read_bytes()
                packet = {"results": [{"entity_id": "synthetic-object", "image_path": source.name}, {"image_path": source.name}]}
                memory = MemorySidecar()
                memory.root = root
                memory.provider = SimpleNamespace(check=lambda: None)
                memory.identity = {"instance_model": model}
                memory.tools = {"search_objects": {"input_schema": {"type": "object"}}}
                memory.snapshots = [{"package_dir": str(snapshot), "snapshot_version": 1, "observation_horizon_seconds": 2,
                                     "pose_sources": ["synthetic-fixture"], "pose_uncertainty": "fixture"}]
                with patch.object(atlas, "search_objects", return_value=packet):
                    result = memory.query(tool="search_objects", arguments={}, snapshot_version=1)
                    self.assertEqual(result["packet"], packet)
                    self.assertEqual(len(result["images"]), 1)
                    self.assertEqual(result["image_delivery"][0]["snapshot_version"], 1)
                    self.assertEqual(result["image_delivery"][0]["relative_path"], source.name)
                    gateway = Gateway.__new__(Gateway)
                    gateway.memory = memory
                    gateway.end = time.monotonic() + 10
                    gateway.current_position = None
                    gateway.config = {"state_dir": str(root)}
                    remote = gateway.request("query", {"tool": "search_objects", "arguments": {}, "snapshot_version": 1}, 10)
                self.assertEqual(remote["canonical"]["packet"], packet)
                self.assertEqual(remote["canonical"]["image_delivery"], result["image_delivery"])
                frame = remote["images"][0]
                self.assertEqual(frame["media_type"], "image/png")
                self.assertEqual(Image.open(io.BytesIO(base64.b64decode(frame["data_base64"]))).size, (11, 11))
                self.assertEqual(source.read_bytes(), original)
                self.assertNotIn(str(root), str(remote))


if __name__ == "__main__":
    unittest.main()
