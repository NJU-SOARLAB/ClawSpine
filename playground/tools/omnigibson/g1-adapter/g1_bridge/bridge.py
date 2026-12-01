"""Scene-independent exact native G1 50D/Homie bridge for measured OG state.

No environment writes, pose resets, attachments, policies for a particular room,
goal judges or simulation imports. Numerical Homie methods are vendored from the
pinned Arena source with original Apache-2.0 headers. This is development code;
CPU equivalence does not establish an OmniGibson/G1 physics benchmark result.
"""
from pathlib import Path
import numpy as np
import torch
import onnxruntime as ort
from .assets import EXPECTED_SHA256, retrieve_file_path
from .model import IndexRobotModel, NATIVE_JOINT_NAMES, SPEC, WBC_JOINT_NAMES
from .vendor.homie.policy.g1_homie_policy import G1HomiePolicyV2
from .vendor.homie.policy.g1_decoupled_whole_body_policy import G1DecoupledWholeBodyPolicy
from .vendor.homie.policy.identity_policy import IdentityPolicy
from .native_math import quat_apply_inverse

def checked_names(names):
    names = tuple(names)
    if len(names) != 43 or len(set(names)) != 43 or set(names) != set(WBC_JOINT_NAMES):
        raise ValueError("Expected actual 43 unique G1 joint names; no 29-DoF projection or guessed order")
    return names

def vector(values, size, name, dtype=np.float32):
    values = np.asarray(values, dtype=dtype)
    if values.shape != (size,) or not np.isfinite(values).all():
        raise ValueError(name + " must be a finite vector of length " + str(size))
    return values.copy()

def xyzw_to_wxyz(value):
    q = vector(value, 4, "quaternion", np.float64)
    if abs(np.linalg.norm(q) - 1.0) > 0.001:
        raise ValueError("Measured quaternion must be unit length; do not invent a repair")
    return q[[3, 0, 1, 2]].astype(np.float32)

def inverse_rotate_xyzw(quaternion, world_vector):
    q = xyzw_to_wxyz(quaternion)
    v = vector(world_vector, 3, "world vector", np.float32)
    # Exact original Torch/JIT operation path; even algebraically equivalent
    # NumPy float32 cross products can perturb recurrent ONNX observations.
    return quat_apply_inverse(torch.from_numpy(q)[None], torch.from_numpy(v)[None]).numpy()[0].copy()

class CpuHomiePolicy(G1HomiePolicyV2):
    """Same observation/history/actions as upstream; explicit CPU/thread budget only."""
    def load_onnx_policy(self, model_path):
        path = retrieve_file_path(model_path)
        options = ort.SessionOptions()
        options.intra_op_num_threads = 1
        options.inter_op_num_threads = 1
        session = ort.InferenceSession(path, sess_options=options, providers=["CPUExecutionProvider"])
        if session.get_providers() != ["CPUExecutionProvider"]:
            raise RuntimeError("WBC CPU provider not established")
        def infer(value):
            result = session.run(None, {session.get_inputs()[0].name: value.detach().cpu().numpy()})[0]
            return torch.tensor(result, device="cpu")
        return infer

