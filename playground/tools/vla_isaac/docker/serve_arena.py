"""Persistent real Isaac/Arena backend for the native ClawSpine Harness.

Run only in the pinned runtime Docker image. One main thread owns USD, physics,
rendering, and measurements. A dedicated native policy worker owns its ZMQ
client; an independent authenticated HTTP/watchdog thread can revoke authority
while that worker is blocked. No action from a cancelled query is applied.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from dataclasses import asdict
import hashlib
import io
import json
import math
from pathlib import Path
import signal
import sys
import time
import traceback

from probe_arena_scene import finite_list, hold_action
from probe_vla_contacts import (PhysicalSampler, configure_contacts, grasp_aware_hold,
    inspect_original_support_sleep, save_camera, write_result)
from run_recorded_baseline import argument_parser, load_dependencies, public_arguments
from vla_isaac.live_transport import LiveState, goal_wire, start_http
from vla_isaac.protocol import MeasuredObjectPose, PolicyProvenance
from vla_isaac.scene_semantics import authored_scene_catalog
from vla_isaac.release_transition import NativeReleaseStopReadiness, STAGED_STOP_VERSION
from vla_isaac.clock_metadata import stream_health


WEIGHT_DIGESTS = {
    "model-00001-of-00002.safetensors": "29d7dc38f4fada7e8c1265f6ac7a938a30209d8d3271b8760e973ec506bb2ef7",
    "model-00002-of-00002.safetensors": "be6a1dc023b99a4e9b0562dbf1660a216298815177151ca42c8a18c75876fe63",
}
CHECKPOINT_SHA256 = hashlib.sha256(json.dumps(WEIGHT_DIGESTS, sort_keys=True,
    separators=(",", ":")).encode()).hexdigest()
POLICY = PolicyProvenance("nvidia-gr00t", "GN1x-Tuned-Arena-G1-Loco-Manipulation/gn1_6",
    CHECKPOINT_SHA256, "homie_v2", "g1_wbc_joint_43dof", "live")
OBSERVER_CANDIDATES = (
    {"eye": [-0.5, -4.0, 1.5], "target": [0.2, -0.7, 0.0]},
    {"eye": [2.6, -3.4, 1.9], "target": [0.1, -0.65, 0.25]},
)


def inference_call(operation, *args, **kwargs):
    """Keep lazy simulator/policy caches and subsequent writes in one Torch mode."""
    import torch
    with torch.inference_mode():
        return operation(*args, **kwargs)


def current_scene_sim_time(result, task_id):
    """Episode-local time is never carried into another prepared fixture."""
    if result is None or result.get("goal", {}).get("taskId") != task_id:
        return 0.0
    value = result.get("simTimeS", 0.0)
    if not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        raise ValueError("invalid actual episode-local simulation time")
    return float(value)


def require_native_action_or_stop(episode, now_s):
    """An expected authority revocation is a stop transition, not a Kit crash.

    The caller must hold its owner lock, issue no new model query on False, and
    use the existing measured stop controller. Keep any specific budget/cancel
    reason already chosen by BoundedEpisode; never turn revocation into allow.
    """
    try:
        episode.require_action_authority(now_s=now_s)
        return True, None
    except ValueError as error:
        if episode.state == "active":
            episode.fail("action_authority_error", now_s=now_s)
        return False, str(error)


def request_finish_if_release_ready(episode, witness, readiness, now_s):
    """Request measured stop only after released-object phase readiness.

    Called under the owner lock after the actual physics step. Both existing
    witnesses must already prove grasp and continuous contact carry. The latest
    same actual sample must finish the existing 0.5 s of stable object release,
    and its current body velocities must be within the existing limits. The
    full continuous body-stop witness is still mandatory after requesting hold.
    Recheck authority last so cancellation, stale ownership and budgets win.
    This function neither manufactures samples nor writes a robot command.
    """
    episode.tick(now_s)
    if episode.state != "active":
        return False
    if witness.episode_id != episode.admission.identity.episode_id:
        raise ValueError("completion witness belongs to another physical episode")
    if (not isinstance(readiness, NativeReleaseStopReadiness) or not readiness.ready
            or readiness.latest != witness.latest or readiness.latest != episode._witness.latest
            or readiness.thresholds != witness.thresholds or readiness.thresholds != episode._witness.thresholds):
        return False
    if any(not measured.result()[field] for measured in (witness, episode._witness)
            for field in ("graspVerified", "transportVerified")):
        return False
    authorized, _error = require_native_action_or_stop(episode, now_s)
    if not authorized:
        return False
    episode.request_finish(now_s=now_s)
    return True


def schedule_native_policy_or_stop(worker, observation, state, episode):
    """Copy/queue failures revoke the episode without abandoning its stop path."""
    def copied(value):
        return {key: copied(item) for key, item in value.items()} if isinstance(value, dict) else value.detach().clone() if hasattr(value, "detach") else deepcopy(value)
    try:
        return worker.pool.submit(worker.action, copied(observation)), None
    except Exception as error:
        with state.lock:
            state.inference_in_flight = False
            if episode.state == "active":
                episode.fail("policy_scheduling_error: " + type(error).__name__, now_s=state.clock())
        return None, "native policy scheduling failed: " + type(error).__name__


def load_suite(path):
    suite = json.loads(Path(path).read_text())
    if suite.get("schema") != "clawspine.arena-task-suite.v1" or suite.get("environment") != "galileo_g1_locomanip_pick_and_place":
        raise ValueError("expected fixed Galileo task suite")
    tasks = suite["tasks"]
    if not 1 <= len(tasks) <= 10:
        raise ValueError("one to ten preregistered cases required")
    allowed = {"objectPositionM", "destinationPositionM", "objectYawDegrees", "robotYawDegrees"}
    for task in tasks:
        if type(task["seed"]) is not int or not 0 <= task["seed"] <= 2147483647:
            raise ValueError("invalid fixed scene seed")
        offsets = task.get("offsets", {})
        if set(offsets) - allowed:
            raise ValueError("unsupported scenario override")
        for key, value in offsets.items():
            if key.endswith("PositionM"):
                if not isinstance(value, list) or len(value) != 3 or value[2] != 0:
                    raise ValueError("bounded XY offsets only")
                if not all(type(item) in (int, float) and math.isfinite(item) and abs(item) <= 0.03 for item in value):
                    raise ValueError("scenario translation exceeds preregistered 3 cm envelope")
            elif type(value) not in (int, float) or not math.isfinite(value) or abs(value) > 5:
                raise ValueError("scenario yaw exceeds preregistered five-degree envelope")
    return suite


def pose_wire(asset):
    position = finite_list(asset.data.root_pos_w[0])
    w, x, y, z = finite_list(asset.data.root_quat_w[0])
    return MeasuredObjectPose("world", tuple(position), (x, y, z, w))


def add_world_yaw(quaternion, degrees):
    w, x, y, z = quaternion
    half = math.radians(degrees) / 2
    c, s = math.cos(half), math.sin(half)
    return (c * w - s * z, c * x - s * y, c * y + s * x, c * z + s * w)


def apply_scenario(base, scenario, torch):
    """Trusted fixture preparation only; caller proves no admitted authority."""
    before = {key: pose_wire(base.scene[key]).to_wire() for key in ("robot", "brown_box", "blue_sorting_bin")}
    offsets = scenario.get("offsets", {})
    for name, position_key, yaw_key in (("brown_box", "objectPositionM", "objectYawDegrees"),
            ("blue_sorting_bin", "destinationPositionM", None), ("robot", None, "robotYawDegrees")):
        asset = base.scene[name]
        if position_key not in offsets and yaw_key not in offsets:
            continue
        pose = asset.data.root_state_w[:, :7].clone()
        if position_key in offsets:
            pose[:, :3] += torch.tensor([offsets[position_key]], dtype=pose.dtype, device=pose.device)
        if yaw_key in offsets:
            pose[0, 3:7] = torch.tensor(add_world_yaw(finite_list(pose[0, 3:7]), offsets[yaw_key]),
                dtype=pose.dtype, device=pose.device)
        asset.write_root_pose_to_sim(pose)
    return {"officialSeededResetPoses": before,
            "preparedPoses": {key: pose_wire(base.scene[key]).to_wire() for key in before},
            "scenario": deepcopy(scenario), "poseWritesOnlyBeforeAdmission": True,
            "environmentResetCountThisPreparation": 1}


def configure_third_camera(cfg):
    from isaaclab.sensors import CameraCfg
    from isaaclab.sim import PinholeCameraCfg
    cfg.scene.third_person_cam = CameraCfg(prim_path="{ENV_REGEX_NS}/ThirdPersonCamera",
        update_period=0.0, height=540, width=960, data_types=["rgb"],
        spawn=PinholeCameraCfg(focal_length=20.0, horizontal_aperture=24.0,
            clipping_range=(0.05, 100.0)),
        offset=CameraCfg.OffsetCfg(pos=tuple(OBSERVER_CANDIDATES[0]["eye"]), rot=(1, 0, 0, 0), convention="world"))


def configure_persistent_recorders(cfg):
    """Remove only upstream proximity metrics that require the removed reset term."""
    recorders = cfg.recorders
    recorder = recorders.get("success_rate") if isinstance(recorders, dict) else getattr(recorders, "success_rate", None)
    if recorder is None:
        raise ValueError("pinned upstream success_rate recorder missing before persistent-scene configuration")
    implementation = recorder.class_type
    if (implementation.__module__, implementation.__name__) != ("isaaclab_arena.metrics.success_rate", "SuccessRecorder"):
        raise ValueError("unexpected upstream success recorder implementation")
    if isinstance(recorders, dict):
        recorders["success_rate"] = None
    else:
        recorders.success_rate = None
    removed = [metric for metric in cfg.metrics if getattr(metric, "name", None) == "success_rate"]
    if len(removed) != 1:
        raise ValueError("pinned upstream success_rate metric configuration changed")
    cfg.metrics = [metric for metric in cfg.metrics if getattr(metric, "name", None) != "success_rate"]
    return {"disabledRecorderTerm": "success_rate", "disabledRecorderClass": "isaaclab_arena.metrics.success_rate.SuccessRecorder",
        "disabledMetric": "success_rate", "reason": "The upstream proximity recorder asserts the success auto-reset termination on the second reset; admitted episodes intentionally have no auto-reset success term.",
        "physicalParametersChanged": False, "policyChanged": False,
        "acceptanceSource": "strict post-physics contact/grasp/carry/placement/release/stop witness only"}


class Cameras:
    """Actual same-cycle rendered frames with original UTC + monotonic clocks."""
    def __init__(self, base, state):
        self.base, self.state = base, state
        self.sequence = 0
        self.stream = None
        self.directory = None
        self.count = 0
        self.observer_view = None

    def begin(self, directory):
        if self.stream is not None:
            self.stream.close()
        self.directory = directory / "media"
        self.directory.mkdir()
        for view in ("first-person", "third-person"):
            (self.directory / view).mkdir()
        self.stream = (self.directory / "frames.jsonl").open("x")
        self.count = 0

    def capture(self, sim_time, episode_id=None, record=False):
        import numpy as np
        from PIL import Image
        wall = int(time.time() * 1000)
        self.sequence += 1
        metadata = {"sequence": self.sequence, "capturedAtMs": wall, "simTimeS": sim_time,
                    "episodeId": episode_id, "captureBoundary": "same post-control physics/render cycle",
                    "clock": self.state.capture_clock()}
        frames = {}
        for kind, sensor_name in (("rgb", "robot_head_cam"), ("third_person", "third_person_cam")):
            pixels = self.base.scene[sensor_name].data.output["rgb"][0].detach().cpu().numpy()
            if pixels.dtype != np.uint8 or pixels.ndim != 3 or pixels.shape[2] not in (3, 4) or pixels.std() < 3:
                diagnostic = {"kind": kind, "sensor": sensor_name, "dtype": str(pixels.dtype),
                    "shape": list(pixels.shape), "std": float(pixels.std()) if pixels.size else None,
                    "min": float(pixels.min()) if pixels.size else None,
                    "max": float(pixels.max()) if pixels.size else None,
                    "capturedAtMs": wall, "sequence": self.sequence, "observerView": self.observer_view}
                diagnostics = self.state.output / "camera-diagnostics"
                diagnostics.mkdir(exist_ok=True)
                stem = f"{self.sequence:06d}-{kind}"
                if pixels.dtype == np.uint8 and pixels.ndim == 3 and pixels.shape[2] in (3, 4):
                    Image.fromarray(pixels[:, :, :3]).save(diagnostics / f"{stem}.png")
                    diagnostic["actualInvalidPng"] = f"camera-diagnostics/{stem}.png"
                (diagnostics / f"{stem}.json").write_text(json.dumps(diagnostic, indent=2) + "\n")
                self.state.event("invalid-rendered-camera", **diagnostic)
                raise ValueError("invalid actual rendered camera: " + json.dumps(diagnostic, separators=(",", ":")))
            output = io.BytesIO()
            Image.fromarray(pixels[:, :, :3]).save(output, format="PNG", compress_level=1)
            frames[kind] = ({**metadata, "kind": kind, "encoding": "png", "frame": sensor_name,
                "width": pixels.shape[1], "height": pixels.shape[0],
                **({"observerView": deepcopy(self.observer_view)} if kind == "third_person" else {})}, output.getvalue())
        depth = self.base.scene["robot_head_cam"].data.output["distance_to_image_plane"][0].detach().cpu().numpy()
        frames["depth"] = ({**metadata, "kind": "depth", "encoding": "32FC1", "frame": "robot_head_cam",
            "width": depth.shape[1], "height": depth.shape[0]}, depth.astype("<f4", copy=False).tobytes())
        with self.state.lock:
            self.state.frames = frames
        if record and self.stream is not None:
            if self.count >= 2000:
                raise ValueError("bounded per-task camera capture budget exhausted")
            files = {}
            for kind, view in (("rgb", "first-person"), ("third_person", "third-person")):
                relative = f"{view}/{self.count:06d}.png"
                (self.directory / relative).write_bytes(frames[kind][1])
                files[view] = relative
            self.stream.write(json.dumps({**metadata, "files": files}) + "\n")
            self.stream.flush()
            self.count += 1

    def close(self):
        if self.stream:
            self.stream.close()
            self.stream = None


def set_observer_view(base, state, cameras, view, torch, sim_time=0):
    """Bounded actual render warmup; only callable on the unadmitted main thread."""
    with state.lock:
        if state.authority.lease is not None:
            raise ValueError("observer camera mutation is forbidden during an admitted episode")
    third = base.scene["third_person_cam"]
    third.set_world_poses_from_view(torch.tensor([view["eye"]], dtype=torch.float32, device=base.device),
        torch.tensor([view["target"]], dtype=torch.float32, device=base.device))
    cameras.observer_view = deepcopy(view)
    last_error = None
    for attempt in range(1, 13):
        base.sim.render()
        for key in ("robot_head_cam", "third_person_cam"):
            base.scene[key].update(0.0, force_recompute=True)
        try:
            cameras.capture(sim_time)
            with state.lock:
                state.selected_camera_view = deepcopy(view)
            return {"view": deepcopy(view), "renderWarmupAttempts": attempt,
                    "actualFrameMetadata": deepcopy(state.frames["third_person"][0])}
        except ValueError as error:
            last_error = error
    raise ValueError(f"observer render failed after 12 actual render attempts: {last_error}")


def prepare_observer_camera(base, state, cameras, torch):
    views = [state.selected_camera_view] if state.selected_camera_view else list(OBSERVER_CANDIDATES)
    errors = []
    for view in views:
        try:
            result = set_observer_view(base, state, cameras, view, torch)
            state.camera_view_status = {"status": "ready", **result, "startupFallbackErrors": errors}
            state.event("observer-camera-ready", **state.camera_view_status)
            return result
        except ValueError as error:
            errors.append(str(error))
    raise ValueError("all bounded observer camera candidates failed: " + json.dumps(errors))


def snapshot(base, state, cameras, sim_time):
    robot = base.scene["robot"]
    now = int(time.time() * 1000)
    with state.lock:
        measured_clock = state.capture_clock()
        now_clock = {"kind": measured_clock["kind"], "clockId": measured_clock["clockId"],
            "nowMonotonicMs": measured_clock["capturedMonotonicMs"]}
        state.snapshot = {"robotId": state.robot_id, "sequence": cameras.sequence,
            "capturedAtMs": now, "clock": measured_clock, "simTimeS": sim_time, "pose": pose_wire(robot).to_wire(),
            "joints": {name: {"position": float(robot.data.joint_pos[0, index].cpu()),
                "velocity": float(robot.data.joint_vel[0, index].cpu())} for index, name in enumerate(robot.joint_names)},
            "objects": {key: pose_wire(base.scene[key]).to_wire() for key in ("brown_box", "blue_sorting_bin")},
            "streams": [{"name": kind, **stream_health(frame[0], now_clock)} for kind, frame in state.frames.items()],
            "episode": state.status()}


class PolicyWorker:
    """Single-thread-owned upstream ZMQ client; only native actions are returned."""
    def __init__(self, args, state):
        self.args, self.state = args, state
        self.pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="native-gr00t-client")
        self.policy = None
        self.attempted = self.completed = 0

    def initialize(self, public_args):
        return inference_call(self._initialize, public_args)

    def _initialize(self, public_args):
        from isaaclab_arena.policy.action_chunking_client import ActionChunkingClientSidePolicy
        import zmq
        self.policy = ActionChunkingClientSidePolicy.from_args(public_args)
        protocol = self.policy.protocol
        if (protocol.action_dim, protocol.action_horizon, protocol.action_chunk_length) != (50, 50, 50):
            raise ValueError("remote server does not expose the pinned native chunk contract")
        if set(protocol.observation_keys) != {"camera_obs.robot_head_cam_rgb", "policy.robot_joint_pos"}:
            raise ValueError("remote server requests unexpected native observation fields")
        self.policy.remote_client._socket.setsockopt(zmq.LINGER, 0)
        self.policy.remote_client._socket.setsockopt(zmq.SNDTIMEO, 2000)
        self.state.event("native-policy-handshake", actionDim=50, actionHorizon=50,
            actionChunkLength=50, observationKeys=list(protocol.observation_keys), policy=POLICY.to_wire())
        remote = self.policy.remote_client.get_action

        def measured_query(observation):
            with self.state.lock:
                episode = self.state.episode
                ticket = episode.begin_policy_query(now_s=self.state.clock())
                self.attempted += 1
            started = time.monotonic()
            result = remote(observation)
            with self.state.lock:
                # The original output is rejected if the owner expired/cancelled.
                episode.policy_query_completed(ticket, self.state.policy, now_s=self.state.clock())
                self.completed += 1
                self.state.event("native-model-query", sequence=self.completed,
                    durationMs=round((time.monotonic() - started) * 1000, 3),
                    identity=episode.admission.identity.to_wire(), policy=self.state.policy.to_wire())
            return result
        self.policy.remote_client.get_action = measured_query

    def reset(self, description):
        return inference_call(self._reset, description)

    def _reset(self, description):
        self.attempted = self.completed = 0
        self.policy.reset()
        self.policy.set_task_description(description)

    def action(self, observation):
        return inference_call(self.policy.get_action, None, observation)

    def close(self):
        if self.policy:
            self.pool.submit(self.policy.shutdown_remote, False).result(timeout=10)
        self.pool.shutdown(wait=True, cancel_futures=True)


def run(args, state, app):
    # Isaac lazily caches articulation/sensor tensors during env.step. A later
    # reset writes those same inference tensors in place. Keeping the complete
    # simulator-owned lifetime in one mode follows the native rollout contract;
    # changing only per-step mode made the first post-motion reset invalid.
    return inference_call(run_simulation, args, state, app)


def run_simulation(args, state, app):
    import torch
    deps = load_dependencies()
    parser = deps.policy_class.add_args_to_parser(deps.environments_parser(deps.base_parser()))
    public_args = parser.parse_args(public_arguments(args))
    builder = deps.builder(public_args)
    name, cfg = builder.build_registered()
    readiness = json.loads(Path(args.scene_readiness).read_text())
    setup = configure_contacts(cfg, builder, readiness, args)
    setup["persistentRecorderConfiguration"] = configure_persistent_recorders(cfg)
    configure_third_camera(cfg)
    inspect_original_support_sleep(cfg, setup["supportSleep"])
    env = deps.make(name, cfg=cfg)
    base = env.unwrapped
    if base.num_envs != 1 or str(base.device) != "cpu" or base.termination_manager.active_terms:
        raise ValueError("expected one CPU physics environment without automatic reset")
    if "success_rate" in base.recorder_manager.active_terms:
        raise ValueError("incompatible upstream reset recorder is still active")
    import omni.usd
    stage = omni.usd.get_context().get_stage()
    state.scene_catalog = authored_scene_catalog(readiness, builder.arena_env.task.get_task_description(),
        lambda path: stage.GetPrimAtPath(path).IsValid())
    cameras = Cameras(base, state)
    worker = PolicyWorker(args, state)
    worker.pool.submit(worker.initialize, public_args).result(timeout=90)
    state.joint_names = list(base.scene["robot"].joint_names)
    if len(state.joint_names) != 43 or len(set(state.joint_names)) != 43:
        raise ValueError("actual native G1 articulation is not 43 unique joints")
    sampler = None
    active_episode = None
    action = None
    future = None
    observation = None
    control_step = 0
    holding = False
    release_dwell = None
    result = None
    preparation = None
    last_camera = 0
    term = base.action_manager.get_term("g1_action")
    try:
        # Real native second-reset smoke before any scenario is published or
        # admitted. The official seeded preparation below resets again, so no
        # smoke pose/buffer state is silently used as the task's initial state.
        reset_started = time.monotonic()
        reset_cache_modes = []
        for _ in range(2):
            if state.authority.lease is not None:
                raise ValueError("pre-admission reset smoke unexpectedly acquired authority")
            env.reset(seed=args.seed)
            reset_cache_modes.append(bool(torch.is_inference(base.scene["robot"].data.root_link_pose_w)))
        reset_smoke = {"status": "passed", "actualNativeResets": 2, "beforeAnyAdmission": True,
            "physicsStepsCommanded": 0, "seconds": time.monotonic() - reset_started,
            "activeRecorderTerms": list(base.recorder_manager.active_terms),
            "activeAutoResetTerms": list(base.termination_manager.active_terms),
            "consistentTorchInferenceMode": torch.is_inference_mode_enabled(),
            "actualArticulationPoseCacheInferenceFlags": reset_cache_modes}
        (state.output / "native-reset-self-check.json").write_text(json.dumps(reset_smoke, indent=2) + "\n")
        state.event("native-reset-self-check", **reset_smoke)
        while not state.closed.is_set() and app.is_running():
            with state.lock:
                prepare = state.prepare_requested
                episode = state.episode
            if prepare:
                if sampler is not None:
                    result.update({"harnessAccepted": bool(state.receipt and state.receipt["status"] == "completed"),
                        "coreReceipt": state.receipt, "resourcesReleased": state.authority.lease is None,
                        "terminalOutcome": active_episode.state, "lifecycleState": active_episode.state})
                    cameras.capture(result["simTimeS"], active_episode.admission.identity.episode_id, record=True)
                    write_result(state.active_directory, result)
                    state.event("physical-episode-finalized", identity=active_episode.admission.identity.to_wire(),
                        harnessAccepted=result["harnessAccepted"], physicalDemoAccepted=result["physicalDemoAccepted"])
                    sampler.close()
                    sampler = None
                cameras.close()
                if state.authority.lease is not None:
                    raise ValueError("scene reset forbidden while any episode authority exists")
                scenario = deepcopy(state.scenario)
                deps.set_seed(scenario["seed"], env)
                observation, _ = env.reset(seed=scenario["seed"])
                preparation = apply_scenario(base, scenario, torch)
                preparation["observerCamera"] = prepare_observer_camera(base, state, cameras, torch)
                observation = base.observation_manager.compute()
                worker.pool.submit(worker.reset, builder.arena_env.task.get_task_description()).result(timeout=90)
                cameras.capture(0)
                for kind, label in (("rgb", "first-person"), ("third_person", "third-person")):
                    metadata, png = state.frames[kind]
                    filename = f"prepared-{state.scenario_index + 1:02d}-{label}.png"
                    (state.output / filename).write_bytes(png)
                    preparation.setdefault("actualCameraFrames", {})[kind] = {**metadata,
                        "file": filename, "sha256": hashlib.sha256(png).hexdigest()}
                snapshot(base, state, cameras, 0)
                with state.lock:
                    state.prepared_index = state.scenario_index
                    state.prepare_requested = False
                    state.event("scenario-prepared", preparation=preparation)
                (state.output / f"prepared-{state.scenario_index + 1:02d}.json").write_text(json.dumps(preparation, indent=2) + "\n")
                active_episode = None
                control_step = 0
                holding = False
                release_dwell = None
                action = None
                future = None
                result = None
                last_camera = 0
                continue
            with state.lock:
                camera_request = deepcopy(state.camera_view_request)
                if camera_request is not None:
                    state.camera_view_status = {"status": "applying", **camera_request}
            if camera_request is not None:
                previous_view = deepcopy(state.selected_camera_view)
                sim_time = current_scene_sim_time(result, state.scenario["taskId"])
                try:
                    calibration = set_observer_view(base, state, cameras,
                        {key: camera_request[key] for key in ("eye", "target")}, torch, sim_time)
                    filename = f"observer-view-{camera_request['requestId']:03d}.png"
                    (state.output / filename).write_bytes(state.frames["third_person"][1])
                    camera_status = {"status": "ready", "requestId": camera_request["requestId"],
                        **calibration, "actualPng": filename}
                except ValueError as error:
                    restored = set_observer_view(base, state, cameras, previous_view, torch, sim_time)
                    camera_status = {"status": "failed", "requestId": camera_request["requestId"],
                        "error": str(error), "restored": restored}
                snapshot(base, state, cameras, sim_time)
                with state.lock:
                    state.camera_view_status = camera_status
                    state.camera_view_request = None
                    state.event("observer-camera-calibrated", **camera_status)
                (state.output / f"observer-view-{camera_request['requestId']:03d}.json").write_text(json.dumps(camera_status, indent=2) + "\n")
                continue
            if episode is None or episode.state in ("completed", "cancelled", "failed"):
                # Idle simulation is explicitly paused; live acquisition/render
                # reports the same measured scene, not imagined robot motion.
                if sampler is not None:
                    result.update({"harnessAccepted": bool(state.receipt and state.receipt["status"] == "completed"),
                        "coreReceipt": state.receipt, "resourcesReleased": state.authority.lease is None,
                        "terminalOutcome": episode.state if episode else "unknown",
                        "lifecycleState": episode.state if episode else "unknown"})
                    cameras.capture(result["simTimeS"], active_episode.admission.identity.episode_id, record=True)
                    write_result(state.active_directory, result)
                    state.event("physical-episode-finalized", identity=active_episode.admission.identity.to_wire(),
                        harnessAccepted=result["harnessAccepted"], physicalDemoAccepted=result["physicalDemoAccepted"])
                    sampler.close()
                    sampler = None
                    cameras.close()
                base.sim.render()
                for key in ("robot_head_cam", "third_person_cam"):
                    base.scene[key].update(0, force_recompute=True)
                if time.monotonic() - last_camera >= 0.25:
                    sim_time = current_scene_sim_time(result, state.scenario["taskId"])
                    cameras.capture(sim_time)
                    snapshot(base, state, cameras, sim_time)
                    last_camera = time.monotonic()
                time.sleep(0.01)
                continue
            if active_episode is not episode:
                active_episode = episode
                directory = state.active_directory
                cameras.begin(directory)
                result = {"schema": "clawspine.arena-native-vla-physical-contacts.v1", "status": "active",
                    "episodeId": episode.admission.identity.episode_id,
                    "identity": episode.admission.identity.to_wire(), "goal": goal_wire(episode.admission.goal),
                    "scenarioPreparation": preparation, "setup": setup,
                    "actualObserverCamera": deepcopy(state.selected_camera_view),
                    "authoredSceneCatalog": deepcopy(state.scene_catalog),
                    "preAdmissionResetSelfCheck": reset_smoke,
                    "torchMode": {"simulatorLifecycle": "inference_mode", "policyWorkerInitializeResetAction": "inference_mode",
                        "physicsParametersChanged": False, "cachedTensorSurgery": False},
                    "authorityBoundaryHandling": {"version": "clawspine.native-authority-stop-containment.v1",
                        "budgetRevocation": "no new policy query; measured hold until verified failed drain",
                        "copyOrQueueFailure": "preserve cancellation or mark failure, then measured hold",
                        "nativeActionBudgetsChanged": False, "physicalAcceptanceThresholdsChanged": False},
                    "clock": state.capture_clock(),
                    "completionTransition": {"algorithm": STAGED_STOP_VERSION,
                        "requiredBeforeHold": "verified grasp/carry plus continuous stable object release and current body velocities within existing limits",
                        "continuousObjectReleaseS": episode._witness.thresholds.release_settle_s,
                        "requiredAfterHold": "unchanged full continuous released/body-settled witness and Core release",
                        "postHoldFullWitnessSettleS": episode._witness.thresholds.release_settle_s,
                        "cancelOwnershipExpiryAndBudgetTakePriority": True,
                        "nativeActionBudgetsChanged": False, "physicalAcceptanceThresholdsChanged": False},
                    "policy": state.policy.to_wire(), "checkpointManifest": WEIGHT_DIGESTS,
                    "checkpointHashConvention": "SHA256 of sorted compact JSON mapping both shard filenames to verified SHA256s",
                    "sceneReadinessSha256": hashlib.sha256(Path(args.scene_readiness).read_bytes()).hexdigest(),
                    "physicalDemoAccepted": False, "harnessAccepted": False, "initialResetOnly": True,
                    "nativeControlSteps": 0, "settleControlSteps": 0,
                    "actualPhysicsDt": float(base.physics_dt), "actualControlDt": float(base.step_dt),
                    "actualJointNames": state.joint_names, "cleanup": {}}
                release_dwell = NativeReleaseStopReadiness(physics_dt_s=float(base.physics_dt),
                    thresholds=episode._witness.thresholds)
                def callback(sample):
                    state.measured(sample, pose_wire(base.scene["brown_box"]))
                    release_dwell.observe(sample)
                sampler = PhysicalSampler(base, directory, readiness, setup, episode.admission.identity.episode_id,
                    lambda: worker.completed, on_sample=callback)
                result["geometry"] = sampler.geometry
                result["releaseTransition"] = release_dwell.snapshot()
                result["initialCamera"] = save_camera(base, directory, "initial")
                cameras.capture(0, episode.admission.identity.episode_id, record=True)
                sampler.armed = True
                action = hold_action(sampler.robot, term, torch)
                write_result(directory, result)
                state.event("physical-episode-started", identity=episode.admission.identity.to_wire())
            with state.lock:
                episode.tick(state.clock())
                stopping = episode.state == "stopping"
            if stopping and not holding:
                holding = True
                action = grasp_aware_hold(sampler.robot, term, action, torch)
                state.event("controller-hold-requested", identity=episode.admission.identity.to_wire(),
                    reason=episode.stop_reason, navigationZero=True, fingersOpened=False)
            if not holding and future is None:
                with state.lock:
                    authorized, authority_error = require_native_action_or_stop(episode, state.clock())
                    if authorized:
                        state.inference_in_flight = True
                if authorized:
                    # Only immutable/cloned observation tensors cross to the policy.
                    future, scheduling_error = schedule_native_policy_or_stop(worker, observation, state, episode)
                    if scheduling_error is not None:
                        authorized, authority_error = False, scheduling_error
                if not authorized:
                    holding = True
                    action = grasp_aware_hold(sampler.robot, term, action, torch)
                    state.event("action-authority-revoked-to-measured-hold",
                        identity=episode.admission.identity.to_wire(), reason=episode.stop_reason,
                        error=authority_error, newPolicyQueryIssued=False, navigationZero=True,
                        fingersOpened=False)
            if future is not None:
                if future.done():
                    with state.lock:
                        state.inference_in_flight = False
                    try:
                        candidate = future.result()
                        with state.lock:
                            if not holding:
                                episode.require_action_authority(now_s=state.clock())
                                if tuple(candidate.shape) != (1, 50) or not bool(torch.isfinite(candidate).all()):
                                    raise ValueError("invalid actual native 50D action")
                                action = candidate
                    except Exception as error:
                        with state.lock:
                            if episode.state == "active":
                                episode.fail("native_policy_error: " + type(error).__name__, now_s=state.clock())
                        state.event("native-policy-error", errorType=type(error).__name__, error=str(error))
                        holding = True
                        action = grasp_aware_hold(sampler.robot, term, action, torch)
                    future = None
                elif not holding:
                    # Physics is paused during native inference, just as upstream.
                    # HTTP/watchdog remain responsive; a cancellation switches to
                    # measured hold physics without waiting for the model response.
                    time.sleep(0.002)
                    continue
            control_step += 1
            command_holding = holding
            try:
                # Serialize the physical control boundary with host revocation
                # and Core-release acknowledgement. HTTP/inference never hold
                # this lock across a model call; one native env.step is bounded.
                with state.lock:
                    if state.authority.lease != episode.lease:
                        continue
                    episode.tick(state.clock())
                    if episode.state == "stopping" and not holding:
                        holding = True
                        action = grasp_aware_hold(sampler.robot, term, action, torch)
                    command_holding = holding
                    if not holding:
                        episode.require_action_authority(now_s=state.clock())
                    sampler.before_step(control_step, "measured-hold" if holding else "native-policy")
                    with torch.inference_mode():
                        observation, _, terminated, truncated, _ = env.step(action)
                if bool(terminated.any()) or bool(truncated.any()):
                    raise ValueError("unexpected automatic episode reset")
            except Exception as error:
                with state.lock:
                    episode.fail("physical_error: " + type(error).__name__, now_s=state.clock())
                state.event("physical-error", errorType=type(error).__name__, error=str(error))
                result.update(status="physical-error", error=str(error), physicalDemoAccepted=False)
                write_result(directory, result)
                # Invalid witness cannot be laundered into a successful receipt.
                # Continue native measured hold only if future samples remain valid.
                holding = True
                action = grasp_aware_hold(sampler.robot, term, action, torch)
            if not holding and release_dwell.ready:
                with state.lock:
                    finish = request_finish_if_release_ready(episode, sampler.witness, release_dwell, state.clock())
                if finish:
                    holding = True
                    result["modelReleaseObservedAtStep"] = control_step
                    result["releaseReadinessAtFinish"] = release_dwell.snapshot()
                    result["preHoldWitnessAtFinish"] = sampler.witness.result()
                    action = grasp_aware_hold(sampler.robot, term, action, torch)
                    result["releaseCamera"] = save_camera(base, directory, "released")
            result["settleControlSteps" if command_holding else "nativeControlSteps"] += 1
            result.update({"witness": sampler.witness.result(), "physicsSamples": sampler.physics_steps + 1,
                "simTimeS": sampler.physics_steps * float(base.physics_dt),
                "modelRpc": {"attempted": worker.attempted, "completed": worker.completed},
                "releaseTransition": release_dwell.snapshot(),
                "lastPhysicalSample": asdict(sampler.latest), "maxMeasuredNormalForcesN": sampler.max_forces,
                "status": "physical-witness-passed" if sampler.witness.result()["ok"] else episode.state,
                "lifecycleState": episode.state, "lifecycleReason": episode.stop_reason,
                "physicalDemoAccepted": sampler.witness.result()["ok"],
                "harnessAccepted": bool(state.receipt and state.receipt["status"] == "completed")})
            if control_step % args.capture_frame_stride == 0 or state.drained is not None:
                cameras.capture(result["simTimeS"], episode.admission.identity.episode_id, record=True)
                snapshot(base, state, cameras, result["simTimeS"])
                write_result(directory, result)
            if state.drained is not None:
                if "finalCamera" not in result:
                    result["finalCamera"] = save_camera(base, directory, "final")
                    write_result(directory, result)
                # Keep physically measuring the hold until Core's independently
                # verified release acknowledgement; heartbeat remains mandatory.
                time.sleep(0.01)
    finally:
        if sampler is not None:
            sampler.close()
        cameras.close()
        worker.close()
        env.close()


def main():
    parser = argument_parser()
    parser.add_argument("--host", choices=["127.0.0.1"], default="127.0.0.1")
    parser.add_argument("--port", type=int, default=28559)
    parser.add_argument("--token-file", required=True)
    parser.add_argument("--task-suite", required=True)
    parser.add_argument("--scene-readiness", required=True)
    parser.add_argument("--disable-support-sleep", action="store_true")
    parser.add_argument("--robot-id", default="g1-arena")
    args = parser.parse_args()
    if not Path("/.dockerenv").exists() or args.device != "cpu":
        raise ValueError("run only in pinned Docker runtime with CPU PhysX and GPU rendering")
    if not args.disable_support_sleep:
        raise ValueError("this preregistered Harness suite requires explicit --disable-support-sleep")
    if not 1 <= args.capture_frame_stride <= 10:
        raise ValueError("camera recording must capture at least five simulation frames per second")
    sys.stdout.reconfigure(line_buffering=True, write_through=True)
    sys.stderr.reconfigure(line_buffering=True, write_through=True)
    suite = load_suite(args.task_suite)
    state = LiveState(args.robot_id, POLICY, suite["tasks"], args.output_dir)
    server = start_http(state, args.token_file, args.port)
    app = None
    def stop(_signum, _frame):
        with state.lock:
            if state.episode and state.authority.lease is not None:
                state.episode.fail("process_shutdown_requested", now_s=state.clock())
                state.event("shutdown-deferred-until-physical-drain")
            else:
                state.closed.set()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        from isaaclab_arena.cli.isaaclab_arena_cli import get_isaaclab_arena_cli_parser
        from isaaclab_arena.utils.isaaclab_utils.simulation_app import get_app_launcher
        arena_args, _ = get_isaaclab_arena_cli_parser().parse_known_args(public_arguments(args))
        app = get_app_launcher(arena_args).app
        state.event("starting", suiteId=suite["suiteId"], policy=POLICY.to_wire())
        run(args, state, app)
    except Exception as error:
        state.event("backend-fatal", errorType=type(error).__name__, error=str(error))
        traceback.print_exc()
        raise
    finally:
        server.shutdown()
        state.close()
        if app:
            app.close()


if __name__ == "__main__":
    main()
