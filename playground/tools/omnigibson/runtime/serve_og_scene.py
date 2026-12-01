"""Same unified robot API on a real OG SceneSession; no task-specific program.

The main thread exclusively owns OG/PhysX/cameras. One independent worker owns
the original native GR00T socket/chunker. HTTP/watchdog use only UnifiedState.
No production fake-engine, fake-policy, scene-reset or task-evaluator CLI exists.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import hashlib
import io
import json
import math
import os
from pathlib import Path
import signal
import sys
import time
import traceback

from og_unified_transport import PROTOCOL, TERMINAL, UnifiedState, start_http
from og_native_navigation import (
    navigation_command, navigation_stop_measurement, navigation_stop_outcome,
    world_translation_direction, yaw_of, NAVIGATION_POSITION_TOLERANCE_M,
    NAVIGATION_HEADING_TOLERANCE_RAD,
)

POLICY = {"provider": "nvidia-gr00t", "model": "GN1x-Tuned-Arena-G1-Loco-Manipulation/gn1_6",
    "checkpointSha256": "83a2b9658f3a775b9e4bb2e2ba10c8c8f4abadd0c93a5e6715da9a922f751518",
    "controller": "homie_v2", "embodiment": "g1_wbc_joint_43dof", "executionMode": "live"}

def json_value(value):
    if hasattr(value, "tolist"):
        return json_value(value.tolist())
    if isinstance(value, dict):
        return {str(key): json_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [json_value(item) for item in value]
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float) and math.isfinite(value):
        return value
    raise ValueError("Nonfinite or unsupported actual measurement")

def write_json(path, value):
    path = Path(path)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(json_value(value), indent=2, allow_nan=False) + "\n")
    temporary.replace(path)

def authored_metadata(value):
    """Only authored configuration may contain unbounded values; measurements may not."""
    if isinstance(value, float) and not math.isfinite(value):
        return {"$nonfinite": "NaN" if math.isnan(value) else "Infinity" if value > 0 else "-Infinity"}
    if hasattr(value, "tolist"):
        return authored_metadata(value.tolist())
    if isinstance(value, dict):
        return {str(key): authored_metadata(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [authored_metadata(item) for item in value]
    if isinstance(value, Path):
        return str(value)
    return json_value(value)

def wxyz(state):
    x, y, z, w = state["root_orientation_xyzw"]
    return [float(w), float(x), float(y), float(z)]

def public_pose(measured):
    return {"frame": "world", "position": dict(zip("xyz", json_value(measured["root_position_world"]))),
        "orientation": dict(zip("xyzw", json_value(measured["root_orientation_xyzw"])))}

def translation_obstructed(engine, action):
    """Original 3-ray rule; only simulator query and actual robot path binding differ."""
    measured = engine.observe()
    position = measured["root_position_world"]
    direction = world_translation_direction(float(action[43]), float(action[44]), yaw_of(wxyz(measured)))
    if direction is None:
        return False
    for height in (0.20, 0.65, 1.0):
        origin = (float(position[0]) + direction[0] * 0.20,
            float(position[1]) + direction[1] * 0.20, engine.floor_z + height)
        hit = engine.raycast_closest(origin, direction, 0.35)
        path = str(hit.get("rigidBody", ""))
        own = path == engine.robot_prim_path or path.startswith(engine.robot_prim_path.rstrip("/") + "/")
        if hit.get("hit") and not own:
            return True
    return False

def native_policy_factory(args):
    root = Path(os.environ.get("CLAWSPINE_ARENA_POLICY_CLIENT_ROOT",
        str(Path(__file__).resolve().parent.parent / "arena-policy-client"))).resolve()
    if not (root / "arena_policy_client/client.py").is_file():
        raise RuntimeError("Snapshot native policy client is missing")
    sys.path.insert(0, str(root))
    import arena_policy_client
    if not Path(arena_policy_client.__file__).resolve().is_relative_to(root):
        raise RuntimeError("Native policy client import escaped its deployment snapshot")
    return arena_policy_client.create_g1_policy(args.remote_host, args.remote_port, args.remote_timeout_ms)

class NativePolicyWorker:
    def __init__(self, state, factory):
        self.state, self.factory = state, factory
        self.pool = ThreadPoolExecutor(1, thread_name_prefix="og-native-vla-owner")
        self.policy, self.execution_id = None, None

    def initialize(self):
        if self.policy is not None:
            return
        self.policy = self.factory()
        p = self.policy.protocol
        if (p.action_dim, p.action_horizon, p.action_chunk_length) != (50, 50, 50):
            raise RuntimeError("Native G1 handshake dimensions changed")
        if set(p.observation_keys) != {"camera_obs.robot_head_cam_rgb", "policy.robot_joint_pos"}:
            raise RuntimeError("Native G1 observation contract changed")
        original = self.policy.remote_client.get_action
        def query(observation):
            with self.state.lock:
                e = self.require_active(self.execution_id)
                if e["policyQueriesAttempted"] >= e["maxPolicyQueries"]:
                    self.state.request_stop("native-query-budget-exhausted", "stopped")
                    raise RuntimeError("Native query budget exhausted")
                e["policyQueriesAttempted"] += 1
                query_number = e["policyQueriesAttempted"]
            started = time.monotonic()
            value = original(observation)
            with self.state.lock:
                self.require_active(self.execution_id, expected=e)
                e["policyQueriesCompleted"] += 1
                self.state.event("native-model-query", executionId=e["executionId"], identity=e["identity"],
                    query=query_number, durationMs=(time.monotonic() - started) * 1000)
            return value
        self.policy.remote_client.get_action = query

    def require_active(self, execution_id, expected=None):
        self.state.tick()
        e = self.state.execution
        if e is None or e["status"] != "active" or e["executionId"] != execution_id or expected is not None and e is not expected:
            raise RuntimeError("Native policy authority revoked")
        return e

    def get(self, observation, execution_id):
        self.initialize()
        with self.state.lock:
            e = self.require_active(execution_id)
            intent = e["request"]["intent"]
        if self.execution_id != execution_id:
            self.execution_id = execution_id
            self.policy.reset()
            self.policy.set_task_description(intent)
        with self.state.lock:
            self.require_active(execution_id, expected=e)
        action = self.policy.get_action(None, observation)
        with self.state.lock:
            self.require_active(execution_id, expected=e)
        return action

    def close(self, timeout=65):
        def close_owned():
            if self.policy is not None:
                self.policy.shutdown_remote(kill_server=False)
        future = self.pool.submit(close_owned)
        try:
            future.result(timeout=timeout)
        finally:
            self.pool.shutdown(wait=False, cancel_futures=False)

class MeasuredRecorder:
    def __init__(self, state, engine):
        self.state, self.engine = state, engine
        self.sequence = int(engine.physics_steps)
        self.frame_sequence = 0
        self.control_source = "authoring-hold"
        self.quiet_since = None
        self.stop_candidate = None
        self.latest_rgb, self.latest_frame = None, None
        self.media = state.output / "media"
        self.media.mkdir(exist_ok=True)
        self.frames = (self.media / "frames.jsonl").open("x")

    def capture_measurements(self, physics_event=False):
        measured = json_value(self.engine.observe())
        sequence = int(self.engine.physics_steps)
        if physics_event:
            if sequence != self.sequence + 1:
                raise RuntimeError("Missing/repeated actual OG physics callback")
            self.sequence = sequence
        elif sequence != self.sequence:
            raise RuntimeError("Physics advanced without the recorder callback")
        sim_time = sequence * 0.005
        names = measured["joint_names"]
        if len(names) != 43 or len(set(names)) != 43:
            raise RuntimeError("Actual G1 no longer has 43 unique joints")
        joints = {name: {"position": measured["joint_positions"][i], "velocity": measured["joint_velocities"][i]} for i, name in enumerate(names)}
        # Preserve original stop threshold meaning: native root linear speed is COM.
        linear = measured.get("root_linear_velocity_com_world", measured["root_linear_velocity_world"])
        angular = measured["root_angular_velocity_world"]
        upper = max(abs(value["velocity"]) for name, value in joints.items() if not any(part in name for part in ("hip", "knee", "ankle")))
        metrics = {"linearSpeedMps": math.sqrt(sum(x*x for x in linear)), "angularSpeedRadps": math.sqrt(sum(x*x for x in angular)), "upperJointSpeedRadps": upper}
        quiet = metrics["linearSpeedMps"] <= .10 and metrics["angularSpeedRadps"] <= .20 and upper <= .20
        audit = json_value(self.engine.audit_snapshot())
        objects = json_value(self.engine.catalog())
        scene_joints = audit.get("sceneJoints", {})
        for obj in objects.values():
            if isinstance(obj, dict) and isinstance(obj.get("joints"), list):
                obj["joints"] = [scene_joints.get(item.get("id"), item) for item in obj["joints"]]
        with self.state.lock:
            e = self.state.execution
            if physics_event and e and e["status"] in ("active", "stopping"):
                e["physicsSteps"] += 1
            if physics_event:
                if e and e["status"] == "stopping" and self.control_source == "measured-hold" and quiet:
                    self.quiet_since = sim_time if self.quiet_since is None else self.quiet_since
                    metrics["stableDurationS"] = sim_time - self.quiet_since
                    if metrics["stableDurationS"] >= .50:
                        self.stop_candidate = (e["executionId"], deepcopy(metrics))
                else:
                    self.quiet_since = None
                    self.stop_candidate = None
            common = {"schema": "clawspine.unified-sim-sample.v1", "runId": self.state.run_id,
                "sceneId": self.state.scene_id, "robotId": self.state.robot_id, "embodiment": "g1_wbc_joint_43dof",
                "sequence": sequence, "capturedAtMs": int(time.time()*1000), "clock": self.state.measured_clock(),
                "simTimeS": sim_time, "engineSimTimeS": float(self.engine.sim_time_s),
                "sampleKind": "actual-physics-step" if physics_event else "read-only-refresh-no-physics",
                "phase": self.state.phase, "pose": public_pose(measured), "joints": joints,
                "baseLinearVelocity": dict(zip("xyz", linear)), "baseAngularVelocity": dict(zip("xyz", angular)),
                "measurements": metrics, "controlSource": self.control_source, "sceneJoints": scene_joints,
                "engineAudit": audit, "execution": self.state.status()}
            self.state.audit_snapshot = deepcopy(common)
            self.state.audit.write(json.dumps(common, allow_nan=False)+"\n"); self.state.audit.flush()
            self.state.snapshot = {key: deepcopy(common[key]) for key in ("robotId", "sequence", "capturedAtMs", "clock", "simTimeS", "pose", "joints", "execution")}
            self.state.snapshot["objects"] = objects
            self.state.snapshot["streams"] = self.state.stream_health()
        return common

    def finish_stop_after_control_block(self):
        # Never let HTTP acknowledge release while OG is still inside remaining
        # substeps of a control block. The threshold itself remains unchanged.
        if self.stop_candidate is None:
            return
        measured = json_value(self.engine.observe())
        with self.state.lock:
            e = self.state.execution
            if e is None or e["status"] != "stopping" or e["executionId"] != self.stop_candidate[0]:
                return
            metrics = deepcopy(self.stop_candidate[1])
            if e["skill"] == "navigate":
                metrics["navigation"] = navigation_stop_measurement(measured["root_position_world"], wxyz(measured), e["request"]["target"])
                e["reason"], e["_outcome"] = navigation_stop_outcome(e["reason"], e.get("_outcome", "stopped"), metrics["navigation"])
                self.state.event("navigation-stopped-pose", identity=e["identity"], measurement=metrics["navigation"])
            self.state.finish_stopped(metrics)
            write_json(self.state.output / ("execution-"+e["executionId"]+".json"), self.state.status())
        self.capture_measurements(False)

    def cameras(self):
        import numpy as np
        from PIL import Image
        before = (int(self.engine.physics_steps), float(self.engine.sim_time_s))
        values = self.engine.capture()
        after = (int(self.engine.physics_steps), float(self.engine.sim_time_s))
        if before != after or values["physicsSequence"] != before[0] or float(values["simTimeS"]) != before[1]:
            raise RuntimeError("Camera capture advanced physics or mislabeled its source")
        self.frame_sequence += 1
        metadata = {"frameId": f"{self.state.clock_id}-{self.frame_sequence}", "sequence": self.frame_sequence,
            "capturedAtMs": int(values["capturedAtMs"]),
            "clock": {"kind": "linux-monotonic", "clockId": self.state.clock_id,
                "capturedMonotonicMs": int(values["capturedMonotonicMs"])},
            "simTimeS": before[0]*.005, "engineSimTimeS": before[1], "physicsSequence": before[0],
            "phase": self.state.phase, "executionId": self.state.execution["executionId"] if self.state.execution else None,
            "episodeId": self.state.execution["identity"]["episodeId"] if self.state.execution else None}
        files = {}
        for kind in ("rgb", "third_person"):
            pixels = np.asarray(values[kind])
            if pixels.ndim != 3 or pixels.shape[2] != 3 or pixels.dtype != np.uint8 or pixels.std() < .3:
                raise RuntimeError("Missing/flat/invalid actual camera: "+kind)
            stream = io.BytesIO(); Image.fromarray(pixels).save(stream, format="PNG"); encoded = stream.getvalue()
            frame = {**metadata, "width": pixels.shape[1], "height": pixels.shape[0], "encoding": "png"}
            with self.state.lock:
                self.state.frames[kind] = (frame, encoded)
            filename = f"{kind}-{self.frame_sequence:07d}.png"; (self.media / filename).write_bytes(encoded)
            files[kind] = {"file": filename, "sha256": hashlib.sha256(encoded).hexdigest()}
            if kind == "rgb":
                self.latest_rgb = pixels.copy(); self.latest_frame = deepcopy(frame)
        depth = np.asarray(values["depth"], dtype="<f4")
        if depth.shape != self.latest_rgb.shape[:2]:
            raise RuntimeError("Actual depth/RGB dimensions differ")
        encoded = depth.tobytes(order="C")
        depth_frame = {**metadata, "width": depth.shape[1], "height": depth.shape[0], "encoding": "32FC1", "unit": "m"}
        with self.state.lock:
            self.state.frames["depth"] = (depth_frame, encoded)
        filename = f"depth-{self.frame_sequence:07d}.f32"; (self.media / filename).write_bytes(encoded)
        files["depth"] = {"file": filename, "sha256": hashlib.sha256(encoded).hexdigest(), "encoding": "32FC1", "unit": "m", "width": depth.shape[1], "height": depth.shape[0]}
        self.frames.write(json.dumps({**metadata, "files": files})+"\n"); self.frames.flush()

    def close(self):
        self.frames.close()

class OgUnifiedBody:
    def __init__(self, state, engine, worker):
        self.state, self.engine, self.worker = state, engine, worker
        self.recorder = MeasuredRecorder(state, engine)
        engine.set_physics_observer(lambda: self.recorder.capture_measurements(True))
        self.held = engine.hold_action()
        self.active_id = None
        self.future, self.future_execution = None, None
        self.last_render = -math.inf
        self.last_camera_physics = int(engine.physics_steps)

    def prepare(self, warmup_steps=100):
        self.state.phase = self.engine.phase = "authoring"
        self.recorder.capture_measurements(False)
        for _ in range(warmup_steps):
            if self.state.closed.is_set() or self.state.shutdown_requested:
                raise RuntimeError("Authoring preparation cancelled before admission")
            self.engine.step(self.held, control_source="authoring-hold")
        self.recorder.cameras(); initial = self.recorder.capture_measurements(False)
        measured = self.engine.observe(); q = measured["root_orientation_xyzw"]
        height = float(measured["root_position_world"][2]) - self.engine.floor_z
        if not .55 < height < .95 or initial["measurements"]["linearSpeedMps"] > .3 or 1-2*(float(q[0])**2+float(q[1])**2) < math.cos(math.radians(12)):
            raise RuntimeError("Actual G1 authoring standing probe failed; no admission permitted")
        self.state.phase = self.engine.phase = "prepared"
        with self.state.lock:
            self.state.description = {"protocol": PROTOCOL, "robotId": self.state.robot_id, "embodiment": "g1_wbc_joint_43dof",
                "jointNames": list(measured["joint_names"]), "policy": deepcopy(POLICY), "skills": ["navigate", "manipulate"],
                "cameraKinds": ["rgb", "depth", "third_person"], "scene": {"id": self.state.scene_id, "simulator": "OmniGibson", "nativeRobotPrimPath": self.engine.robot_prim_path},
                "observations": "Actual cameras/proprioception and generic full-scene object/joint catalog; not visual-only perception, no task predicates or reference plan",
                "taskJudge": False, "physicsDevice": "cpu", "renderDevice": "cuda:0", "nativeActionDim": 50,
                "navigationTolerance": {"positionM": NAVIGATION_POSITION_TOLERANCE_M, "headingRad": NAVIGATION_HEADING_TOLERANCE_RAD,
                    "verifiedAt": "after-actual-0.5-second-measured-stop", "outsideTolerance": "failed-no-authority-resume"},
                "scheduling": "200Hz explicit PD / 50Hz native WBC; physics paused while idle or awaiting native policy, render and owner watchdog continue",
                "manipulation": "Unchanged box-specialized GR00T zero-shot; no guaranteed fixture skill coverage"}
        initial = self.recorder.capture_measurements(False)
        write_json(self.state.output / "ready.json", {"description": self.state.description, "initial": initial,
            "authoringControlSteps": warmup_steps, "automaticTaskResets": False,
            "sceneSessionMetadata": authored_metadata(getattr(self.engine, "metadata", {})), "taskSuccessClaimed": False})
        self.state.event("backend-ready", actualJointCount=43, actualPhysicsSteps=int(self.engine.physics_steps),
            nativePolicyHandshakeVerified=True, simulator="OmniGibson")

    def render_if_due(self):
        if self.state.clock() - self.last_render >= .25 or int(self.engine.physics_steps)-self.last_camera_physics >= 20:
            self.recorder.cameras(); self.recorder.capture_measurements(False)
            # Use the actual render capture timestamp, not serialization end.
            # Slow CPU PhysX must not turn .1 simulated seconds into several
            # wall seconds of stale images. This never relabels a cached frame.
            self.last_render = self.recorder.latest_frame["clock"]["capturedMonotonicMs"] / 1000
            self.last_camera_physics = int(self.recorder.latest_frame["physicsSequence"])

    def tick(self):
        import numpy as np
        self.state.tick()
        with self.state.lock:
            e = self.state.execution
            status = e["status"] if e else "idle"
        if self.future is not None and (e is None or self.future_execution != e["executionId"] or status in TERMINAL):
            if self.future.done():
                try: self.future.result()
                except Exception: pass
                self.state.event("late-native-result-discarded", executionId=self.future_execution)
                self.future = None
            elif status == "active" and e["skill"] == "manipulate":
                self.render_if_due(); return "waiting-for-revoked-worker"
        if status in TERMINAL or status == "idle":
            if self.state.shutdown_requested:
                self.state.closed.set(); return "closed"
            self.render_if_due(); return "idle"
        if self.active_id != e["executionId"]:
            self.active_id = e["executionId"]
            self.held = self.engine.hold_action()
            self.recorder.quiet_since = None; self.recorder.stop_candidate = None
        if status == "stopping":
            if self.recorder.control_source != "measured-hold": self.held = self.engine.hold_action()
            action, source = self.held, "measured-hold"
            with self.state.lock: e["holdControlSteps"] += 1
        elif e["skill"] == "navigate":
            measured = self.engine.observe()
            command, arrived = navigation_command(measured["root_position_world"], wxyz(measured), e["request"]["target"])
            action = self.held.copy(); action[43:46] = command
            if arrived or translation_obstructed(self.engine, action):
                with self.state.lock: self.state.request_stop("navigation-pose-reached" if arrived else "navigation-obstacle", "stopped" if arrived else "failed")
                return "navigation-stop-requested"
            source = "navigation-homie-v2"
            with self.state.lock: e["navigationControlSteps"] += 1
        else:
            if self.future is None:
                self.render_if_due()
                q = np.asarray(self.engine.native_joint_observation(), dtype=np.float32).copy()
                rgb = self.recorder.latest_rgb[None].copy()
                obs = {"camera_obs": {"robot_head_cam_rgb": rgb}, "policy": {"robot_joint_pos": q}}
                self.future_execution = e["executionId"]
                self.state.event("native-policy-input", executionId=e["executionId"], identity=e["identity"],
                    physicsSequence=self.recorder.sequence, cameraFrame=deepcopy(self.recorder.latest_frame),
                    rgbBytesSha256=hashlib.sha256(rgb.tobytes()).hexdigest(), nativeJointBytesSha256=hashlib.sha256(q.tobytes()).hexdigest(), nativeJointPositions=q.tolist())
                self.future = self.worker.pool.submit(self.worker.get, obs, e["executionId"])
            if not self.future.done():
                self.render_if_due(); return "waiting-for-native-policy"
            try:
                value = self.future.result()
                action = value.detach().cpu().numpy()[0] if hasattr(value, "detach") else np.asarray(value)[0]
                if self.future_execution != e["executionId"] or action.shape != (50,) or not np.isfinite(action).all():
                    raise RuntimeError("Invalid or foreign native action")
            except Exception as error:
                with self.state.lock:
                    self.state.request_stop("native-policy-error:"+type(error).__name__, "failed")
                    self.state.event("native-policy-error", executionId=self.future_execution, error=str(error))
                self.future = None; return "native-policy-failed"
            self.future = None
            with self.state.lock:
                self.state.tick()
                if e is not self.state.execution or e["status"] != "active": return "revoked-native-action"
                e["nativeControlSteps"] += 1
            source = "native-gr00t-50d"
            self.held = self.engine.hold_action()
        with self.state.lock:
            self.state.tick()
            if source != "measured-hold" and (e is not self.state.execution or e["status"] != "active"):
                return "revoked-before-physics"
            self.state.event("robot-control", executionId=e["executionId"], identity=e["identity"],
                controlSource=source, action50d=json_value(action), nextPhysicsSequence=self.recorder.sequence+1)
        self.recorder.control_source = source
        self.engine.phase = "draining" if source == "measured-hold" else "admitted"
        self.engine.step(action, control_source=source)
        measured = self.engine.observe()
        if float(measured["root_position_world"][2])-self.engine.floor_z < .45:
            with self.state.lock: self.state.request_stop("robot-base-height-fall", "failed")
        self.recorder.finish_stop_after_control_block()
        if e["status"] in TERMINAL:
            self.engine.phase = self.state.phase
        # Same wall-clock cadence while acting, draining, idle or awaiting VLA.
        # Native rendering remains main-thread and must not advance physics.
        self.render_if_due()
        return "physics-stepped"

def parser():
    result = argparse.ArgumentParser(description=__doc__)
    result.add_argument("--scene", required=True)
    result.add_argument("--run-id", required=True)
    result.add_argument("--robot-id", default="g1-sim")
    result.add_argument("--output-dir", required=True)
    result.add_argument("--token-file", required=True)
    result.add_argument("--admin-token-file", required=True)
    result.add_argument("--port", type=int, default=28561)
    result.add_argument("--remote-host", default="127.0.0.1")
    result.add_argument("--remote-port", type=int, default=28557)
    result.add_argument("--remote-timeout-ms", type=int, default=60000)
    result.add_argument("--spawn")
    result.add_argument("--seed", type=int, default=42)
    return result

def main():
    args = parser().parse_args()
    if args.remote_host != "127.0.0.1" or not 1024 <= args.port <= 65535 or not 1024 <= args.remote_port <= 65535:
        raise ValueError("Explicit local body and policy ports required")
    if not 1 <= args.remote_timeout_ms <= 120000:
        raise ValueError("Bounded native policy timeout required")
    state = UnifiedState(args.robot_id, args.scene, args.run_id, args.output_dir)
    http = start_http(state, args.token_file, args.admin_token_file, args.port)
    worker = NativePolicyWorker(state, lambda: native_policy_factory(args))
    engine, body = None, None
    def stop(_signal, _frame):
        with state.lock:
            state.shutdown_requested = True
            if state.execution and state.execution["status"] in ("active", "stopping"):
                state.request_stop("process-shutdown", "cancelled")
            else:
                state.closed.set()
    signal.signal(signal.SIGTERM, stop); signal.signal(signal.SIGINT, stop)
    try:
        worker.pool.submit(worker.initialize).result(timeout=args.remote_timeout_ms/1000+5)
        if state.closed.is_set() or state.shutdown_requested:
            return
        from og_scene_session import SceneSession
        engine = SceneSession(args.scene, Path(args.output_dir)/"scene", seed=args.seed, spawn=args.spawn, robot_id=args.robot_id,
            adapter_root=Path(__file__).resolve().parent.parent/"g1-adapter")
        body = OgUnifiedBody(state, engine, worker)
        body.prepare(100)
        while not state.closed.is_set():
            phase = body.tick()
            if phase != "physics-stepped": time.sleep(.005)
    except BaseException as error:
        with state.lock: state.request_stop("backend-exception:"+type(error).__name__, "failed")
        write_json(state.output/"failure.json", {"error": str(error), "type": type(error).__name__,
            "traceback": traceback.format_exc(), "taskSuccessClaimed": False})
        raise
    finally:
        state.closed.set()
        try:
            write_json(state.output/"backend-final.json", {"phase": state.phase, "execution": state.status(),
                "lastMeasurement": state.audit_snapshot, "shutdownRequested": state.shutdown_requested,
                "noFakeStopOnException": True})
        finally:
            try:
                http.shutdown(); http.server_close()
                if body is not None: body.recorder.close()
                if engine is not None: engine.close()
            finally:
                try: worker.close(timeout=args.remote_timeout_ms/1000+5)
                finally: state.events.close(); state.audit.close()

if __name__ == "__main__":
    main()
