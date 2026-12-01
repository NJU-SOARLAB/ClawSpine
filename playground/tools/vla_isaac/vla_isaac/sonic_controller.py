"""SONIC's released G1 encoder/decoder and velocity planner, without a simulator.

Tensor layout and motor parameters follow NVIDIA GR00T-WholeBodyControl's
gear_sonic_deploy policy_parameters.hpp, observation_config.yaml and
localmotion_kplanner.hpp. Checkpoints stay in an external directory. This
adapter consumes measured robot state and robot references only; it contains
no scene, object, VLA, inverse kinematics or benchmark logic.
"""
from collections import deque
import hashlib
import math
from pathlib import Path

import numpy as np


BODY_NAMES = tuple(
    [f"{side}_{part}_joint" for side in ("left", "right")
     for part in ("hip_pitch", "hip_roll", "hip_yaw", "knee", "ankle_pitch", "ankle_roll")]
    + [f"waist_{axis}_joint" for axis in ("yaw", "roll", "pitch")]
    + [f"{side}_{part}_joint" for side in ("left", "right")
       for part in ("shoulder_pitch", "shoulder_roll", "shoulder_yaw", "elbow", "wrist_roll", "wrist_pitch", "wrist_yaw")])
# Select from MuJoCo/URDF body order to produce SONIC's interleaved IsaacLab order.
ISAAC_FROM_BODY = np.array([0, 6, 12, 1, 7, 13, 2, 8, 14, 3, 9, 15, 22, 4, 10,
    16, 23, 5, 11, 17, 24, 18, 25, 19, 26, 20, 27, 21, 28])
BODY_FROM_ISAAC = np.argsort(ISAAC_FROM_BODY)
DEFAULT_BODY = np.array([-0.312, 0, 0, 0.669, -0.363, 0] * 2 + [0, 0, 0]
    + [0.2, 0.2, 0, 0.6, 0, 0, 0] + [0.2, -0.2, 0, 0.6, 0, 0, 0], dtype=np.float64)
MODEL_FILES = {"encoder": "policy/release/model_encoder.onnx",
    "decoder": "policy/release/model_decoder.onnx", "planner": "planner/target_vel/V2/planner_sonic.onnx"}
CONTROL_DT = 0.02


def motor_parameters():
    armature_by_motor = {"5020": 0.003609725, "7520_14": 0.010177520,
        "7520_22": 0.025101925, "4010": 0.00425}
    effort_by_motor = {"5020": 25., "7520_14": 88., "7520_22": 139., "4010": 5.}
    motors = (["7520_22", "7520_22", "7520_14", "7520_22", "5020", "5020"] * 2
        + ["7520_14", "5020", "5020"] + ["5020"] * 5 + ["4010"] * 2
        + ["5020"] * 5 + ["4010"] * 2)
    inertia = np.array([armature_by_motor[m] for m in motors])
    effort = np.array([effort_by_motor[m] for m in motors])
    kp, kd = inertia * (20 * math.pi) ** 2, 4 * inertia * (20 * math.pi)
    scale = 0.25 * effort / kp
    kp[[4, 5, 10, 11, 13, 14]] *= 2
    kd[[4, 5, 10, 11, 13, 14]] *= 2
    return scale, kp, kd, effort


ACTION_SCALE, KP, KD, EFFORT = motor_parameters()


def rotation(quaternion):
    q = np.asarray(quaternion, dtype=np.float64)
    if q.shape != (4,) or not np.isfinite(q).all() or np.linalg.norm(q) < 1e-8:
        raise ValueError("SONIC requires a finite nonzero WXYZ quaternion")
    w, x, y, z = q / np.linalg.norm(q)
    return np.array([[1-2*(y*y+z*z), 2*(x*y-z*w), 2*(x*z+y*w)],
        [2*(x*y+z*w), 1-2*(x*x+z*z), 2*(y*z-x*w)],
        [2*(x*z-y*w), 2*(y*z+x*w), 1-2*(x*x+y*y)]])


def rpy_rotation(roll, pitch, yaw):
    cr, sr, cp, sp, cy, sy = math.cos(roll), math.sin(roll), math.cos(pitch), math.sin(pitch), math.cos(yaw), math.sin(yaw)
    return np.array([[cy*cp, cy*sp*sr-sy*cr, cy*sp*cr+sy*sr],
        [sy*cp, sy*sp*sr+cy*cr, sy*sp*cr-cy*sr], [-sp, cp*sr, cp*cr]])