class NativeG1Bridge:
    control_dt_s = 0.02
    physics_dt_s = 0.005

    def __init__(self, actual_joint_names, assets_dir, native_joint_names=NATIVE_JOINT_NAMES):
        self.actual_names = checked_names(actual_joint_names)
        self.native_names = checked_names(native_joint_names)
        self.model = IndexRobotModel()
        self.to_wbc_actual = [self.actual_names.index(name) for name in WBC_JOINT_NAMES]
        self.to_wbc_native = [self.native_names.index(name) for name in WBC_JOINT_NAMES]
        self.to_actual_wbc = [WBC_JOINT_NAMES.index(name) for name in self.actual_names]
        self.to_native_actual = [self.actual_names.index(name) for name in self.native_names]
        self.assets_dir = Path(assets_dir).resolve()
        self.asset_hashes = {name: EXPECTED_SHA256[name] for name in ["stand.onnx", "walk.onnx"]}
        for name in self.asset_hashes:
            retrieve_file_path(self.assets_dir / name)
        self.lower = CpuHomiePolicy(self.model, "config/g1_homie_v2.yaml",
            str(self.assets_dir / "stand.onnx") + "," + str(self.assets_dir / "walk.onnx"), num_envs=1)
        self.policy = G1DecoupledWholeBodyPolicy(self.model, self.lower, IdentityPolicy(), num_envs=1)
        self.steps = 0

    def observation(self, state):
        names = checked_names(state["joint_names"])
        if names != self.actual_names:
            raise ValueError("Actual OG joint order changed after bridge initialization")
        q = vector(state["joint_positions"], 43, "joint positions")
        dq = vector(state["joint_velocities"], 43, "joint velocities")
        root_q = state["root_orientation_xyzw"]
        torso_q = state["torso_orientation_xyzw"]
        pose = np.concatenate((vector(state["root_position_world"], 3, "root position"), xyzw_to_wxyz(root_q))).reshape(1, 7)
        velocity = np.concatenate((inverse_rotate_xyzw(root_q, state["root_linear_velocity_world"]),
            inverse_rotate_xyzw(root_q, state["root_angular_velocity_world"]))).reshape(1, 6)
        return {"q": q[self.to_wbc_actual].reshape(1, 43).astype(np.float64),
            "dq": dq[self.to_wbc_actual].reshape(1, 43).astype(np.float64),
            "ddq": np.zeros((1, 43)), "tau_est": np.zeros((1, 43)),
            "floating_base_pose": pose, "floating_base_vel": velocity, "floating_base_acc": np.zeros((1, 6)),
            "torso_quat": xyzw_to_wxyz(torso_q).reshape(1, 4),
            "torso_ang_vel": inverse_rotate_xyzw(torso_q, state["torso_angular_velocity_world"]).reshape(1, 3)}

    def policy_joint_observation(self, state):
        """Actual measured q in the SAME native Arena SIM order expected by GR00T."""
        if checked_names(state["joint_names"]) != self.actual_names:
            raise ValueError("Actual joint order changed")
        return vector(state["joint_positions"], 43, "joint positions")[self.to_native_actual].reshape(1, 43)

    def targets(self, native_action50, state):
        action = vector(native_action50, 50, "native action")
        observations = self.observation(state)
        goal = {"navigate_cmd": action[43:46].reshape(1, 3), "base_height_command": action[46:47].reshape(1, 1),
            "torso_orientation_rpy_cmd": action[47:50].reshape(1, 3)}
        upper = action[:43][self.to_wbc_native][self.model.get_joint_group_indices("upper_body")].reshape(1, 28).astype(np.float64)
        with torch.inference_mode():
            self.policy.set_goal(goal)
            self.policy.set_observation(observations)
            target_wbc = self.policy.get_action(upper)["q"]
        self.steps += 1
        result = target_wbc[0, self.to_actual_wbc].astype(np.float32)
        if result.shape != (43,) or not np.isfinite(result).all():
            raise RuntimeError("Native Homie returned invalid robot targets")
        return result

    def reset_controller_history(self):
        """Development/new-world reset only. Do NOT call between skill episodes within a trial."""
        self.lower.reset(torch.tensor([0], dtype=torch.int64))
        self.steps = 0

def actuator_parameters(actual_joint_names):
    return {name: dict(SPEC["perJoint"][name]) for name in checked_names(actual_joint_names)}

def initial_joint_positions(actual_joint_names):
    """Authoring initialization only, never an execution tool or teleport fallback."""
    return np.asarray([SPEC["initialJointPositions"][name] for name in checked_names(actual_joint_names)], dtype=np.float32)

def ideal_pd_efforts(actual_joint_names, targets, q, dq):
    """Native IdealPD effort law at EACH .005s physics step, target refresh at .02s.
    Desired velocity/feedforward are zero, matching native joint-position actions.
    This function is a robot controller, not a semantic safety/kernel substitute.
    """
    names = checked_names(actual_joint_names)
    target = vector(targets, 43, "joint targets")
    position = vector(q, 43, "joint positions")
    velocity = vector(dq, 43, "joint velocities")
    stiffness = np.asarray([SPEC["perJoint"][name]["stiffness"] for name in names], dtype=np.float32)
    damping = np.asarray([SPEC["perJoint"][name]["damping"] for name in names], dtype=np.float32)
    limits = np.asarray([SPEC["perJoint"][name]["effort_limit"] for name in names], dtype=np.float32)
    computed = stiffness * (target - position) + damping * (-velocity)
    return np.clip(computed, -limits, limits).astype(np.float32)
