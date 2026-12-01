"""Offline protocol fixtures; no IPC, policy, simulation, or robot is started."""
from dataclasses import replace
import json

import pytest

from vla_isaac.protocol import (ControlMessage, EpisodeAdmission, EpisodeIdentity, ManipulationGoal,
                                MeasuredObjectPose, PolicyProvenance, decode_control_message,
                                stable_manipulation_session_id)


def identity(**changes):
    return replace(EpisodeIdentity("g1-unit-01", "host-owner", "parent-hr-run",
                                  stable_manipulation_session_id("g1-unit-01"), "physical-episode", "core-call"),
                   **changes)


def policy(**changes):
    return replace(PolicyProvenance("offline-fixture", "synthetic-test-policy", "a" * 64,
                                   "test-controller", "test-43dof", "test"), **changes)


def admission(**changes):
    return replace(EpisodeAdmission(identity(), ManipulationGoal("test-pick-place", "box", "shelf", "bin"),
                                    policy(), "core-reservation"), **changes)


def test_control_round_trip_binds_all_host_identities():
    for command, reason in (("heartbeat", None), ("status", None), ("cancel", "User requested Stop")):
        message = ControlMessage(identity(), command, 1, reason)
        assert decode_control_message(json.dumps(message.to_wire()).encode(), expected_identity=identity()) == message


@pytest.mark.parametrize("field", ["owner_id", "run_id", "episode_id", "physical_invocation_id"])
def test_partial_identity_match_never_authorizes_control(field):
    wire = ControlMessage(identity(**{field: "foreign"}), "heartbeat", 1).to_wire()
    with pytest.raises(ValueError, match="foreign"):
        decode_control_message(json.dumps(wire).encode(), expected_identity=identity())


def test_source_session_must_be_native_manipulation_agent_session():
    with pytest.raises(ValueError, match="stable Manipulation"):
        identity(source_session_id="arbitrary-session")


@pytest.mark.parametrize("robot_id,expected", [
    ("g1-unit-01", "clawspine:5RyOUhvh37DozrRPO7g1AUoPxQ4qWHEKipb_lPFNj_8"),
    ("机器人-G1", "clawspine:ef4QwjO324OHcFds4zR5vNETRZ4VSA2SNBfzBBSCqwc"),
])
def test_stable_session_id_matches_native_node_utf8_algorithm(robot_id, expected):
    assert stable_manipulation_session_id(robot_id) == expected


def test_non_utf8_encoding_is_not_accepted_as_json_wire_protocol():
    wire = json.dumps(ControlMessage(identity(), "heartbeat", 1).to_wire()).encode("utf-16")
    with pytest.raises(ValueError, match="invalid control JSON"):
        decode_control_message(wire, expected_identity=identity())


@pytest.mark.parametrize("bad", [b"", b"{}", b"[]", b"null", b"\xff", b" " * 16385,
                                  b'{"x":1,"x":2}', b'{"x":NaN}', b'{"x":Infinity}',
                                  b"[" * 2000 + b"]" * 2000])
def test_malformed_oversized_duplicate_and_nonfinite_wire_data_is_rejected(bad):
    with pytest.raises(ValueError):
        decode_control_message(bad, expected_identity=identity())


@pytest.mark.parametrize("extra", ["actions", "policy", "reset", "witness", "resourcesReleased", "timestamp"])
def test_control_protocol_excludes_execution_and_receipt_forgery(extra):
    wire = ControlMessage(identity(), "heartbeat", 1).to_wire()
    wire[extra] = True
    with pytest.raises(ValueError, match="unknown fields"):
        decode_control_message(json.dumps(wire).encode(), expected_identity=identity())


@pytest.mark.parametrize("sequence", [0, -1, True, 1.5, 9007199254740992])
def test_sequence_is_a_positive_safe_integer(sequence):
    with pytest.raises(ValueError):
        ControlMessage(identity(), "heartbeat", sequence)


@pytest.mark.parametrize("command,reason", [("reset", None), ("heartbeat", "unexpected"), ("cancel", None),
                                            ("cancel", ""), ("cancel", "line\nbreak")])
def test_control_commands_and_cancel_reasons_are_strict(command, reason):
    with pytest.raises(ValueError):
        ControlMessage(identity(), command, 1, reason)


@pytest.mark.parametrize("changes", [{"max_duration_ms": 600001}, {"max_duration_ms": True},
                                      {"max_sim_steps": 0}, {"max_policy_queries": -1},
                                      {"core_reservation_id": ""}, {"policy": None}])
def test_admission_requires_host_reservation_and_bounded_limits(changes):
    with pytest.raises(ValueError):
        admission(**changes)


@pytest.mark.parametrize("changes", [{"checkpoint_sha256": "latest"}, {"checkpoint_sha256": "A" * 64},
                                      {"execution_mode": "unknown"}, {"model": ""}])
def test_exact_policy_identity_and_explicit_test_mode_are_required(changes):
    with pytest.raises(ValueError):
        policy(**changes)


@pytest.mark.parametrize("position,orientation", [((0, 0, float("nan")), (0, 0, 0, 1)),
                                                 ((0, 0, 0), (0, 0, 0, 0)),
                                                 ((True, 0, 0), (0, 0, 0, 1)),
                                                 ([0, 0, 0], (0, 0, 0, 1))])
def test_final_measured_pose_is_immutable_finite_and_normalized(position, orientation):
    with pytest.raises(ValueError):
        MeasuredObjectPose("world", position, orientation)
