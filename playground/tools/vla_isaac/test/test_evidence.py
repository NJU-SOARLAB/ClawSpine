from dataclasses import replace

import pytest

from vla_isaac.evidence import ManipulationWitness, Sample


def sample(t, **changes):
    return replace(Sample(t, (0, 0, 0.75), (0.6, 0, 1.0), 0, 0, 0, 0, 0, 0, 0,
                          False, True, True, False, 0), **changes)


def completed_witness(release_changes=None):
    witness = ManipulationWitness(episode_id="physical-episode")
    witness.add(sample(0))
    for step in range(1, 5):
        witness.add(sample(step * 0.1, object_position=(0.6, 0, 1.1),
                           left_grasp_contact_n=2, right_grasp_contact_n=2, policy_query_count=1))
    for step in range(5, 12):
        moved = (step - 4) * 0.1
        witness.add(sample(step * 0.1, robot_position=(moved, 0, 0.75), object_position=(0.6 + moved, 0, 1.1),
                           left_grasp_contact_n=2, right_grasp_contact_n=2, policy_query_count=2))
    for step in range(12, 19):
        witness.add(sample(step * 0.1, robot_position=(0.7, 0, 0.75), object_position=(1.3, 0, 0.9),
                           object_contained=True, destination_contact_n=3, policy_query_count=2,
                           **(release_changes or {})))
    return witness


def test_real_contact_lift_transport_release_sequence():
    witness = completed_witness()
    result = witness.result()
    assert result["ok"]
    assert result["graspVerified"] and result["transportVerified"] and result["releaseVerified"]
    assert not result["resourcesReleased"]


@pytest.mark.parametrize("speed", ["robot_linear_speed_mps", "robot_angular_speed_rps", "upper_body_max_joint_speed_rps"])
def test_moving_base_or_arms_cannot_be_reported_stopped(speed):
    witness = completed_witness({speed: 0.5})
    assert witness.result()["graspVerified"]
    assert witness.result()["transportVerified"]
    assert not witness.result()["stopped"]
    assert not witness.result()["ok"]


def test_only_reaching_destination_is_not_grasp_or_transport():
    witness = ManipulationWitness(episode_id="physical-episode")
    for step in range(10):
        witness.add(sample(step * 0.1, object_contained=True, destination_contact_n=3, policy_query_count=1))
    assert not witness.result()["ok"]
    assert not witness.result()["graspVerified"]


@pytest.mark.parametrize("bad", [
    {"attachment_present": True}, {"object_dynamic": False}, {"gravity_enabled": False},
    {"object_speed_mps": float("nan")}, {"policy_query_count": True}, {"object_contained": "yes"},
])
def test_fake_or_missing_physics_evidence_fails_closed(bad):
    witness = ManipulationWitness(episode_id="physical-episode")
    with pytest.raises(ValueError):
        witness.add(sample(0, **bad))
    assert not witness.result()["ok"]
    assert witness.result()["failure"]


@pytest.mark.parametrize("time", [0.0, -1.0, 1.0])
def test_reset_duplicate_and_missing_intervals_invalidate_episode(time):
    witness = ManipulationWitness(episode_id="physical-episode")
    witness.add(sample(0))
    with pytest.raises(ValueError):
        witness.add(sample(time))
    with pytest.raises(ValueError):
        witness.add(sample(0.1))


def test_model_prediction_without_physical_contact_cannot_pass():
    witness = ManipulationWitness(episode_id="physical-episode")
    witness.add(sample(0))
    for step in range(1, 8):
        witness.add(sample(step * 0.1, object_position=(1.3, 0, 1.2), policy_query_count=10))
    assert not witness.result()["graspVerified"]
    assert not witness.result()["ok"]


def test_throwing_object_then_walking_cannot_pass_as_contact_carry():
    witness = ManipulationWitness(episode_id="physical-episode")
    witness.add(sample(0))
    for step in range(1, 5):
        witness.add(sample(step * 0.1, object_position=(0.6, 0, 1.1),
                           left_grasp_contact_n=2, right_grasp_contact_n=2, policy_query_count=1))
    for step in range(5, 12):
        witness.add(sample(step * 0.1, robot_position=(0.7, 0, 0.75), object_position=(1.3, 0, 0.9),
                           object_contained=True, destination_contact_n=3, policy_query_count=2))
    assert witness.result()["graspVerified"]
    assert witness.result()["releaseVerified"]
    assert not witness.result()["transportVerified"]
    assert not witness.result()["ok"]


def test_recontact_at_destination_does_not_credit_unheld_travel():
    witness = ManipulationWitness(episode_id="physical-episode")
    witness.add(sample(0))
    for step in range(1, 5):
        witness.add(sample(step * 0.1, object_position=(0.6, 0, 1.1),
                           left_grasp_contact_n=2, right_grasp_contact_n=2, policy_query_count=1))
    witness.add(sample(0.5, robot_position=(0.7, 0, 0.75), object_position=(1.3, 0, 1.1), policy_query_count=1))
    for step in range(6, 10):
        witness.add(sample(step * 0.1, robot_position=(0.7, 0, 0.75), object_position=(1.3, 0, 1.1),
                           left_grasp_contact_n=2, right_grasp_contact_n=2, policy_query_count=2))
    for step in range(10, 17):
        witness.add(sample(step * 0.1, robot_position=(0.7, 0, 0.75), object_position=(1.3, 0, 0.9),
                           object_contained=True, destination_contact_n=3, policy_query_count=2))
    assert not witness.result()["transportVerified"]
    assert not witness.result()["ok"]


def test_preexisting_policy_queries_cannot_prove_current_episode_inference():
    witness = ManipulationWitness(episode_id="physical-episode")
    witness.add(sample(0, policy_query_count=5))
    for step in range(1, 5):
        witness.add(sample(step * 0.1, object_position=(0.6, 0, 1.1),
                           left_grasp_contact_n=2, right_grasp_contact_n=2, policy_query_count=5))
    for step in range(5, 12):
        moved = (step - 4) * 0.1
        witness.add(sample(step * 0.1, robot_position=(moved, 0, 0.75), object_position=(0.6 + moved, 0, 1.1),
                           left_grasp_contact_n=2, right_grasp_contact_n=2, policy_query_count=5))
    for step in range(12, 19):
        witness.add(sample(step * 0.1, robot_position=(0.7, 0, 0.75), object_position=(1.3, 0, 0.9),
                           object_contained=True, destination_contact_n=3, policy_query_count=5))
    assert witness.result()["policyQueryCount"] == 0
    assert not witness.result()["graspVerified"]
    assert not witness.result()["ok"]
