"""Read-only observations around Arena's *unchanged* remote chunk policy.

Import/run only in the pinned Arena Docker image, after its normal app setup.
The upstream runner calls get_action BEFORE env.step, and may automatically
reset inside that step. Consequently the last state here is PRE-STEP, never a
terminal-state, contact, grasp, placement, or complete-demo witness. Recording
does not install contacts, render extra frames, step/reset the environment,
change a command, or change physics settings. It does add CPU/I/O overhead.
"""

from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import time
from typing import Any

if not Path("/.dockerenv").exists():
    raise RuntimeError("Recording policy imports belong in the pinned Arena Docker container")

from isaaclab_arena.policy.action_chunking_client import ActionChunkingClientSidePolicy
from isaaclab_arena.policy.client_side_policy import ClientSidePolicy


SCHEMA = "clawspine.arena-policy-observations.v1"


def finite_snapshot(value, max_values=4096):
    """Small independent CPU snapshot, not an alias into live physics tensors."""
    if value.numel() > max_values:
        raise ValueError("Measurement exceeds the bounded tensor snapshot size")
    copied = value.detach().cpu().clone()
    values = copied.tolist()

    def finite(item):
        return all(finite(child) for child in item) if isinstance(item, list) else math.isfinite(item)

    if not finite(values):
        raise ValueError("Non-finite measured tensor")
    return values


def measured_body(body):
    data = body.data
    return {
        "positionWorldM": finite_snapshot(data.root_pos_w[0]),
        "quaternionWorldWxyz": finite_snapshot(data.root_quat_w[0]),
        "linearVelocityWorldMps": finite_snapshot(data.root_lin_vel_w[0]),
        "angularVelocityWorldRadps": finite_snapshot(data.root_ang_vel_w[0]),
    }


