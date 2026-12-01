"""Static Habitat agent/sensor context fixture, never a robot benchmark actor.

JSONL stdin commands: begin, snapshot, transact, step (resident reference), close.
Each transact restores the supplied state, executes one real action/readback,
and saves state atomically in this process. Physics is always disabled. This is
NOT a snapshot of dynamic objects, contacts, controllers, RNG or world physics.

GPU identity uses the current EGL display, not the requested device number:
https://registry.khronos.org/EGL/extensions/EXT/EGL_EXT_device_query.txt
https://registry.khronos.org/EGL/extensions/NV/EGL_NV_device_cuda.txt
"""

import base64
import copy
import ctypes
import hashlib
import io
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import time
import uuid


SNAPSHOT_SCHEMA = "rsi-infra.static-habitat-agent-sensors.v1"
SNAPSHOT_SCOPE = {
    "world": "static_scene",
    "physics_enabled": False,
    "saved_state": "agent_pose_and_complete_sensor_extrinsics_only",
    "dynamic_objects_contacts_controllers_rng": "unsupported",
}


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"),
                                     allow_nan=False).encode()).hexdigest()


def emit(value):
    print(json.dumps(value, separators=(",", ":"), allow_nan=False), flush=True)


def gpu_identity(config):
    """Inspect the current GL context and its CUDA device; never infer multi-GPU.

    Called only after Simulator construction on its owner thread. A unique GPU
    inventory plus the independently supplied known UUID permits a documented
    single-device fallback when the EGL extension is unavailable.
    """
    requested = config.get("gpu_device_id", 0)
    expected = config.get("expected_gpu_uuid")
    known = config.get("known_gpu_uuids", [])
    result = {"status": "unsupported", "source": None,
              "requested_gpu_device_id": requested,
              "expected_gpu_uuid": expected, "known_gpu_uuids": known,
              "egl_device_handle": None, "egl_cuda_device": None,
              "cu_device_uuid": None, "assigned_uuid": None,
              "egl_cuda_mapping_verified": False}
    inventory = []
    try:
        raw = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=index,uuid,pci.bus_id,name",
             "--format=csv,noheader"], text=True, timeout=10)
        for line in raw.splitlines():
            fields = [field.strip() for field in line.split(",", 3)]
            if len(fields) == 4:
                inventory.append(dict(zip(("index", "uuid", "pci_bus_id", "name"), fields)))
    except Exception as exc:
        result["inventory_error"] = type(exc).__name__
    result["inventory"] = inventory
    try:
        egl = ctypes.CDLL("libEGL.so.1")
        egl.eglGetCurrentDisplay.argtypes = []
        egl.eglGetCurrentDisplay.restype = ctypes.c_void_p
        egl.eglGetProcAddress.argtypes = [ctypes.c_char_p]
        egl.eglGetProcAddress.restype = ctypes.c_void_p
        display = egl.eglGetCurrentDisplay()
        if not display:
            raise RuntimeError("NO_CURRENT_EGL_DISPLAY")

        def extension(name, return_type, *arguments):
            address = egl.eglGetProcAddress(name.encode())
            if not address:
                raise RuntimeError("UNSUPPORTED_" + name)
            return ctypes.CFUNCTYPE(return_type, *arguments)(address)

        attrib = ctypes.c_ssize_t
        query_display = extension("eglQueryDisplayAttribEXT", ctypes.c_uint,
                                  ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(attrib))
        query_device = extension("eglQueryDeviceAttribEXT", ctypes.c_uint,
                                 ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(attrib))
        device = attrib()
        if not query_display(display, 0x322C, ctypes.byref(device)) or not device.value:
            raise RuntimeError("EGL_DEVICE_QUERY_FAILED")
        result["egl_display_handle"] = hex(display)
        result["egl_device_handle"] = hex(device.value)
        cuda_device = attrib()
        if not query_device(ctypes.c_void_p(device.value), 0x323A, ctypes.byref(cuda_device)):
            raise RuntimeError("EGL_CUDA_DEVICE_QUERY_UNSUPPORTED")
        result["egl_cuda_device"] = cuda_device.value
        # EGL_NV_device_cuda returns a CUdevice-compatible handle directly.
        cuda = ctypes.CDLL("libcuda.so.1")
        cuda.cuInit.argtypes, cuda.cuInit.restype = [ctypes.c_uint], ctypes.c_int
        status = cuda.cuInit(0)
        if status:
            raise RuntimeError("CU_INIT_" + str(status))
        get_uuid = getattr(cuda, "cuDeviceGetUuid_v2", None) or cuda.cuDeviceGetUuid
        uuid_bytes = (ctypes.c_ubyte * 16)()
        get_uuid.argtypes, get_uuid.restype = [ctypes.c_void_p, ctypes.c_int], ctypes.c_int
        status = get_uuid(ctypes.byref(uuid_bytes), ctypes.c_int(cuda_device.value))
        if status:
            raise RuntimeError("CU_DEVICE_UUID_" + str(status))
        actual = "GPU-" + str(uuid.UUID(bytes=bytes(uuid_bytes)))
        result.update(cu_device_uuid=actual, assigned_uuid=actual,
                      status="verified", source="current_egl_device_to_cu_uuid",
                      egl_cuda_mapping_verified=True)
    except Exception as exc:
        result["mapping_error"] = str(exc)

    inventory_uuids = [row["uuid"] for row in inventory]
    known_single = expected if expected else (known[0] if len(known) == 1 else None)
    if (result["status"] == "unsupported" and requested == 0 and len(inventory) == 1
            and known_single and inventory_uuids[0] == known_single):
        result.update(status="single_visible_fallback", source="unique_inventory_matches_known_uuid",
                      assigned_uuid=known_single)
    actual = result["assigned_uuid"]
    if actual and ((expected and actual != expected) or (known and actual not in known)
                   or (inventory_uuids and actual not in inventory_uuids)):
        result["status"] = "mismatch"
    result["admissible"] = result["status"] in ("verified", "single_visible_fallback")
    return result


