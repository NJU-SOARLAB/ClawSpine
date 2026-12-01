import json
import os
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import httpx
import numpy as np
from PIL import Image
import providers
from providers import CloudBindings, EMBED_MODEL, ProviderError
from sidecar import MemorySidecar
from usage_events import publish, usage_payload


class Tensor:
    def __init__(self, value): self.value = np.asarray(value)
    def detach(self): return self
    def cpu(self): return self
    def numpy(self): return self.value


class FakeDetector:
    receipt = SimpleNamespace(to_json=lambda: {"module": "synthetic-test-detector", "not_real_admission": True})
    def predict(self, image, **_kwargs):
        h, w = image.shape[:2]
        return [SimpleNamespace(boxes=SimpleNamespace(xyxy=Tensor([[4, 4, w-4, h-4]]), conf=Tensor([.9]), cls=Tensor([0])),
                                masks=SimpleNamespace(data=Tensor(np.ones((1, h, w)))), names={0: "chair"})]


class MemoryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.payloads = []
        self.env = patch.dict(os.environ, {"BAILIAN_TOKEN_KEY": "test-only", "CLAWSPINE_EMBEDDING_API_KEY": "test-only"})
        self.env.start()
        providers._active = None

    def tearDown(self):
        providers._active = None
        self.env.stop()
        self.temp.cleanup()

    def transport(self, request):
        data = json.loads(request.content)
        self.payloads.append(data)
        if data["model"] == EMBED_MODEL:
            return httpx.Response(200, json={"output": {"embeddings": [
                {"index": i, "embedding": [1] + [0] * 767} for i, _ in enumerate(data["input"]["contents"])]},
                "usage": {"input_tokens": 12, "output_tokens": 1, "total_tokens": 13}})
        prompt = data["messages"][0]["content"][0]["text"]
        value = {"description": "A visible chair.", "uncertain": False}
        if '"relations"' in prompt:
            value = {"description": "No explicit supported constraint.", "relations": []}
        return httpx.Response(200, json={"model": data["model"], "choices": [{"message": {"content": json.dumps(value)}}],
                                       "usage": {"prompt_tokens": 11, "completion_tokens": 5, "total_tokens": 16}})

    def setup_memory(self, model="qwen3.8-flash"):
        provider = CloudBindings(model, self.root / "episode", transport=httpx.MockTransport(self.transport))
        provider.detector = FakeDetector()
        memory = MemorySidecar()
        memory.init(instance_id="test-i", episode_id="test-e", instance_model=model,
                    state_dir=self.root / "episode", provider=provider)
        return memory

    def observe(self, memory, n, x=0):
        rgb, depth = self.root / f"rgb-{n}.png", self.root / f"depth-{n}.png"
        Image.new("RGB", (32, 32), (255 if n else 0, 120, 30)).save(rgb)
        Image.fromarray(np.full((32, 32), 2000, np.uint16)).save(depth)
        pose = np.eye(4); pose[0, 3] = x
        return memory.observe(rgb_path=str(rgb), depth_path=str(depth), camera_to_world=pose.tolist(),
                              intrinsics=[[32, 0, 16], [0, 32, 16], [0, 0, 1]],
                              timestamp_seconds=100 + n * 5, observation_id=f"obs-{n}")

    def test_prefix_snapshots_preserve_images_and_no_future_fusion(self):
        memory = self.setup_memory()
        self.observe(memory, 0)
        memory.flush()
        first_bytes = (memory.root / "snapshots/snapshot-000001/memory/atlas.json").read_bytes()
        self.observe(memory, 1, x=4)
        q = memory.query(tool="search_views", arguments={"query": "chair"})
        self.assertEqual(q["observation_horizon_seconds"], 0)
        self.assertEqual(q["snapshot_version"], 1)
        self.assertEqual(len(q["packet"]["results"]), 1)
        self.assertTrue(q["images"] and all(Path(item["path"]).is_file() for item in q["images"]))
        memory.flush()
        q = memory.query(tool="search_objects", arguments={"query": "chair near table", "target": "chair", "before_seconds": 0})
        self.assertEqual(q["snapshot_version"], 1)
        self.assertEqual(len(q["packet"]["results"]), 1)
        first_position = json.loads(first_bytes)["objects"][0]["position_3d"]
        self.assertEqual(q["packet"]["results"][0]["position_3d"], first_position)
        self.assertEqual(first_bytes, (memory.root / "snapshots/snapshot-000001/memory/atlas.json").read_bytes())
        inspected = memory.query(tool="inspect_evidence", snapshot_version=1, arguments={"entity_ids": ["o0"]})
        self.assertTrue(inspected["images"])
        timeline = memory.query(tool="search_timeline", arguments={"query": "chair", "target": "chair", "scope": "object_visibility"})
        self.assertEqual(timeline["snapshot_version"], 2)
        arrays = np.load(memory.root / "snapshots/snapshot-000002/memory/embeddings.npz")
        self.assertEqual(arrays["objects"].shape[1], 768)
        self.assertEqual(arrays["frames"].shape[1], 768)
        self.assertTrue(all(p["model"] in {EMBED_MODEL, "qwen3.8-flash"} for p in self.payloads))
        receipts = [json.loads(line) for line in memory.provider.ledger.read_text().splitlines()]
        self.assertTrue(any(r["role"] == "memory.parser" for r in receipts))
        self.assertTrue(any(r["role"] == "memory.captioner" for r in receipts))
        self.assertNotIn("test-only", memory.provider.ledger.read_text())

    def test_instance_model_and_episode_are_fixed(self):
        memory = self.setup_memory("deepseek-v4.1-flash")
        with self.assertRaisesRegex(ValueError, "InstanceAlreadyInitialized"):
            memory.init(instance_id="other", episode_id="other", instance_model="qwen3.8-flash", state_dir=self.root / "other")
        with self.assertRaisesRegex(ValueError, "StateDirectoryAlreadyUsed"):
            MemorySidecar().init(instance_id="other", episode_id="other", instance_model="qwen3.8-flash", state_dir=self.root / "episode")
        self.observe(memory, 0)
        memory.flush()
        self.assertTrue(all(p["model"] in {EMBED_MODEL, "deepseek-v4.1-flash"} for p in self.payloads))

    def test_no_future_timestamp_or_private_arguments(self):
        memory = self.setup_memory()
        self.observe(memory, 0)
        with self.assertRaisesRegex(ValueError, "strictly increasing"):
            self.observe(memory, 0)
        with self.assertRaises(Exception):
            memory.query(tool="search_views", arguments={"query": "chair", "_memforge_current_time_seconds": 9999})
        self.assertEqual(memory.query(tool="search_views", arguments={"query": "chair"})["status"], "no_causal_snapshot")

    def test_separate_depth_calibration_and_pose_provenance(self):
        memory = self.setup_memory()
        rgb, depth = self.root / 'calibrated-rgb.png', self.root / 'calibrated-depth.png'
        Image.new('RGB', (32, 32), (10, 20, 30)).save(rgb)
        Image.fromarray(np.full((16, 16), 2400, np.uint16)).save(depth)
        args = dict(rgb_path=str(rgb), depth_path=str(depth), camera_to_world=np.eye(4).tolist(),
                    intrinsics=[[32, 0, 16], [0, 32, 16], [0, 0, 1]],
                    timestamp_seconds=100, observation_id='calibrated')
        with self.assertRaisesRegex(ValueError, 'DepthIntrinsicsRequired'):
            memory.observe(**args)
        memory.observe(**args, depth_intrinsics=[[16, 0, 8], [0, 16, 8], [0, 0, 1]],
                       pose_source='estimated_rgbd_orb_pnp_v1', pose_quality={'uncertainty': 'unquantified'})
        saved = np.asarray(Image.open(memory.layout / 'depth/000000.png'))
        self.assertEqual(saved.shape, (32, 32)); self.assertEqual(saved[16, 16], 2400)
        memory.flush()
        result = memory.query(tool='search_views', arguments={'query': 'chair'})
        self.assertEqual(result['position_source']['pose_sources'], ['estimated_rgbd_orb_pnp_v1'])
        self.assertIn('drift', result['position_source']['uncertainty'])

    def test_nonrigid_pose_cannot_enter_memory(self):
        memory = self.setup_memory()
        pose = np.eye(4); pose[0, 0] = 2
        with self.assertRaisesRegex(ValueError, 'Rigid'):
            memory.observe(rgb_path='unused', depth_path='unused', camera_to_world=pose.tolist(),
                           intrinsics=np.eye(3).tolist(), timestamp_seconds=1, observation_id='bad')

    def test_cloud_cache_is_episode_local_and_usage_not_fabricated(self):
        first = CloudBindings("qwen3.8-flash", self.root / "a", transport=httpx.MockTransport(self.transport))
        a = first.encode(["chair", "chair"])
        first.encode(["chair"])
        self.assertEqual(a.shape, (2, 768))
        self.assertEqual(first.call_count, 1)
        second = CloudBindings("qwen3.8-flash", self.root / "b", transport=httpx.MockTransport(self.transport))
        second.encode(["chair"])
        self.assertEqual(second.call_count, 1)

    def test_mismatched_model_and_embedding_dimension_fail(self):
        def wrong_model(request):
            return httpx.Response(200, json={"model": "other-model", "choices": []})
        provider = CloudBindings("qwen3.8-flash", self.root / "wrong", transport=httpx.MockTransport(wrong_model))
        with self.assertRaises(ProviderError):
            provider.generate("test")
        self.assertIn("model_mismatch", provider.ledger.read_text())
        def wrong_dimension(request):
            return httpx.Response(200, json={"output": {"embeddings": [{"embedding": [1, 0]}]}})
        provider = CloudBindings("qwen3.8-flash", self.root / "dim", transport=httpx.MockTransport(wrong_dimension))
        with self.assertRaisesRegex(ProviderError, "Dimension"):
            provider.encode(["test"])

    def test_deadline_and_cancellation_do_not_call_provider(self):
        provider = CloudBindings("qwen3.8-flash", self.root / "cancel", transport=httpx.MockTransport(self.transport))
        provider.deadline = time.monotonic() - 1
        with self.assertRaisesRegex(ProviderError, "Deadline"):
            provider.encode(["test"])
        provider.deadline = None
        provider.cancelled.set()
        with self.assertRaisesRegex(ProviderError, "Cancelled"):
            provider.generate("test")
        self.assertEqual(self.payloads, [])

    def test_dashboard_usage_includes_embedding_once_and_keeps_unknown(self):
        payload = usage_payload({"configured_model": EMBED_MODEL, "usage": {
            "input_tokens": 425, "output_tokens": 2, "total_tokens": 427,
            "input_tokens_details": {"image_tokens": 402, "text_tokens": 23}}})
        self.assertEqual(payload["total_tokens"], 427)
        self.assertEqual(payload["role"], "embedding")
        (self.root / "run.json").write_text(json.dumps({"run_id": "test"}))
        ledger = self.root / "provider_usage.jsonl"
        ledger.write_text(json.dumps({"usage": {"prompt_tokens": 100, "completion_tokens": 20,
          "prompt_tokens_details": {"cached_tokens": 50}, "completion_tokens_details": {"reasoning_tokens": 10}}}) + "\n" + json.dumps({"usage": None}) + "\n")
        first = publish(self.root, [ledger])
        self.assertEqual(first["known_total_tokens_emitted"], 120)
        self.assertEqual(first["unknown_usage_requests_emitted"], 1)
        self.assertEqual(publish(self.root, [ledger])["emitted"], 0)


if __name__ == "__main__":
    unittest.main()