class EpisodeRecorder:
    """One bounded episode, without retaining an environment/tensor reference."""

    def __init__(self, directory, max_samples=1500, frame_stride=10, max_frames=200,
                 max_bytes=256 * 1024 * 1024, camera="robot_head_cam", objects=("brown_box",), video=False):
        self.path = Path(directory).expanduser()
        if not self.path.is_absolute():
            raise ValueError("capture_dir must be an explicit absolute artifact directory")
        if not 1 <= max_samples <= 10000 or not 1 <= frame_stride <= 10000 or not 0 <= max_frames <= 500:
            raise ValueError("Capture limits exceed the bounded single-episode allowance")
        if not 4096 <= max_bytes <= 512 * 1024 * 1024:
            raise ValueError("capture_max_bytes must be between 4096 and 536870912")
        if not re.fullmatch(r"[A-Za-z0-9_-]+", camera):
            raise ValueError("Camera must be a scene key, not a path")
        if not objects or len(objects) > 8 or any(not re.fullmatch(r"[A-Za-z0-9_-]+", key) for key in objects):
            raise ValueError("Supply 1 to 8 explicit scene object keys")
        self.path.mkdir(parents=True, exist_ok=True)
        # Never silently mix or overwrite old run artifacts.
        if any(self.path.iterdir()):
            raise ValueError("capture_dir must be empty; use a new per-run directory")
        self.stream = (self.path / "observations.jsonl").open("x", encoding="utf-8")
        self.max_samples, self.frame_stride, self.max_frames = max_samples, frame_stride, max_frames
        self.max_bytes, self.camera, self.objects, self.video = max_bytes, camera, tuple(objects), video
        self.samples = self.frames = self.bytes_written = self.remote_attempts = self.remote_completed = 0
        self.closed = False
        self.started = time.monotonic()
        self.frame_paths = []  # Bounded small path strings, never decoded frame tensors.
        self.step_dt = None
        self.report = {
            "schema": SCHEMA, "status": "recording", "scope": "pre-step-observability-only",
            "physicalDemoAccepted": False, "terminalStateObserved": False, "contactsMeasured": False,
            "actionsModified": False, "extraEnvironmentSteps": 0, "extraEnvironmentResets": 0,
            "camera": camera, "objects": list(objects), "maximumEpisodesCaptured": 1,
            "limits": {"samples": max_samples, "frames": max_frames, "frameStride": frame_stride,
                       "dataBytes": max_bytes},
            "remoteQueries": {"hook": "public remote_client.get_action", "attempted": 0, "completed": 0},
            "measurementTiming": "Before parent get_action and before the runner's env.step; last sample is not terminal",
            "commandTiming": "Parent mapped 50D result returned for the next step; commands are not measurements",
            "contactNote": "No contact sensor is installed by this observer; pose/proximity never proves grasp",
        }
        self._write_report()

    def _write_report(self):
        self.report.update({"samples": self.samples, "rgbFrames": self.frames, "dataBytes": self.bytes_written,
                            "wallElapsedSeconds": round(time.monotonic() - self.started, 3)})
        self.report["remoteQueries"].update(attempted=self.remote_attempts, completed=self.remote_completed)
        temporary = self.path / "capture.json.tmp"
        temporary.write_text(json.dumps(self.report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
        temporary.replace(self.path / "capture.json")

    def event(self, item):
        if self.closed:
            return False
        line = json.dumps(item, separators=(",", ":"), allow_nan=False) + "\n"
        size = len(line.encode("utf-8"))
        if self.bytes_written + size > self.max_bytes:
            self.finish("byte-limit-reached")
            return False
        self.stream.write(line)
        self.stream.flush()
        self.bytes_written += size
        return True

    def fail(self, exc):
        # Observability must not change model output/control flow on an I/O failure.
        self.report["recordingError"] = type(exc).__name__
        self.finish("recording-error")

    def before_action(self, env):
        if self.closed:
            return
        if self.samples >= self.max_samples:
            self.finish("sample-limit-reached")
            return
        base = env.unwrapped
        if base.num_envs != 1:
            raise ValueError("Observations require exactly one simulation environment")
        robot = base.scene["robot"]
        names = list(robot.joint_names)
        if len(names) != 43 or len(set(names)) != 43:
            raise ValueError("Pinned G1 must expose 43 unique simulation-order joint names")
        measured = measured_body(robot)
        measured["jointPositionRad"] = dict(zip(names, finite_snapshot(robot.data.joint_pos[0]), strict=True))
        measured["jointVelocityRadps"] = dict(zip(names, finite_snapshot(robot.data.joint_vel[0]), strict=True))
        self.step_dt = float(base.step_dt)
        if not math.isfinite(self.step_dt) or self.step_dt <= 0:
            raise ValueError("Invalid simulation step_dt")
        length = getattr(base, "episode_length_buf", None)
        if not self.event({"type": "measured-pre-step-state", "sample": self.samples,
                           "simulationStepDtSeconds": self.step_dt,
                           "episodeStepBeforeAction": finite_snapshot(length) if length is not None else None,
                           "robot": measured, "objects": {key: measured_body(base.scene[key]) for key in self.objects}}):
            return
        if self.samples == 0:
            self.report["jointNamesSimulationOrder"] = names
            self.report["physicsDevice"] = str(base.device)
            self.report["simulationStepDtSeconds"] = self.step_dt
        if self.samples % self.frame_stride == 0 and self.frames < self.max_frames:
            self._frame(base)

    def _frame(self, base):
        if self.closed:
            return
        from PIL import Image

        # Access the existing sensor output; do not call update/render/step.
        tensor = base.scene.sensors[self.camera].data.output["rgb"][0]
        if tensor.ndim != 3 or tensor.shape[2] not in (3, 4) or tensor.numel() > 4 * 2048 * 2048:
            raise ValueError("Unexpected actual RGB camera shape")
        if str(tensor.dtype) != "torch.uint8":
            raise ValueError("Recorder requires raw uint8 RGB; it never silently rescales depth/float tensors")
        frame = tensor[..., :3].detach().cpu().clone().contiguous().numpy()
        # PNG worst-case size exceeds raw RGB only slightly. Reserve before writing.
        if self.bytes_written + frame.nbytes + 65536 > self.max_bytes:
            return
        filename = f"{self.camera}-{self.frames:05d}.png"
        destination = self.path / filename
        with destination.open("xb") as stream:
            Image.fromarray(frame).save(stream, format="PNG")
        self.bytes_written += destination.stat().st_size
        self.frame_paths.append(filename)
        self.frames += 1
        self.event({"type": "measured-rgb-frame", "sample": self.samples, "file": filename,
                    "shape": list(frame.shape), "source": f"scene.sensors[{self.camera!r}].data.output['rgb']",
                    "timing": "existing camera frame read before the next action; no extra render"})

    def command(self, action):
        if self.closed:
            return
        if tuple(action.shape) != (1, 50):
            raise ValueError("Pinned parent policy must return one mapped 50D action")
        if not self.event({"type": "proposed-mapped-command-not-measurement", "sample": self.samples,
                           "shape": [1, 50], "simulationOrderJointTargets": finite_snapshot(action[0, :43]),
                           "wbcCommandTail": finite_snapshot(action[0, 43:]),
                           "wbcTailLayout": ["navigation_x", "navigation_y", "navigation_yaw", "pelvis_height",
                                             "torso_roll", "torso_pitch", "torso_yaw"],
                           "source": "unchanged super().get_action result; does not establish actual execution"}):
            return
        self.samples += 1
        self._write_report()

    def finish(self, reason):
        if self.closed:
            return
        self.closed = True
        self.report["status"] = "recorded" if reason != "recording-error" else "recording-error"
        self.report["captureEndReason"] = reason
        self.stream.close()
        if self.video and self.frame_paths and self.step_dt and shutil.which("ffmpeg"):
            destination = self.path / "camera-preview.mp4"
            # Encode only bounded files, with CPU ffmpeg. Video is a lossy preview;
            # original PNGs + JSONL remain the authoritative observation artifacts.
            remaining = self.max_bytes - self.bytes_written
            if remaining > 65536:
                command = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-n", "-framerate",
                           str(1.0 / (self.step_dt * self.frame_stride)), "-i",
                           str(self.path / f"{self.camera}-%05d.png"), "-frames:v", str(self.frames),
                           "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
                           "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2", "-fs", str(remaining - 65536),
                           str(destination)]
                try:
                    completed = subprocess.run(command, capture_output=True, timeout=30, check=False)
                    self.report["video"] = {"file": destination.name, "status": "encoded" if completed.returncode == 0
                                            else "encoder-failed", "timing": "simulation time, not wall/inference time",
                                            "originalRgbFrames": self.frames, "physicalDemoAccepted": False}
                    if destination.exists():
                        self.bytes_written += destination.stat().st_size
                except (OSError, subprocess.TimeoutExpired) as exc:
                    self.report["video"] = {"status": type(exc).__name__}
        try:
            self._write_report()
        except OSError:
            pass  # Last successful JSONL/report stays honest; never change control results.


class RecordingActionChunkingClientSidePolicy(ActionChunkingClientSidePolicy):
    """Official fixed chunk policy with bounded, non-authoritative observations."""

    def __init__(self, config, num_envs, device, remote_config, recorder):
        if num_envs != 1:
            raise ValueError("Recording policy supports exactly one environment/episode")
        self.recorder = recorder
        self._recording_resets = 0
        try:
            super().__init__(config=config, num_envs=num_envs, device=device, remote_config=remote_config)
        except Exception as exc:
            self._observe(lambda: recorder.fail(exc))
            raise
        # Instrument one public RPC without changing its arguments, response or
        # exception. Handshakes/resets are deliberately not counted as inference.
        original_get_action = self.remote_client.get_action

        def observed_remote_get_action(*args, **kwargs):
            active = not recorder.closed
            if active:
                recorder.remote_attempts += 1
            started = time.monotonic()
            try:
                result = original_get_action(*args, **kwargs)
            except Exception as exc:
                if active:
                    self._observe(lambda: recorder.event({"type": "remote-query", "status": "failed",
                                  "query": recorder.remote_attempts, "errorType": type(exc).__name__}))
                raise
            if active:
                recorder.remote_completed += 1
                self._observe(lambda: recorder.event({"type": "remote-query", "status": "completed",
                              "query": recorder.remote_attempts, "elapsedMs": round((time.monotonic() - started) * 1000, 3),
                              "scope": "public get_action RPC only; not a grasp/success witness"}))
            return result

        self.remote_client.get_action = observed_remote_get_action

    def _observe(self, callback):
        try:
            callback()
        except Exception as exc:
            try:
                self.recorder.fail(exc)
            except Exception:
                self.recorder.closed = True

    def get_action(self, env, observation):
        self._observe(lambda: self.recorder.before_action(env))
        try:
            action = super().get_action(env, observation)
        except Exception as exc:
            self._observe(lambda: self.recorder.fail(exc))
            raise
        self._observe(lambda: self.recorder.command(action))
        return action  # EXACT object from the parent: no clone, clamp, mapping, or replacement.

    def reset(self, env_ids=None):
        self._recording_resets += 1
        if self._recording_resets > 1 or self.recorder.samples > 0:
            self._observe(lambda: self.recorder.finish("parent-policy-reset-after-episode; terminal-state-not-observed"))
        else:
            self._observe(lambda: self.recorder.event({"type": "parent-policy-reset", "phase": "initial",
                                                      "extraEnvironmentReset": False}))
        return super().reset(env_ids=env_ids)

    def shutdown_remote(self, kill_server=False):
        self._observe(lambda: self.recorder.finish("parent-shutdown; terminal-state-not-observed"))
        return super().shutdown_remote(kill_server=kill_server)

    @staticmethod
    def add_args_to_parser(parser):
        parser = ActionChunkingClientSidePolicy.add_args_to_parser(parser)
        group = parser.add_argument_group("ClawSpine bounded observation capture")
        group.add_argument("--capture_dir", default=os.environ.get("CLAWSPINE_VLA_CAPTURE_DIR"))
        group.add_argument("--capture_max_samples", type=int, default=1500)
        group.add_argument("--capture_frame_stride", type=int, default=10)
        group.add_argument("--capture_max_frames", type=int, default=200)
        group.add_argument("--capture_max_bytes", type=int, default=256 * 1024 * 1024)
        group.add_argument("--capture_camera", default="robot_head_cam")
        group.add_argument("--capture_objects", nargs="+", default=["brown_box"])
        group.add_argument("--capture_video", action="store_true")
        return parser

    @staticmethod
    def from_args(args: argparse.Namespace):
        if not args.capture_dir:
            raise ValueError("Explicit --capture_dir or CLAWSPINE_VLA_CAPTURE_DIR is required")
        if args.num_envs != 1 or getattr(args, "num_episodes", None) != 1 or getattr(args, "num_steps", None) is not None:
            raise ValueError("Use --num_envs 1 --num_episodes 1, without --num_steps, for the bounded capture")
        recorder = EpisodeRecorder(args.capture_dir, args.capture_max_samples, args.capture_frame_stride,
                                   args.capture_max_frames, args.capture_max_bytes,
                                   args.capture_camera, args.capture_objects, args.capture_video)
        return RecordingActionChunkingClientSidePolicy(
            config=None, num_envs=args.num_envs, device=args.policy_device,
            remote_config=ClientSidePolicy.build_remote_config_from_args(args), recorder=recorder)
