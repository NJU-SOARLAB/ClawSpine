"""Pure Isaac Sim ↔ Unitree DDS mapping for the NVIDIA GEAR SONIC controller.

SONIC's shipped C++ deployment speaks the Unitree ``unitree_hg`` low-level DDS
contract (``rt/lowcmd`` in, ``rt/lowstate`` out) whether it drives MuJoCo or the
real G1.  Putting Isaac Sim behind that same contract lets the *unmodified*
SONIC policy, kinematic planner and PD loop control the Isaac robot, which is
the only way a sim2sim result transfers to hardware.

Everything in this module is deliberately free of Isaac, ROS and DDS imports so
the index mapping, PD arithmetic and staleness fail-safe are unit-testable.  The
runner module owns all I/O.

Joint order is the Unitree G1 29-DoF motor order, which is also the order
``policy_parameters.hpp`` documents and the order ClawSpine's
``G1_JOINT_NAMES`` uses.  A mismatch here would drive the wrong actuator with a
plausible-looking value, so the mapping fails closed instead of defaulting.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Sequence

import numpy as np

#: Unitree ``unitree_hg`` G1 motor index order, 29 body DoF.
G1_MOTOR_ORDER: tuple[str, ...] = (
    "left_hip_pitch_joint",
    "left_hip_roll_joint",
    "left_hip_yaw_joint",
    "left_knee_joint",
    "left_ankle_pitch_joint",
    "left_ankle_roll_joint",
    "right_hip_pitch_joint",
    "right_hip_roll_joint",
    "right_hip_yaw_joint",
    "right_knee_joint",
    "right_ankle_pitch_joint",
    "right_ankle_roll_joint",
    "waist_yaw_joint",
    "waist_roll_joint",
    "waist_pitch_joint",
    "left_shoulder_pitch_joint",
    "left_shoulder_roll_joint",
    "left_shoulder_yaw_joint",
    "left_elbow_joint",
    "left_wrist_roll_joint",
    "left_wrist_pitch_joint",
    "left_wrist_yaw_joint",
    "right_shoulder_pitch_joint",
    "right_shoulder_roll_joint",
    "right_shoulder_yaw_joint",
    "right_elbow_joint",
    "right_wrist_roll_joint",
    "right_wrist_pitch_joint",
    "right_wrist_yaw_joint",
)

NUM_BODY_MOTORS = len(G1_MOTOR_ORDER)

#: SONIC standing reference, ``policy_parameters.hpp`` ``default_angles``.
G1_DEFAULT_ANGLES: tuple[float, ...] = (
    -0.312, 0.0, 0.0, 0.669, -0.363, 0.0,
    -0.312, 0.0, 0.0, 0.669, -0.363, 0.0,
    0.0, 0.0, 0.0,
    0.2, 0.2, 0.0, 0.6, 0.0, 0.0, 0.0,
    0.2, -0.2, 0.0, 0.6, 0.0, 0.0, 0.0,
)

#: A low command older than this is treated as absent.  SONIC runs at 50 Hz, so
#: 100 ms is five missed control periods — long enough to ride out scheduling
#: jitter, short enough that a dead controller cannot keep the last torque.
DEFAULT_COMMAND_TIMEOUT_S = 0.1


class SonicBridgeError(RuntimeError):
    """Raised when the sim and the SONIC motor contract cannot be reconciled."""


def build_motor_index_map(simulation_joint_names: Sequence[str]) -> np.ndarray:
    """Map SONIC motor index → simulation joint index.

    Raises rather than substituting an index, because a silently dropped or
    misplaced joint would send a leg torque to an arm.
    """
    lookup = {name: index for index, name in enumerate(simulation_joint_names)}
    if len(lookup) != len(simulation_joint_names):
        raise SonicBridgeError("simulation joint names contain duplicates")
    missing = [name for name in G1_MOTOR_ORDER if name not in lookup]
    if missing:
        raise SonicBridgeError(
            f"simulation articulation is missing {len(missing)} SONIC motors: {', '.join(missing)}"
        )
    return np.array([lookup[name] for name in G1_MOTOR_ORDER], dtype=np.int64)


@dataclass(frozen=True)
class LowCommand:
    """One decoded ``unitree_hg/LowCmd`` in SONIC motor order."""

    q: np.ndarray
    dq: np.ndarray
    kp: np.ndarray
    kd: np.ndarray
    tau: np.ndarray

    def __post_init__(self) -> None:
        for name in ("q", "dq", "kp", "kd", "tau"):
            value = getattr(self, name)
            if value.shape != (NUM_BODY_MOTORS,):
                raise SonicBridgeError(
                    f"LowCmd.{name} must have {NUM_BODY_MOTORS} entries, got {value.shape}"
                )
            if not np.all(np.isfinite(value)):
                raise SonicBridgeError(f"LowCmd.{name} contains a non-finite value")
        if np.any(self.kp < 0) or np.any(self.kd < 0):
            raise SonicBridgeError("LowCmd gains must not be negative")


def decode_low_cmd(motor_cmd: Sequence[object]) -> LowCommand:
    """Decode the first 29 ``motor_cmd`` entries of a ``unitree_hg/LowCmd``."""
    if len(motor_cmd) < NUM_BODY_MOTORS:
        raise SonicBridgeError(
            f"LowCmd carries {len(motor_cmd)} motors, fewer than the {NUM_BODY_MOTORS} body motors"
        )
    fields = {name: np.zeros(NUM_BODY_MOTORS, dtype=np.float64) for name in ("q", "dq", "kp", "kd", "tau")}
    for index in range(NUM_BODY_MOTORS):
        entry = motor_cmd[index]
        for name in fields:
            fields[name][index] = float(getattr(entry, name))
    return LowCommand(**fields)


def compute_pd_torques(
    command: LowCommand,
    joint_positions: np.ndarray,
    joint_velocities: np.ndarray,
    effort_limits: np.ndarray,
) -> np.ndarray:
    """SONIC's deployment PD law, evaluated in SONIC motor order.

    ``tau = tau_ff + kp * (q_des - q) + kd * (dq_des - dq)``, clipped to the
    articulation's effort limits.  This must be recomputed every physics step,
    not once per control period, or the integration goes unstable — the same
    finding recorded in the SONIC sim2sim notes.
    """
    for name, value in (("joint_positions", joint_positions), ("joint_velocities", joint_velocities)):
        if value.shape != (NUM_BODY_MOTORS,):
            raise SonicBridgeError(f"{name} must have {NUM_BODY_MOTORS} entries, got {value.shape}")
    if effort_limits.shape != (NUM_BODY_MOTORS,):
        raise SonicBridgeError("effort_limits must have one entry per body motor")
    if not np.all(np.isfinite(joint_positions)) or not np.all(np.isfinite(joint_velocities)):
        raise SonicBridgeError("simulation joint state contains a non-finite value")
    torque = (
        command.tau
        + command.kp * (command.q - joint_positions)
        + command.kd * (command.dq - joint_velocities)
    )
    return np.clip(torque, -np.abs(effort_limits), np.abs(effort_limits))


@dataclass
class CommandGate:
    """Fail-safe gate around the latest low command.

    Until SONIC has sent a command, and again once its commands go stale, the
    gate yields zero torque.  Holding the last torque would let a dead
    controller keep driving a 29-DoF humanoid.
    """

    timeout_s: float = DEFAULT_COMMAND_TIMEOUT_S
    _command: LowCommand | None = None
    _received_at_s: float | None = None

    def accept(self, command: LowCommand, now_s: float) -> None:
        self._command = command
        self._received_at_s = now_s

    def age_s(self, now_s: float) -> float | None:
        if self._received_at_s is None:
            return None
        return max(0.0, now_s - self._received_at_s)

    def fresh(self, now_s: float) -> bool:
        age = self.age_s(now_s)
        return age is not None and age <= self.timeout_s

    def torques(
        self,
        now_s: float,
        joint_positions: np.ndarray,
        joint_velocities: np.ndarray,
        effort_limits: np.ndarray,
    ) -> np.ndarray:
        command = self._command
        if command is None or not self.fresh(now_s):
            return np.zeros(NUM_BODY_MOTORS, dtype=np.float64)
        return compute_pd_torques(command, joint_positions, joint_velocities, effort_limits)


@dataclass(frozen=True)
class LowStateSample:
    """Everything ``rt/lowstate`` needs from one simulation step."""

    joint_positions: np.ndarray
    joint_velocities: np.ndarray
    joint_torques: np.ndarray
    #: Base orientation as ``(w, x, y, z)``, matching the Unitree IMU field.
    base_quaternion_wxyz: np.ndarray
    base_angular_velocity: np.ndarray
    base_linear_acceleration: np.ndarray

    def __post_init__(self) -> None:
        for name in ("joint_positions", "joint_velocities", "joint_torques"):
            value = getattr(self, name)
            if value.shape != (NUM_BODY_MOTORS,):
                raise SonicBridgeError(f"{name} must have {NUM_BODY_MOTORS} entries")
        if self.base_quaternion_wxyz.shape != (4,):
            raise SonicBridgeError("base_quaternion_wxyz must have four entries")
        for name in ("base_angular_velocity", "base_linear_acceleration"):
            if getattr(self, name).shape != (3,):
                raise SonicBridgeError(f"{name} must have three entries")


def apply_low_state(low_state: object, sample: LowStateSample) -> None:
    """Write one sample into a ``unitree_hg/LowState`` in place."""
    motor_state = getattr(low_state, "motor_state")
    if len(motor_state) < NUM_BODY_MOTORS:
        raise SonicBridgeError("LowState carries fewer motors than the G1 body DoF")
    for index in range(NUM_BODY_MOTORS):
        motor_state[index].q = float(sample.joint_positions[index])
        motor_state[index].dq = float(sample.joint_velocities[index])
        motor_state[index].tau_est = float(sample.joint_torques[index])
    imu = getattr(low_state, "imu_state")
    imu.quaternion[:] = [float(value) for value in sample.base_quaternion_wxyz]
    imu.gyroscope[:] = [float(value) for value in sample.base_angular_velocity]
    imu.accelerometer[:] = [float(value) for value in sample.base_linear_acceleration]


def quaternion_xyzw_to_wxyz(quaternion: np.ndarray) -> np.ndarray:
    """Isaac and ROS use ``(x, y, z, w)``; the Unitree IMU field uses ``(w, x, y, z)``."""
    if quaternion.shape != (4,):
        raise SonicBridgeError("quaternion must have four entries")
    return np.array(
        [quaternion[3], quaternion[0], quaternion[1], quaternion[2]],
        dtype=np.float64,
    )


def quaternion_wxyz_to_xyzw(quaternion: np.ndarray) -> np.ndarray:
    """Inverse of :func:`quaternion_xyzw_to_wxyz`."""
    if quaternion.shape != (4,):
        raise SonicBridgeError("quaternion must have four entries")
    return np.array(
        [quaternion[1], quaternion[2], quaternion[3], quaternion[0]],
        dtype=np.float64,
    )
