"""CPU-only contract tests inside Arena Docker; no simulator/model/server calls."""

import argparse
import json
from pathlib import Path
import tempfile
import sys
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import patch

import torch

import isaaclab_arena

# Avoid only the policy package's unrelated asset-registration __init__, which
# demands a live SimulationApp. The actual parent chunk/client/state modules
# below are loaded unchanged from the pinned image; no GPU/app is started.
_policy_package = ModuleType("isaaclab_arena.policy")
_policy_package.__path__ = [str(Path(isaaclab_arena.__file__).parent / "policy")]
sys.modules["isaaclab_arena.policy"] = _policy_package

from isaaclab_arena.policy.action_chunking_client import ActionChunkingClientSidePolicy
from isaaclab_arena.remote_policy.remote_policy_config import RemotePolicyConfig
from vla_isaac.recording_policy import EpisodeRecorder, RecordingActionChunkingClientSidePolicy, finite_snapshot


class FakeClient:
    def __init__(self, config):
        self.calls = self.resets = 0
        self.closed = False

    def ping(self):
        return True

    def get_init_info(self, requested_action_mode):
        return {"status": "success", "config": {"action_dim": 50, "action_chunk_length": 2,
                "action_horizon": 2, "observation_keys": ["policy.robot_joint_pos"]}}

    def get_action(self, observation):
        self.calls += 1
        return {"action": torch.full((1, 2, 50), float(self.calls))}

    def reset(self, env_ids=None, options=None):
        self.resets += 1

    def close(self):
        self.closed = True


class FakeScene(dict):
    pass


def fake_body(joints=False):
    data = SimpleNamespace(root_pos_w=torch.tensor([[1.0, 2.0, 0.8]]),
                           root_quat_w=torch.tensor([[1.0, 0.0, 0.0, 0.0]]),
                           root_lin_vel_w=torch.zeros((1, 3)), root_ang_vel_w=torch.zeros((1, 3)))
    result = SimpleNamespace(data=data)
    if joints:
        result.joint_names = [f"joint_{index}" for index in range(43)]
        data.joint_pos = torch.arange(43, dtype=torch.float32).reshape(1, 43)
        data.joint_vel = torch.zeros((1, 43))
    return result


def fake_environment():
    scene = FakeScene(robot=fake_body(True), brown_box=fake_body())
    pixels = torch.zeros((1, 8, 12, 3), dtype=torch.uint8)
    pixels[..., 0] = 255
    scene.sensors = {"robot_head_cam": SimpleNamespace(data=SimpleNamespace(output={"rgb": pixels}))}
    base = SimpleNamespace(scene=scene, step_dt=0.02, device="cpu", num_envs=1,
                           episode_length_buf=torch.tensor([0]))
    return SimpleNamespace(unwrapped=base)


class RecordingTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.output = Path(self.temporary.name) / "capture"
        self.env = fake_environment()
        self.observation = {"policy": {"robot_joint_pos": torch.zeros((1, 43))}}
        self.fake_client = patch("isaaclab_arena.policy.client_side_policy.PolicyClient", FakeClient)
        self.fake_client.start()
        self.addCleanup(self.fake_client.stop)

    def create(self, **options):
        recorder = EpisodeRecorder(self.output, **options)
        policy = RecordingActionChunkingClientSidePolicy(None, 1, "cpu", RemotePolicyConfig("unused", 1), recorder)
        self.addCleanup(lambda: recorder.finish("test-end"))
        return policy

    def records(self):
        return [json.loads(line) for line in (self.output / "observations.jsonl").read_text().splitlines()]

    def test_returns_exact_parent_tensor_and_does_not_mutate_it(self):
        policy = self.create()
        action = torch.arange(50, dtype=torch.float32).reshape(1, 50)
        with patch.object(ActionChunkingClientSidePolicy, "get_action", return_value=action) as parent:
            actual = policy.get_action(self.env, self.observation)
        self.assertIs(actual, action)
        self.assertTrue(torch.equal(action, torch.arange(50, dtype=torch.float32).reshape(1, 50)))
        parent.assert_called_once_with(self.env, self.observation)
        self.assertEqual(policy.remote_client.calls, 0)

    def test_actual_parent_chunking_and_public_remote_query_counts(self):
        policy = self.create(frame_stride=1)
        policy.reset()
        for step in range(3):
            policy.get_action(self.env, self.observation)
        self.assertEqual(policy.remote_client.calls, 2)
        self.assertEqual(policy.recorder.remote_attempts, 2)
        self.assertEqual(policy.recorder.remote_completed, 2)
        self.assertEqual(policy.recorder.samples, 3)
        self.assertEqual(policy.remote_client.resets, 1)
        events = self.records()
        states = [item for item in events if item["type"] == "measured-pre-step-state"]
        commands = [item for item in events if item["type"] == "proposed-mapped-command-not-measurement"]
        self.assertEqual(len(states[0]["robot"]["jointPositionRad"]), 43)
        self.assertEqual([item["simulationOrderJointTargets"][0] for item in commands], [1, 1, 2])
        self.assertEqual(policy.recorder.frames, 3)
        from PIL import Image
        with Image.open(self.output / "robot_head_cam-00000.png") as image:
            self.assertEqual(image.getpixel((1, 1)), (255, 0, 0))

    def test_snapshots_do_not_alias_mutated_physics_tensors(self):
        policy = self.create(max_frames=0)
        policy.get_action(self.env, self.observation)
        self.env.unwrapped.scene["robot"].data.root_pos_w.fill_(999)
        state = next(item for item in self.records() if item["type"] == "measured-pre-step-state")
        self.assertEqual(state["robot"]["positionWorldM"], [1.0, 2.0, 0.800000011920929])

    def test_only_first_episode_recorded_but_parent_is_not_interfered_with(self):
        policy = self.create()
        policy.reset()
        policy.get_action(self.env, self.observation)
        policy.reset(torch.tensor([0]))
        snapshot = (self.output / "observations.jsonl").read_bytes()
        policy.get_action(self.env, self.observation)
        self.assertEqual(snapshot, (self.output / "observations.jsonl").read_bytes())
        self.assertEqual(policy.remote_client.resets, 2)
        self.assertEqual(policy.remote_client.calls, 2)
        report = json.loads((self.output / "capture.json").read_text())
        self.assertFalse(report["terminalStateObserved"])
        self.assertFalse(report["physicalDemoAccepted"])
        self.assertFalse(report["contactsMeasured"])
        self.assertEqual(report["remoteQueries"]["completed"], 1)

    def test_sample_and_byte_limits_never_replace_parent_actions(self):
        policy = self.create(max_samples=1, max_frames=0)
        first = policy.get_action(self.env, self.observation).clone()
        second = policy.get_action(self.env, self.observation)
        self.assertTrue(torch.equal(first, second))
        self.assertEqual(policy.recorder.samples, 1)
        self.assertEqual(policy.recorder.report["captureEndReason"], "sample-limit-reached")

    def test_byte_and_frame_caps(self):
        policy = self.create(max_bytes=4096, max_frames=0)
        for _ in range(5):
            self.assertEqual(tuple(policy.get_action(self.env, self.observation).shape), (1, 50))
        self.assertLessEqual((self.output / "observations.jsonl").stat().st_size, 4096)
        self.assertEqual(policy.recorder.report["captureEndReason"], "byte-limit-reached")
        self.output = Path(self.temporary.name) / "frame-limit"
        policy = self.create(max_frames=1, frame_stride=1)
        for _ in range(3):
            policy.get_action(self.env, self.observation)
        self.assertEqual(policy.recorder.frames, 1)
        self.assertEqual(len(list(self.output.glob("*.png"))), 1)

    def test_optional_cpu_video_preserves_pngs_and_marks_only_preview(self):
        policy = self.create(frame_stride=1, video=True)
        for _ in range(3):
            policy.get_action(self.env, self.observation)
        policy.shutdown_remote()
        self.assertEqual(policy.recorder.report["video"]["status"], "encoded")
        self.assertFalse(policy.recorder.report["video"]["physicalDemoAccepted"])
        self.assertGreater((self.output / "camera-preview.mp4").stat().st_size, 0)
        self.assertEqual(len(list(self.output.glob("*.png"))), 3)

    def test_read_failure_disables_recording_not_control(self):
        policy = self.create()
        self.env.unwrapped.scene["robot"].data.root_pos_w.fill_(float("nan"))
        action = policy.get_action(self.env, self.observation)
        self.assertEqual(tuple(action.shape), (1, 50))
        self.assertEqual(policy.remote_client.calls, 1)
        self.assertTrue(policy.recorder.closed)
        self.assertEqual(policy.recorder.report["status"], "recording-error")

    def test_remote_failure_is_preserved_and_recorded_without_error_body(self):
        policy = self.create(max_frames=0)
        # The instrumentation retains this original class method, so patch before construction instead.
        policy.shutdown_remote()
        self.output = Path(self.temporary.name) / "failure"
        with patch.object(FakeClient, "get_action", side_effect=TimeoutError("SECRET-no-output")):
            policy = self.create(max_frames=0)
            with self.assertRaisesRegex(TimeoutError, "SECRET-no-output"):
                policy.get_action(self.env, self.observation)
        self.assertEqual(policy.recorder.remote_attempts, 1)
        self.assertEqual(policy.recorder.remote_completed, 0)
        self.assertNotIn("SECRET", (self.output / "observations.jsonl").read_text())

    def test_shutdown_delegated_and_report_never_claims_terminal_success(self):
        policy = self.create()
        policy.get_action(self.env, self.observation)
        policy.shutdown_remote()
        self.assertTrue(policy.remote_client.closed)
        self.assertFalse(policy.recorder.report["physicalDemoAccepted"])
        self.assertFalse(policy.recorder.report["terminalStateObserved"])

    def test_invalid_limits_and_existing_artifacts_refused(self):
        with self.assertRaises(ValueError):
            EpisodeRecorder(self.output, max_frames=501)
        policy = self.create()
        with self.assertRaises(ValueError):
            EpisodeRecorder(self.output)
        with self.assertRaises(ValueError):
            finite_snapshot(torch.zeros(4097))
        with self.assertRaises(ValueError):
            finite_snapshot(torch.tensor([float("inf")]))

    def test_cli_requires_explicit_one_episode_and_directory(self):
        parser = RecordingActionChunkingClientSidePolicy.add_args_to_parser(argparse.ArgumentParser())
        args = parser.parse_args(["--remote_host", "unused", "--capture_dir", str(self.output)])
        args.num_envs, args.num_episodes, args.num_steps = 1, 2, None
        with self.assertRaises(ValueError):
            RecordingActionChunkingClientSidePolicy.from_args(args)
        args.num_episodes = 1
        args.capture_dir = None
        with self.assertRaises(ValueError):
            RecordingActionChunkingClientSidePolicy.from_args(args)


if __name__ == "__main__":
    unittest.main()