def validate_snapshot(snapshot, task_id, scene_contract):
    """Validate JSON state without importing simulator packages."""
    if (not isinstance(snapshot, dict) or snapshot.get("schema") != SNAPSHOT_SCHEMA
            or snapshot.get("scope") != SNAPSHOT_SCOPE
            or snapshot.get("scene_contract_sha256") != scene_contract
            or snapshot.get("task_id") != task_id):
        raise ValueError("SNAPSHOT_BINDING_MISMATCH")
    if type(snapshot.get("sequence")) is not int or snapshot["sequence"] < 0:
        raise ValueError("INVALID_SNAPSHOT_SEQUENCE")
    if type(snapshot.get("variant")) is not int or snapshot["variant"] not in range(4):
        raise ValueError("INVALID_SNAPSHOT_VARIANT")
    sensors = snapshot.get("sensor_states")
    if not isinstance(sensors, dict) or set(sensors) != {"rgb", "depth"}:
        raise ValueError("INCOMPLETE_SENSOR_STATES")
    for pose in [snapshot.get("pose"), *sensors.values()]:
        if not isinstance(pose, dict):
            raise ValueError("INVALID_POSE")
        for key, length in (("position", 3), ("rotation_xyzw", 4)):
            vector = pose.get(key)
            if (not isinstance(vector, list) or len(vector) != length
                    or any(type(v) not in (int, float) or not math.isfinite(v) for v in vector)):
                raise ValueError("INVALID_POSE_" + key)
        norm_squared = sum(v * v for v in pose["rotation_xyzw"])
        if abs(norm_squared - 1.0) > 1e-4:
            raise ValueError("NON_UNIT_POSE_ROTATION")
    if snapshot.get("state_sha256") != digest({k: v for k, v in snapshot.items() if k != "state_sha256"}):
        raise ValueError("SNAPSHOT_CHECKSUM_MISMATCH")


