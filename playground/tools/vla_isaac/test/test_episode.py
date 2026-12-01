"""Synthetic lifecycle tests are TEST-mode evidence, never live VLA acceptance."""
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace

import pytest

from vla_isaac.episode import BoundedEpisode, ControllerAuthority, ReleaseAcknowledgement
from vla_isaac.protocol import ControlMessage, MeasuredObjectPose
from test_protocol import admission, identity, policy
from test_evidence import sample


def episode(**changes):
    admitted = admission(**changes)
    authority = ControllerAuthority(admitted.identity.robot_id)
    run = BoundedEpisode(admitted, authority=authority, approved_goal=admitted.goal,
                         expected_policy=admitted.policy, now_s=0)
    return run, authority


def heartbeat(run, now, sequence):
    return run.control(ControlMessage(run.admission.identity, "heartbeat", sequence), now_s=now)


def query(run, now):
    ticket = run.begin_policy_query(now_s=now)
    run.policy_query_completed(ticket, run.admission.policy, now_s=now)
    return ticket


def completed_run():
    run, authority = episode()
    run.observe(sample(0, policy_query_count=5), now_s=0)
    query(run, 0.05)
    for step in range(1, 19):
        now = step * 0.1
        heartbeat(run, now, step)
        if step == 5:
            query(run, now)
        if step < 5:
            physical = sample(now, object_position=(0.6, 0, 1.1), left_grasp_contact_n=2,
                              right_grasp_contact_n=2, policy_query_count=6)
        elif step < 12:
            moved = (step - 4) * 0.1
            physical = sample(now, robot_position=(moved, 0, 0.75), object_position=(0.6 + moved, 0, 1.1),
                              left_grasp_contact_n=2, right_grasp_contact_n=2, policy_query_count=7)
        else:
            physical = sample(now, robot_position=(0.7, 0, 0.75), object_position=(1.3, 0, 0.9),
                              object_contained=True, destination_contact_n=3, policy_query_count=7)
        run.observe(physical, now_s=now)
    assert run.snapshot()["witness"]["ok"]
    return run, authority


def release(run, **changes):
    return run.acknowledge_release(ReleaseAcknowledgement(run.lease, True, True),
                                   **({"now_s": 1.81, "completed_at_ms": 1000,
                                       "object_pose": MeasuredObjectPose("world", (1.3, 0, 0.9), (0, 0, 0, 1)),
                                       "evidence_ref": "test-only:synthetic-evidence"} | changes))


def test_one_complete_episode_receipt_requires_physics_stop_and_independent_release():
    run, authority = completed_run()
    assert run.receipt is None
    assert not run.snapshot()["resourcesReleased"]
    run.request_finish(now_s=1.8)
    assert run.snapshot()["stopRequested"]
    with pytest.raises(ValueError, match="action authority"):
        run.require_action_authority(now_s=1.8)
    result = release(run)
    assert result["protocol"] == "clawspine.manipulation-execution-receipt.v1"
    assert result["runId"] == "parent-hr-run" and result["physicalInvocationId"] == "core-call"
    assert result["sourceSessionId"] == run.admission.identity.source_session_id
    assert result["state"] == {"objectPose": {"frame": "world", "position": {"x": 1.3, "y": 0, "z": 0.9},
                                              "orientation": {"x": 0, "y": 0, "z": 0, "w": 1}},
                               "grasp": "released", "placement": "at_destination", "robotMotion": "stopped"}
    assert all(result["verification"].values())
    assert result["policy"]["executionMode"] == "test"
    assert run.state == "completed" and authority.lease is None
    assert run.snapshot()["policyQueryCount"] == 2
    assert run.snapshot()["witness"]["policyQueryCount"] == 2
    result["policy"]["executionMode"] = "live"
    assert run.receipt["policy"]["executionMode"] == "test"
    assert run.snapshot()["witness"]["resourcesReleased"] is False  # Pure witness never claims Core release.


def test_read_status_and_replayed_heartbeats_cannot_keep_owner_alive():
    run, _ = episode()
    heartbeat(run, 0.1, 1)
    run.control(ControlMessage(run.admission.identity, "status", 2), now_s=0.8)
    with pytest.raises(ValueError, match="replayed"):
        heartbeat(run, 0.9, 1)
    assert run.tick(1.1)["stopReason"] == "owner_heartbeat_expired"
    heartbeat(run, 1.1, 3)
    assert run.state == "stopping"
    assert run.snapshot()["stopReason"] == "owner_heartbeat_expired"


def test_late_heartbeat_at_exact_one_second_cannot_revive_authority():
    run, authority = episode()
    heartbeat(run, 1.0, 1)
    assert run.state == "stopping"
    assert authority.lease == run.lease  # Keep other motion locked until independently stopped/released.
    with pytest.raises(ValueError):
        run.require_action_authority(now_s=1.0)


