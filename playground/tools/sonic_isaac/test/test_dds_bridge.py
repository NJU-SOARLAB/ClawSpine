"""Unit coverage for the Isaac ↔ SONIC Unitree DDS mapping."""

from __future__ import annotations

import numpy as np
import pytest

from sonic_isaac.dds_bridge import (
    DEFAULT_COMMAND_TIMEOUT_S,
    G1_DEFAULT_ANGLES,
    G1_MOTOR_ORDER,
    NUM_BODY_MOTORS,
    CommandGate,
    LowCommand,
    LowStateSample,
    SonicBridgeError,
    apply_low_state,
    build_motor_index_map,
    compute_pd_torques,
    decode_low_cmd,
    quaternion_wxyz_to_xyzw,
    quaternion_xyzw_to_wxyz,
)


class FakeMotorCmd:
    def __init__(self, q=0.0, dq=0.0, kp=0.0, kd=0.0, tau=0.0):
        self.q = q
        self.dq = dq
        self.kp = kp
        self.kd = kd
        self.tau = tau


class FakeMotorState:
    def __init__(self):
        self.q = 0.0
        self.dq = 0.0
        self.tau_est = 0.0


class FakeImu:
    def __init__(self):
        self.quaternion = [0.0] * 4
        self.gyroscope = [0.0] * 3
        self.accelerometer = [0.0] * 3


class FakeLowState:
    def __init__(self, motors=NUM_BODY_MOTORS):
        self.motor_state = [FakeMotorState() for _ in range(motors)]
        self.imu_state = FakeImu()


def command(**overrides) -> LowCommand:
    fields = {
        "q": np.zeros(NUM_BODY_MOTORS),
        "dq": np.zeros(NUM_BODY_MOTORS),
        "kp": np.zeros(NUM_BODY_MOTORS),
        "kd": np.zeros(NUM_BODY_MOTORS),
        "tau": np.zeros(NUM_BODY_MOTORS),
    }
    fields.update(overrides)
    return LowCommand(**fields)


def test_motor_order_matches_the_sonic_deployment_contract():
    assert NUM_BODY_MOTORS == 29
    assert len(G1_DEFAULT_ANGLES) == NUM_BODY_MOTORS
    # The first twelve motors are the two legs, in SONIC's documented order.
    assert G1_MOTOR_ORDER[:6] == (
        "left_hip_pitch_joint",
        "left_hip_roll_joint",
        "left_hip_yaw_joint",
        "left_knee_joint",
        "left_ankle_pitch_joint",
        "left_ankle_roll_joint",
    )
    assert G1_MOTOR_ORDER[12:15] == ("waist_yaw_joint", "waist_roll_joint", "waist_pitch_joint")
    assert G1_MOTOR_ORDER[-1] == "right_wrist_yaw_joint"


def test_index_map_reorders_a_shuffled_articulation():
    shuffled = list(reversed(G1_MOTOR_ORDER))
    mapping = build_motor_index_map(shuffled)

    assert mapping.tolist() == list(range(NUM_BODY_MOTORS - 1, -1, -1))
    assert [shuffled[index] for index in mapping] == list(G1_MOTOR_ORDER)


def test_index_map_tolerates_extra_joints_but_never_a_missing_motor():
    with_hands = list(G1_MOTOR_ORDER) + [f"left_hand_{index}_joint" for index in range(7)]
    mapping = build_motor_index_map(with_hands)
    assert mapping.tolist() == list(range(NUM_BODY_MOTORS))

    with pytest.raises(SonicBridgeError, match="missing 1 SONIC motors"):
        build_motor_index_map(list(G1_MOTOR_ORDER)[:-1])
    with pytest.raises(SonicBridgeError, match="duplicates"):
        build_motor_index_map(list(G1_MOTOR_ORDER) + ["left_knee_joint"])


def test_decode_low_cmd_reads_only_the_body_motors():
    motors = [FakeMotorCmd(q=float(index), kp=100.0, kd=2.0, tau=0.5) for index in range(45)]
    decoded = decode_low_cmd(motors)

    assert decoded.q.tolist() == [float(index) for index in range(NUM_BODY_MOTORS)]
    assert decoded.kp.tolist() == [100.0] * NUM_BODY_MOTORS
    with pytest.raises(SonicBridgeError, match="fewer than"):
        decode_low_cmd(motors[:10])


def test_low_command_rejects_non_finite_and_negative_gains():
    broken = np.zeros(NUM_BODY_MOTORS)
    broken[3] = np.nan
    with pytest.raises(SonicBridgeError, match="non-finite"):
        command(q=broken)
    negative = np.zeros(NUM_BODY_MOTORS)
    negative[0] = -1.0
    with pytest.raises(SonicBridgeError, match="must not be negative"):
        command(kp=negative)
    with pytest.raises(SonicBridgeError, match="29 entries"):
        LowCommand(
            q=np.zeros(3),
            dq=np.zeros(NUM_BODY_MOTORS),
            kp=np.zeros(NUM_BODY_MOTORS),
            kd=np.zeros(NUM_BODY_MOTORS),
            tau=np.zeros(NUM_BODY_MOTORS),
        )