def run():
    import habitat_sim as hs
    import magnum as mn
    import numpy as np
    from PIL import Image
    from habitat_sim.utils.common import quat_from_coeffs

    config = json.loads(Path(sys.argv[1]).read_text())
    gpu = config.get("gpu_device_id", 0)
    if type(gpu) is not int or gpu < 0:
        raise ValueError("INVALID_GPU_DEVICE_ID")
    env = json.loads(Path(config["env_path"]).read_text())
    protocol = json.loads(Path(env["protocol_path"]).read_text())
    episode = json.loads(Path(env["unit_path"]).read_text())["episode"]
    scene_contract = digest({
        "env_sha256": hashlib.sha256(Path(config["env_path"]).read_bytes()).hexdigest(),
        "protocol_sha256": hashlib.sha256(Path(env["protocol_path"]).read_bytes()).hexdigest(),
        "unit_sha256": hashlib.sha256(Path(env["unit_path"]).read_bytes()).hexdigest(),
        "scope": SNAPSHOT_SCOPE,
    })
    sim_config = hs.SimulatorConfiguration()
    sim_config.scene_dataset_config_file = env["dataset_config_path"]
    sim_config.scene_id = env["scene_instance_path"]
    sim_config.enable_physics = False
    sim_config.gpu_device_id = gpu
    agent_config = hs.agent.AgentConfiguration()
    agent_config.height = protocol["agent"]["height_m"]
    agent_config.radius = protocol["agent"]["radius_m"]
    specs = []
    for name, sensor_type in (("rgb", hs.SensorType.COLOR), ("depth", hs.SensorType.DEPTH)):
        sensor = protocol["sensors"][name]
        spec = hs.CameraSensorSpec()
        spec.uuid, spec.sensor_type = name, sensor_type
        spec.resolution = mn.Vector2i(sensor["height"], sensor["width"])
        spec.position = mn.Vector3(*sensor["position_m"])
        spec.orientation = mn.Vector3(*sensor["orientation_radians"])
        spec.hfov = mn.Deg(sensor["hfov_degrees"])
        specs.append(spec)
    agent_config.sensor_specifications = specs
    turn_degrees = protocol["motion"]["turn_degrees"]
    if not math.isfinite(turn_degrees) or turn_degrees <= 0:
        raise ValueError("INVALID_TURN_DEGREES")
    agent_config.action_space = {
        action: hs.agent.ActionSpec(action.lower(), hs.agent.ActuationSpec(amount=turn_degrees))
        for action in ("TURN_LEFT", "TURN_RIGHT")
    }
    sim = None
    current = None
    try:
        construction = time.monotonic()
        sim = hs.Simulator(hs.Configuration(sim_config, [agent_config]))
        if not sim.pathfinder.load_nav_mesh(env["navmesh_path"]):
            raise RuntimeError("FIXTURE_NAVMESH_LOAD_FAILED")
        construction = time.monotonic() - construction
        identity = gpu_identity(config)
        if not identity["admissible"]:
            emit({"ready": False, "error": "GPU_MAPPING_UNVERIFIED", "gpu_identity": identity})
            return
        gl = ctypes.CDLL("libGL.so.1")
        gl.glFinish.argtypes, gl.glFinish.restype = [], None
        agent = sim.get_agent(0)

        def pose_json(pose):
            return {"position": [float(v) for v in pose.position],
                    "rotation_xyzw": [float(v) for v in pose.rotation.imag] + [float(pose.rotation.real)]}

        def capture(task_id, sequence, variant):
            state = agent.get_state()
            value = {"schema": SNAPSHOT_SCHEMA, "scope": dict(SNAPSHOT_SCOPE),
                     "scene_contract_sha256": scene_contract, "task_id": task_id,
                     "sequence": sequence, "variant": variant, "pose": pose_json(state),
                     "sensor_states": {name: pose_json(pose) for name, pose in sorted(state.sensor_states.items())}}
            value["state_sha256"] = digest(value)
            return value

        def restore(snapshot):
            state = copy.deepcopy(agent.get_state())
            state.position = np.asarray(snapshot["pose"]["position"], dtype=np.float64)
            state.rotation = quat_from_coeffs(np.asarray(snapshot["pose"]["rotation_xyzw"], dtype=np.float64))
            if set(state.sensor_states) != set(snapshot["sensor_states"]):
                raise ValueError("SENSOR_CONFIGURATION_MISMATCH")
            for name, values in snapshot["sensor_states"].items():
                state.sensor_states[name].position = np.asarray(values["position"], dtype=np.float64)
                state.sensor_states[name].rotation = quat_from_coeffs(np.asarray(values["rotation_xyzw"], dtype=np.float64))
            # Preserve every sensor extrinsic; do not infer it from the body.
            agent.set_state(state, reset_sensors=False, infer_sensor_states=False)

        emit({"ready": True, "pid": os.getpid(), "construct_s": construction,
              "habitat_version": hs.__version__, "gpu_identity": identity,
              "clock_policy": "step_driven", "snapshot_scope": SNAPSHOT_SCOPE,
              "scene_contract_sha256": scene_contract,
              "fixture": "static_context_transport_not_navigation_or_manipulation_score"})
        for line in sys.stdin:
            request = None
            try:
                request = json.loads(line)
                method = request["method"]
                if method == "close":
                    sim.close(destroy=True)
                    sim = None
                    emit({"released": True, "pid": os.getpid(), "gpu_identity": identity})
                    return
                task_id = request.get("task_id")
                if method == "snapshot":
                    if current is None or (task_id is not None and task_id != current["task_id"]):
                        raise ValueError("FIXTURE_IDENTITY_MISMATCH")
                    snapshot = capture(current["task_id"], current["sequence"], current["variant"])
                    emit({"task_id": snapshot["task_id"], "sequence": snapshot["sequence"], "snapshot": snapshot})
                    continue
                if not isinstance(task_id, str) or not task_id:
                    raise ValueError("TASK_ID_REQUIRED")
                if method == "begin":
                    variant = request.get("variant", 0)
                    if type(variant) is not int or variant not in range(4):
                        raise ValueError("VARIANT_MUST_BE_0_TO_3")
                    start = time.monotonic()
                    state = hs.AgentState()
                    state.position = np.asarray(episode["start_position"])
                    state.rotation = quat_from_coeffs(np.asarray(episode["start_rotation"]))
                    sim.initialize_agent(0, state)
                    variant_turns = variant * max(1, round(90 / turn_degrees))
                    for _ in range(variant_turns):
                        sim.step("TURN_LEFT")
                    gl.glFinish()
                    current = capture(task_id, 0, variant)
                    emit({"task_id": task_id, "sequence": 0, "variant": variant,
                          "variant_initial_turns": variant_turns,
                          "initialization_wall_s": time.monotonic() - start,
                          "snapshot": current, "pose": current["pose"],
                          "sensor_states": current["sensor_states"]})
                    continue
                if method not in ("transact", "step"):
                    raise ValueError("UNKNOWN_METHOD")
                action = request.get("action")
                if action not in ("TURN_LEFT", "TURN_RIGHT"):
                    raise ValueError("UNSUPPORTED_FIXTURE_ACTION")
                if type(request.get("image", True)) is not bool:
                    raise ValueError("IMAGE_MUST_BE_BOOLEAN")
                transaction_start = time.monotonic()
                restore_start = time.monotonic()
                if method == "transact":
                    snapshot = request["snapshot"]
                    validate_snapshot(snapshot, task_id, scene_contract)
                    restore(snapshot)
                    current = copy.deepcopy(snapshot)
                elif current is None or current["task_id"] != task_id:
                    raise ValueError("FIXTURE_IDENTITY_MISMATCH")
                restore_wall = time.monotonic() - restore_start
                start = time.monotonic()
                sim.step(action)
                raw = sim.get_sensor_observations()
                rgb = np.array(raw["rgb"][..., :3], copy=True)
                depth = np.array(raw["depth"], copy=True)
                gl.glFinish()
                stage_wall = time.monotonic() - start
                save_start = time.monotonic()
                current = capture(task_id, current["sequence"] + 1, current["variant"])
                save_wall = time.monotonic() - save_start
                row = {"task_id": task_id, "sequence": current["sequence"],
                       "variant": current["variant"], "action": action,
                       "snapshot": current, "pose": current["pose"], "sensor_states": current["sensor_states"],
                       "rgb_sha256": hashlib.sha256(rgb.tobytes()).hexdigest(),
                       "depth_sha256": hashlib.sha256(depth.tobytes()).hexdigest(),
                       "rgb_std": float(rgb.std()), "depth_finite": float(np.isfinite(depth).mean()),
                       "rgb_shape": list(rgb.shape), "depth_shape": list(depth.shape),
                       "step_readback_wall_s": stage_wall, "stage_finished_epoch": time.time(),
                       "pid": os.getpid(), "gpu_uuid": identity["assigned_uuid"]}
                encode_start = time.monotonic()
                if request.get("image", True):
                    encoded = io.BytesIO()
                    compression = request.get("png_compress_level", config.get("png_compress_level", 6))
                    if type(compression) is not int or compression not in range(10):
                        raise ValueError("INVALID_PNG_COMPRESSION")
                    Image.fromarray(rgb).save(encoded, format="PNG", compress_level=compression)
                    data = encoded.getvalue()
                    row["png_sha256"] = hashlib.sha256(data).hexdigest()
                    row["png_bytes"] = len(data)
                    row["png_compress_level"] = compression
                    row["image_base64"] = base64.b64encode(data).decode()
                row["timings"] = {"restore_wall_s": restore_wall, "step_readback_wall_s": stage_wall,
                                  "save_wall_s": save_wall, "encode_wall_s": time.monotonic() - encode_start,
                                  "transaction_wall_s": time.monotonic() - transaction_start}
                emit(row)
            except Exception as exc:
                emit({"error": type(exc).__name__, "message": str(exc),
                      "task_id": request.get("task_id") if isinstance(request, dict) else None})
    finally:
        if sim is not None:
            sim.close(destroy=True)


if __name__ == "__main__":
    run()