def test_live_owner_heartbeat_does_not_mask_stale_physical_observations():
    run, _ = episode()
    run.observe(sample(0), now_s=0)
    heartbeat(run, 0.9, 1)
    with pytest.raises(ValueError, match="fresh physical"):
        run.require_action_authority(now_s=1.0)
    assert run.snapshot()["stopReason"] == "physical_sample_stale"


def test_inference_wall_time_does_not_silently_extend_liveness():
    run, _ = episode()
    run.observe(sample(0), now_s=0)
    ticket = run.begin_policy_query(now_s=0.1)
    assert run.tick(1.0)["stopRequested"]
    with pytest.raises(ValueError, match="action authority"):
        run.policy_query_completed(ticket, policy(), now_s=1.2)
    assert run.receipt is None


def test_owner_identity_is_not_only_the_parent_run():
    run, _ = episode()
    with pytest.raises(ValueError, match="foreign"):
        run.control(ControlMessage(identity(owner_id="another-owner"), "cancel", 1, "Stop"), now_s=0.1)
    assert run.state == "active"


@pytest.mark.parametrize("cancel_before_finish", [False, True])
def test_cancelled_run_never_commits_even_when_physics_later_satisfies_witness(cancel_before_finish):
    run, authority = completed_run()
    if not cancel_before_finish:
        run.request_finish(now_s=1.8)
    run.control(ControlMessage(run.admission.identity, "cancel", 19, "User Stop"), now_s=1.8)
    with pytest.raises(ValueError):
        run.request_finish(now_s=1.8)
    assert release(run) is None
    assert run.state == "cancelled" and run.receipt is None and authority.lease is None


def test_second_owner_and_reuse_after_release_are_rejected():
    run, authority = completed_run()
    with pytest.raises(ValueError, match="already"):
        authority.acquire(admission(identity=identity(run_id="new-run", episode_id="new-episode")))
    run.request_finish(now_s=1.8)
    release(run)
    for duplicate in (admission(), admission(identity=identity(run_id="new-run", episode_id="new-episode"))):
        with pytest.raises(ValueError, match="previously admitted"):
            authority.acquire(duplicate)
    new = admission(identity=identity(run_id="new-run", episode_id="new-episode", physical_invocation_id="new-call"))
    assert authority.acquire(new).resources == ("chassis", "arms", "hands")


def test_concurrent_admissions_still_have_exactly_one_authority():
    authority = ControllerAuthority("g1-unit-01")
    def acquire(number):
        try:
            return authority.acquire(admission(identity=identity(run_id=f"run-{number}", episode_id=f"episode-{number}",
                                                                 physical_invocation_id=f"call-{number}")))
        except ValueError:
            return None
    with ThreadPoolExecutor(max_workers=8) as pool:
        assert sum(item is not None for item in pool.map(acquire, range(30))) == 1


def test_expected_policy_and_approved_goal_are_exact_before_any_lease_is_taken():
    authority = ControllerAuthority("g1-unit-01")
    with pytest.raises(ValueError, match="host approval"):
        BoundedEpisode(admission(), authority=authority, approved_goal=admission().goal,
                       expected_policy=policy(execution_mode="live"), now_s=0)
    assert authority.lease is None
    with pytest.raises(ValueError, match="host approval"):
        BoundedEpisode(admission(), authority=authority, approved_goal=replace(admission().goal, object_id="foreign"),
                       expected_policy=policy(), now_s=0)
    assert authority.lease is None


def test_model_provenance_cannot_change_after_admission():
    run, _ = episode()
    run.observe(sample(0), now_s=0)
    ticket = run.begin_policy_query(now_s=0.1)
    with pytest.raises(ValueError, match="actual policy"):
        run.policy_query_completed(ticket, policy(model="different-model"), now_s=0.2)
    assert run.snapshot()["stopReason"] == "policy_provenance_changed"


def test_policy_queries_need_baseline_tickets_and_serial_execution():
    run, _ = episode()
    with pytest.raises(ValueError, match="baseline"):
        run.begin_policy_query(now_s=0)
    run.observe(sample(0, policy_query_count=5), now_s=0)
    ticket = run.begin_policy_query(now_s=0.1)
    with pytest.raises(ValueError, match="one policy"):
        run.begin_policy_query(now_s=0.1)
    with pytest.raises(ValueError, match="quiescence"):
        run.request_finish(now_s=0.1)
    run.policy_query_completed(ticket, policy(), now_s=0.1)
    with pytest.raises(ValueError, match="repeated"):
        run.policy_query_completed(ticket, policy(), now_s=0.1)
    assert run.snapshot()["policyQueryCount"] == 1