def sample_motion(qpos, indices):
    """Interpolate a 30/50 Hz motion; quaternion shortest-path SLERP."""
    indices = np.clip(np.asarray(indices), 0, len(qpos)-1)
    low = np.floor(indices).astype(int)
    high = np.minimum(low + 1, len(qpos)-1)
    fraction = (indices-low)[:, None]
    values = qpos[low]*(1-fraction) + qpos[high]*fraction
    q0, q1 = qpos[low, 3:7].copy(), qpos[high, 3:7].copy()
    q0 /= np.linalg.norm(q0, axis=1, keepdims=True)
    q1 /= np.linalg.norm(q1, axis=1, keepdims=True)
    dots = np.sum(q0*q1, axis=1, keepdims=True)
    q1 = np.where(dots < 0, -q1, q1)
    theta = np.arccos(np.clip(abs(dots), 0, 1))
    sine = np.sin(theta)
    safe_sine = np.maximum(sine, 1e-8)
    spherical = np.sin((1-fraction)*theta)/safe_sine*q0 + np.sin(fraction*theta)/safe_sine*q1
    linear = (1-fraction)*q0 + fraction*q1
    q = np.where(sine < 1e-6, linear, spherical)
    values[:, 3:7] = q/np.linalg.norm(q, axis=1, keepdims=True)
    return values


def encoder_observation(joint_reference, velocity_reference, relative_rotations):
    """G1 mode 0: only observation items 0, 1, 2 and 6 are enabled."""
    result = np.zeros((1, 1762), dtype=np.float32)
    result[0, 4:294] = np.asarray(joint_reference).reshape(290)
    result[0, 294:584] = np.asarray(velocity_reference).reshape(290)
    result[0, 601:661] = np.asarray(relative_rotations)[:, :, :2].reshape(60)
    if not np.isfinite(result).all():
        raise ValueError("SONIC encoder observation is nonfinite")
    return result