def test_pd_law_matches_the_deployment_formula_and_clips_to_effort_limits():
    kp = np.full(NUM_BODY_MOTORS, 100.0)
    kd = np.full(NUM_BODY_MOTORS, 2.0)
    target = np.full(NUM_BODY_MOTORS, 0.5)
    q = np.zeros(NUM_BODY_MOTORS)
    dq = np.full(NUM_BODY_MOTORS, 0.1)
    tau_ff = np.full(NUM_BODY_MOTORS, 1.0)
    limits = np.full(NUM_BODY_MOTORS, 1_000.0)

    torque = compute_pd_torques(
        command(q=target, kp=kp, kd=kd, tau=tau_ff),
        q,
        dq,
        limits,
    )
    expected = 1.0 + 100.0 * 0.5 + 2.0 * (0.0 - 0.1)

    assert torque == pytest.approx(np.full(NUM_BODY_MOTORS, expected))

    clipped = compute_pd_torques(
        command(q=target, kp=kp, kd=kd, tau=tau_ff),
        q,
        dq,
        np.full(NUM_BODY_MOTORS, 5.0),
    )
    assert clipped.tolist() == [5.0] * NUM_BODY_MOTORS


def test_pd_law_refuses_a_non_finite_simulation_state():
    state = np.zeros(NUM_BODY_MOTORS)
    state[0] = np.inf
    with pytest.raises(SonicBridgeError, match="non-finite"):
        compute_pd_torques(
            command(),
            state,
            np.zeros(NUM_BODY_MOTORS),
            np.full(NUM_BODY_MOTORS, 10.0),
        )


def test_gate_yields_zero_torque_before_the_first_command():
    gate = CommandGate()

    assert gate.age_s(1.0) is None
    assert not gate.fresh(1.0)
    assert gate.torques(
        1.0,
        np.zeros(NUM_BODY_MOTORS),
        np.zeros(NUM_BODY_MOTORS),
        np.full(NUM_BODY_MOTORS, 100.0),
    ).tolist() == [0.0] * NUM_BODY_MOTORS


def test_gate_stops_driving_once_commands_go_stale():
    gate = CommandGate(timeout_s=DEFAULT_COMMAND_TIMEOUT_S)
    kp = np.full(NUM_BODY_MOTORS, 50.0)
    gate.accept(command(q=np.full(NUM_BODY_MOTORS, 0.2), kp=kp), now_s=10.0)
    limits = np.full(NUM_BODY_MOTORS, 200.0)
    zeros = np.zeros(NUM_BODY_MOTORS)

    driving = gate.torques(10.05, zeros, zeros, limits)
    stale = gate.torques(10.5, zeros, zeros, limits)

    assert gate.fresh(10.05)
    assert driving[0] == pytest.approx(50.0 * 0.2)
    assert not gate.fresh(10.5)
    # A dead controller must not keep the last torque applied to the robot.
    assert stale.tolist() == [0.0] * NUM_BODY_MOTORS
    assert gate.age_s(10.5) == pytest.approx(0.5)


def test_apply_low_state_writes_motor_and_imu_fields():
    low_state = FakeLowState()
    sample = LowStateSample(
        joint_positions=np.arange(NUM_BODY_MOTORS, dtype=np.float64),
        joint_velocities=np.full(NUM_BODY_MOTORS, 0.25),
        joint_torques=np.full(NUM_BODY_MOTORS, -1.5),
        base_quaternion_wxyz=np.array([1.0, 0.0, 0.0, 0.0]),
        base_angular_velocity=np.array([0.1, 0.2, 0.3]),
        base_linear_acceleration=np.array([0.0, 0.0, 9.81]),
    )

    apply_low_state(low_state, sample)

    assert low_state.motor_state[3].q == pytest.approx(3.0)
    assert low_state.motor_state[3].dq == pytest.approx(0.25)
    assert low_state.motor_state[3].tau_est == pytest.approx(-1.5)
    assert low_state.imu_state.quaternion == [1.0, 0.0, 0.0, 0.0]
    assert low_state.imu_state.accelerometer == [0.0, 0.0, 9.81]

    with pytest.raises(SonicBridgeError, match="fewer motors"):
        apply_low_state(FakeLowState(motors=12), sample)


def test_quaternion_conversion_round_trips_between_ros_and_unitree_order():
    xyzw = np.array([0.1, 0.2, 0.3, 0.927])
    wxyz = quaternion_xyzw_to_wxyz(xyzw)

    assert wxyz.tolist() == pytest.approx([0.927, 0.1, 0.2, 0.3])
    assert quaternion_wxyz_to_xyzw(wxyz).tolist() == pytest.approx(xyzw.tolist())
    with pytest.raises(SonicBridgeError):
        quaternion_xyzw_to_wxyz(np.zeros(3))