def test_completed_inference_after_cancel_cannot_restore_motion():
    run, _ = episode()
    run.observe(sample(0), now_s=0)
    ticket = run.begin_policy_query(now_s=0.1)
    run.control(ControlMessage(run.admission.identity, "cancel", 1, "Stop"), now_s=0.2)
    with pytest.raises(ValueError, match="action authority"):
        run.policy_query_completed(ticket, policy(), now_s=0.3)
    assert run.snapshot()["policyQueryCount"] == 0


def test_unrecorded_query_count_does_not_manufacture_model_execution_evidence():
    run, _ = episode()
    run.observe(sample(0, policy_query_count=5), now_s=0)
    with pytest.raises(ValueError, match="counter"):
        run.observe(sample(0.1, policy_query_count=6), now_s=0.1)
    assert run.state == "stopping" and run.receipt is None


@pytest.mark.parametrize("changes,expected", [({"max_duration_ms": 500}, "episode_deadline_exceeded"),
                                             ({"max_sim_steps": 1}, "simulation_step_budget_exceeded"),
                                             ({"max_policy_queries": 1}, "policy_query_budget_exceeded")])
def test_independent_wall_step_and_query_budgets(changes, expected):
    run, _ = episode(**changes)
    run.observe(sample(0), now_s=0)
    if "max_duration_ms" in changes:
        heartbeat(run, 0.4, 1)
        run.tick(0.5)
    elif "max_sim_steps" in changes:
        run.observe(sample(0.1), now_s=0.1)
        with pytest.raises(ValueError, match="step budget"):
            run.require_action_authority(now_s=0.2)
    else:
        query(run, 0.1)
        with pytest.raises(ValueError, match="query budget"):
            run.begin_policy_query(now_s=0.2)
    assert run.snapshot()["stopReason"] == expected


@pytest.mark.parametrize("now", [-1, float("nan"), float("inf"), True, 0])
def test_invalid_or_regressing_host_clock_requests_stop(now):
    run, _ = episode()
    run.tick(0.2)
    with pytest.raises(ValueError, match="clock|time"):
        run.tick(now)
    assert run.snapshot()["stopReason"] == "invalid_host_clock"


@pytest.mark.parametrize("ack_changes", [{"controller_quiescent": False}, {"core_resources_released": False},
                                         {"lease": "not-a-lease"}])
def test_completion_cannot_release_without_exact_independent_acknowledgements(ack_changes):
    run, authority = completed_run()
    run.request_finish(now_s=1.8)
    with pytest.raises(ValueError):
        ack = ReleaseAcknowledgement(**({"lease": run.lease, "controller_quiescent": True,
                                         "core_resources_released": True} | ack_changes))
        run.acknowledge_release(ack, now_s=1.8, completed_at_ms=1000)
    assert authority.lease == run.lease and run.receipt is None


@pytest.mark.parametrize("changes", [{"object_pose": MeasuredObjectPose("world", (99, 0, 0.9), (0, 0, 0, 1))},
                                      {"evidence_ref": ""}, {"completed_at_ms": True}, {"completed_at_ms": -1}])
def test_receipt_refuses_fabricated_pose_and_invalid_evidence_metadata(changes):
    run, authority = completed_run()
    run.request_finish(now_s=1.8)
    with pytest.raises(ValueError):
        release(run, **changes)
    assert authority.lease == run.lease and run.receipt is None


def test_unverified_physical_success_cannot_release_a_completed_receipt():
    run, authority = episode()
    run.observe(sample(0), now_s=0)
    query(run, 0.1)
    run.observe(sample(0.1, policy_query_count=1), now_s=0.1)
    run.request_finish(now_s=0.1)
    with pytest.raises(ValueError, match="witness incomplete"):
        release(run, now_s=0.2)
    assert authority.lease == run.lease


@pytest.mark.parametrize("speed", ["robot_linear_speed_mps", "robot_angular_speed_rps", "upper_body_max_joint_speed_rps"])
def test_cancel_cleanup_still_needs_full_robot_stop(speed):
    run, authority = episode()
    run.observe(sample(0, **{speed: 0.5}), now_s=0)
    run.control(ControlMessage(run.admission.identity, "cancel", 1, "Stop"), now_s=0.1)
    with pytest.raises(ValueError, match="whole-body stop"):
        release(run, now_s=0.1)
    assert authority.lease == run.lease
    run.observe(sample(0.1), now_s=0.1)
    assert release(run, now_s=0.1) is None
    assert authority.lease is None and run.state == "cancelled"


def test_no_samples_or_control_can_reset_a_terminal_episode():
    run, _ = completed_run()
    run.request_finish(now_s=1.8)
    release(run)
    heartbeat(run, 2.0, 20)
    with pytest.raises(ValueError, match="terminal"):
        run.observe(sample(0), now_s=2.0)
    with pytest.raises(ValueError):
        run.request_finish(now_s=2.0)
    assert run.state == "completed"