class SonicController:
    """One G1, 50 Hz decoder, periodically replanned native velocity reference.

    The released planner supplies body motion; requested arms/waist replace
    their reference channels before G1-mode encoding. Decoder outputs remain
    the actual 29-body actuator targets. Fingers are outside this policy.
    """
    def __init__(self, model_dir, joint_names, *, seed=1234, session_factory=None):
        names = list(joint_names)
        if len(names) != 43 or len(set(names)) != 43 or not set(BODY_NAMES).issubset(names):
            raise ValueError("SONIC adapter requires the existing 43-joint G1 with its 29 named body joints")
        self.body_indices = [names.index(name) for name in BODY_NAMES]
        self.finger_names = [name for name in names if name not in BODY_NAMES]
        if len(self.finger_names) != 14 or any("_hand_" not in name for name in self.finger_names):
            raise ValueError("SONIC adapter requires 14 actual G1 hand joints")
        self.upper_names = list(BODY_NAMES[12:]) + self.finger_names
        self.seed = int(seed)
        self.models = {}
        if session_factory is None:
            import onnxruntime as ort
            options = ort.SessionOptions()
            options.intra_op_num_threads, options.inter_op_num_threads = 2, 1
            session_factory = lambda path: ort.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])
        checksums = {}
        for name, relative in MODEL_FILES.items():
            path = Path(model_dir) / relative
            digest = hashlib.sha256()
            with path.open("rb") as stream:
                for block in iter(lambda: stream.read(1024*1024), b""):
                    digest.update(block)
            checksums[name] = {"file": relative, "sha256": digest.hexdigest()}
            self.models[name] = session_factory(path)
        self.provenance = {"controller": "sonic", "provider": "nvidia", "model": "GEAR-SONIC-release",
            "checkpoints": checksums, "executionProvider": "CPUExecutionProvider", "controlHz": 50,
            "plannerHz": "up to 2.5 at constant command; replans on velocity/posture change",
            "bodyPolicyJoints": list(BODY_NAMES), "directFingerJoints": self.finger_names,
            "upperBodySemantics": "reference motion encoded by SONIC, not direct arm setpoints",
            "physicalValidation": "requires measured standing and execution in the unchanged 43DoF G1 scene"}
        self.reset()

    def reset(self):
        self.history = [deque(maxlen=10) for _ in range(5)]
        self.last_action = np.zeros(29)
        self.motion = None
        self.frame = 0
        self.heading = None
        self.last_command = None
        self.inference_counts = {"planner": 0, "encoder": 0, "decoder": 0}

    def _plan(self, q, root_quat, command):
        vx, vy, wz, height, roll, pitch, torso_yaw = command
        speed = math.hypot(vx, vy)
        root_rot = rotation(root_quat)
        yaw = math.atan2(root_rot[1, 0], root_rot[0, 0])
        if self.heading is None:
            self.heading = yaw
        relative_yaw = yaw - self.heading
        if self.motion is None:
            context = np.tile(np.r_[0, 0, height, 1, 0, 0, 0, q], (4, 1))
        else:
            context = sample_motion(self.motion, self.frame + np.arange(4)*50/30)
        # All planner inputs use its initial heading frame, as upstream deploy.
        movement = np.array([math.cos(relative_yaw)*vx-math.sin(relative_yaw)*vy,
            math.sin(relative_yaw)*vx+math.cos(relative_yaw)*vy, 0])
        if speed > 1e-8:
            movement /= speed
        facing_yaw = relative_yaw + wz * 0.4
        values = {"context_mujoco_qpos": context[None].astype(np.float32),
            "target_vel": np.array([speed], np.float32), "mode": np.array([1 if speed > 0.01 or abs(wz) > 0.01 else 0], np.int64),
            "movement_direction": movement[None].astype(np.float32),
            "facing_direction": np.array([[math.cos(facing_yaw), math.sin(facing_yaw), 0]], np.float32),
            "random_seed": np.array([self.seed], np.int64), "height": np.array([height], np.float32),
            "has_specific_target": np.zeros((1, 1), np.int64), "specific_target_positions": np.zeros((1, 4, 3), np.float32),
            "specific_target_headings": np.zeros((1, 4), np.float32),
            "allowed_pred_num_tokens": np.array([[1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0]], np.int64)}
        output, count = self.models["planner"].run(["mujoco_qpos", "num_pred_frames"], values)
        count = int(np.asarray(count).item())
        if output.shape != (1, 64, 36) or not 2 <= count <= 64 or not np.isfinite(output[0, :count]).all():
            raise RuntimeError("invalid SONIC planner result")
        self.motion = sample_motion(output[0, :count].astype(np.float64), np.arange(math.floor(count*50/30))*30/50)
        self.frame = 0
        self.last_command = np.asarray(command).copy()
        self.inference_counts["planner"] += 1

    def step(self, joint_positions, joint_velocities, root_quat, angular_velocity_body, action):
        q43, dq43, action = [np.asarray(x, dtype=np.float64) for x in (joint_positions, joint_velocities, action)]
        omega = np.asarray(angular_velocity_body, dtype=np.float64)
        if q43.shape != (43,) or dq43.shape != (43,) or action.shape != (50,) or omega.shape != (3,):
            raise ValueError("invalid SONIC measured state or 50D command shape")
        if not all(np.isfinite(x).all() for x in (q43, dq43, action, omega)):
            raise ValueError("nonfinite SONIC state or command")
        q, dq = q43[self.body_indices], dq43[self.body_indices]
        command = action[43:50]
        if self.motion is None or self.frame >= min(20, len(self.motion)-2) or np.max(abs(command-self.last_command)) > 0.02:
            self._plan(q, root_quat, command)
        indices = np.minimum(self.frame + np.arange(10)*5, len(self.motion)-1)
        reference = self.motion[indices, 7:].copy()
        next_indices = np.minimum(indices+1, len(self.motion)-1)
        velocity = (self.motion[next_indices, 7:]-reference)/CONTROL_DT
        # Public upper-body references have absolute angles in this same G1.
        reference[:, 12:] = action[self.body_indices][12:]
        velocity[:, 12:] = 0
        heading_rot = rpy_rotation(0, 0, self.heading)
        posture_rot = rpy_rotation(*command[4:])
        root_inv = rotation(root_quat).T
        relative = np.array([root_inv @ heading_rot @ rotation(self.motion[index, 3:7]) @ posture_rot for index in indices])
        encoded = encoder_observation(reference[:, ISAAC_FROM_BODY], velocity[:, ISAAC_FROM_BODY], relative)
        token = self.models["encoder"].run(["encoded_tokens"], {"obs_dict": encoded})[0]
        self.inference_counts["encoder"] += 1
        parts = [omega, (q-DEFAULT_BODY)[ISAAC_FROM_BODY], dq[ISAAC_FROM_BODY], self.last_action,
            root_inv @ np.array([0., 0., -1.])]
        for history, value in zip(self.history, parts):
            if not history:
                history.extend([value.copy() for _ in range(9)])
            history.append(value.copy())
        observation = np.concatenate([np.asarray(token).reshape(64)]
            + [np.asarray(history).reshape(-1) for history in self.history]).astype(np.float32)[None]
        result = self.models["decoder"].run(["action"], {"obs_dict": observation})[0]
        self.inference_counts["decoder"] += 1
        if result.shape != (1, 29) or not np.isfinite(result).all():
            raise RuntimeError("invalid SONIC decoder action")
        self.last_action = result[0].copy()
        targets = action[:43].copy()
        targets[self.body_indices] = DEFAULT_BODY + result[0, BODY_FROM_ISAAC]*ACTION_SCALE
        self.frame += 1
        return targets
