"""CPU-only transport/fixture tests; execute in the pinned Arena container."""
from dataclasses import replace
import json
from pathlib import Path
import tempfile
import time
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

from serve_arena import Cameras, POLICY, add_world_yaw, configure_persistent_recorders, current_scene_sim_time, inference_call, load_suite, request_finish_if_release_ready, require_native_action_or_stop, schedule_native_policy_or_stop, set_observer_view, snapshot
from vla_isaac.evidence import ManipulationWitness, Sample
from vla_isaac.live_transport import LiveState, Pending, start_http, strict_json
from vla_isaac.release_transition import NativeReleaseDwell, NativeReleaseStopReadiness
from vla_isaac.protocol import (ControlMessage, EpisodeIdentity, MeasuredObjectPose,
    stable_manipulation_session_id)
from vla_isaac.scene_semantics import authored_scene_catalog, bind_measured_poses, EXPECTED_TASK_DESCRIPTION, SCENE_ROOT


class ArenaServiceTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.now = time.monotonic()
        self.state = LiveState("g1-arena", POLICY,
            [{"taskId": "arena-task-01", "seed": 42, "offsets": {}},
             {"taskId": "arena-task-02", "seed": 43, "offsets": {}}],
            Path(self.directory.name) / "output", clock=lambda: self.now)
        self.state.joint_names = [f"joint-{index}" for index in range(43)]
        self.state.prepared_index = 0
        self.state.prepare_requested = False
        self.identity = EpisodeIdentity("g1-arena", "owner", "run", stable_manipulation_session_id("g1-arena"), "episode", "physical")

    def tearDown(self):
        self.state.close()
        self.directory.cleanup()

    def admission(self):
        return {"identity": self.identity.to_wire(), "goal": {"taskId": "arena-task-01",
            "objectId": "brown_box", "sourceId": "shelf", "destinationId": "blue_sorting_bin"},
            "policy": POLICY.to_wire(), "coreReservationId": "reservation",
            "deadlineMs": int(time.time() * 1000) + 180000, "maxDurationMs": 180000,
            "maxSimSteps": 12000, "maxPolicyQueries": 100}

    def sample(self, sim_time=0):
        return Sample(sim_time, (0, 0, 0), (0.5, 0, 0.3), 0, 0, 0, 0, 0, 0, 0,
                      False, True, True, False, 0)

    def observe(self, sample):
        self.state.measured(sample, MeasuredObjectPose("world", sample.object_position, (0, 0, 0, 1)))

    def control(self, command, sequence, reason=None):
        return self.state.control(json.dumps(ControlMessage(self.identity, command, sequence, reason).to_wire()).encode())

    def test_prepared_goals_are_current_only(self):
        self.assertEqual(self.state.describe()["goals"][0]["taskId"], "arena-task-01")
        self.state.prepared_index = None
        with self.assertRaises(Pending):
            self.state.describe()

    def test_strict_wire_json(self):
        for value in (b'{"a":1,"a":2}', b'{"a":NaN}', b'[]', b'x' * 20000):
            with self.assertRaises(ValueError):
                strict_json(value)

    def test_foreign_admission_goals_and_policy_rejected(self):
        for key, value in (("policy", {**POLICY.to_wire(), "executionMode": "test"}),
                           ("goal", {**self.admission()["goal"], "destinationId": "floor"})):
            admission = self.admission()
            admission[key] = value
            with self.assertRaises(ValueError):
                self.state.admit(admission)
        self.assertIsNone(self.state.authority.lease)

    def test_admission_rejects_stale_deadline_and_model_extra(self):
        admission = self.admission()
        admission["deadlineMs"] = 1
        with self.assertRaises(ValueError):
            self.state.admit(admission)
        admission = self.admission()
        admission["actions"] = []
        with self.assertRaises(ValueError):
            self.state.admit(admission)

    def test_admit_durable_replay_and_second_owner_excluded(self):
        self.state.admit(self.admission())
        with self.assertRaises(ValueError):
            self.state.admit(self.admission())
        rows = self.state.database.execute("SELECT run, episode, invocation FROM admissions").fetchall()
        self.assertEqual(rows, [("run", "episode", "physical")])

    def test_cancel_replays_foreign_identity_and_late_heartbeat(self):
        self.state.admit(self.admission())
        self.control("heartbeat", 1)
        self.now += 0.5
        self.control("heartbeat", 1)
        self.assertEqual(self.state.episode._last_heartbeat, self.now - 0.5)
        foreign = ControlMessage(replace(self.identity, owner_id="other"), "cancel", 2, "stop")
        with self.assertRaises(ValueError):
            self.state.control(json.dumps(foreign.to_wire()).encode())
        self.now += 0.51
        self.control("heartbeat", 3)
        self.assertEqual(self.state.episode.stop_reason, "owner_heartbeat_expired")
        self.assertEqual(self.state.episode.state, "stopping")

    def test_watchdog_independent_of_simulation_and_inference(self):
        self.state.admit(self.admission())
        self.state.inference_in_flight = True
        self.now += 1.01
        time.sleep(0.12)
        self.assertEqual(self.state.episode.stop_reason, "owner_heartbeat_expired")

    def test_exact_native_action_budget_boundary_transitions_to_measured_failed_drain(self):
        admission = self.admission()
        admission["maxSimSteps"] = 4
        self.state.admit(admission)
        self.observe(self.sample())
        for step in range(1, 5):
            self.now += 0.005
            self.observe(self.sample(step * 0.005))
        episode = self.state.episode
        self.assertEqual(episode.state, "active")
        authorized, error = require_native_action_or_stop(episode, self.now)
        self.assertFalse(authorized)
        self.assertIn("simulation step budget exhausted", error)
        self.assertEqual(episode.state, "stopping")
        self.assertEqual(episode.stop_reason, "simulation_step_budget_exceeded")
        self.assertFalse(self.state.inference_in_flight)
        self.assertEqual(episode.snapshot()["policyQueryCount"], 0)
        # Further physics here is measured stop/drain only, not another native
        # action admission. It retains authority until actual quiescence + ACK.
        for step in range(5, 111):
            self.now += 0.005
            self.control("heartbeat", step)
            self.observe(self.sample(step * 0.005))
        identity = {"identity": self.identity.to_wire()}
        self.assertEqual(self.state.drain(identity)["outcome"], "failed")
        self.assertIsNotNone(self.state.authority.lease)
        receipt = self.state.acknowledge(identity)
        self.assertEqual(receipt["status"], "failed")
        self.assertTrue(receipt["verification"]["robotStopped"])
        self.assertTrue(receipt["verification"]["resourcesReleased"])
        self.assertIsNone(self.state.authority.lease)

    def test_pre_query_cancellation_is_not_an_unhandled_backend_error_or_new_query(self):
        self.state.admit(self.admission())
        self.observe(self.sample())
        self.control("cancel", 1, "native user Stop")
        episode = self.state.episode
        reason = episode.stop_reason
        authorized, error = require_native_action_or_stop(episode, self.now)
        self.assertFalse(authorized)
        self.assertIn("no active action authority", error)
        self.assertEqual(episode.stop_reason, reason)
        self.assertEqual(episode.snapshot()["policyQueryCount"], 0)
        self.assertFalse(self.state.inference_in_flight)

    def begin_completion_fixture(self, *, max_sim_steps=12000):
        """Feed both unchanged witnesses one actual-sample fixture at 200 Hz."""
        admission = self.admission()
        admission["maxSimSteps"] = max_sim_steps
        self.state.admit(admission)
        witness = ManipulationWitness(episode_id=self.identity.episode_id)
        self.readiness = NativeReleaseStopReadiness(physics_dt_s=0.005, thresholds=witness.thresholds)
        initial = self.sample()
        witness.add(initial)
        self.observe(initial)
        self.readiness.observe(initial)
        episode = self.state.episode
        ticket = episode.begin_policy_query(now_s=self.now)
        episode.policy_query_completed(ticket, POLICY, now_s=self.now)
        for step in range(1, 61):
            self.feed_completion_sample(witness, step,
                object_position=(0.5 if step < 60 else 1.1, 0, 0.35),
                robot_position=(0 if step < 60 else 0.6, 0, 0),
                left_grasp_contact_n=2, right_grasp_contact_n=2,
                object_contained=False, destination_contact_n=0)
        self.assertTrue(witness.result()["graspVerified"])
        self.assertTrue(witness.result()["transportVerified"])
        self.assertFalse(witness.result()["ok"])
        return witness

    def feed_completion_sample(self, witness, step, **changes):
        sample = replace(self.sample(step * 0.005), object_position=(1.1, 0, 0.35),
            robot_position=(0.6, 0, 0), destination_contact_n=2,
            object_contained=True, policy_query_count=1)
        sample = replace(sample, **changes)
        self.now += 0.005
        self.control("heartbeat", step)
        witness.add(sample)
        self.observe(sample)
        self.readiness.observe(sample)
        return sample

    def try_finish(self, witness):
        return request_finish_if_release_ready(self.state.episode, witness, self.readiness, self.now)

    def test_quarter_second_force_clear_with_moving_upper_joints_does_not_finish(self):
        witness = self.begin_completion_fixture()
        dwell = NativeReleaseDwell(physics_dt_s=0.005, min_contact_n=0.1)
        for step in range(61, 182):
            sample = self.feed_completion_sample(witness, step, upper_body_max_joint_speed_rps=0.841)
            dwell.observe(sample)
            self.assertFalse(self.try_finish(witness))
        self.assertTrue(dwell.ready)
        self.assertGreater(dwell.snapshot()["continuousReleaseS"], 0.5)
        self.assertFalse(witness.result()["ok"])
        self.assertEqual(self.state.episode.state, "active")
        self.assertIsNone(self.state.episode.stop_reason)

    def test_half_second_actual_object_release_is_required_before_finish(self):
        witness = self.begin_completion_fixture()
        episode = self.state.episode
        for step in range(61, 161):
            self.feed_completion_sample(witness, step)
            self.assertFalse(self.try_finish(witness))
        for step in (161, 162):
            self.feed_completion_sample(witness, step)
        self.assertTrue(witness.result()["ok"])
        self.assertTrue(self.try_finish(witness))
        self.assertEqual(episode.state, "stopping")
        self.assertEqual(episode.stop_reason, "finish_requested")
        self.assertIsNotNone(self.state.authority.lease)
        # Successful finish is only a stop transition. No early Core release.
        self.assertIsNone(self.state.drained)
        self.assertFalse(self.try_finish(witness))

    def test_recontact_resets_full_settlement_before_any_finish(self):
        witness = self.begin_completion_fixture()
        for step in range(61, 153):
            self.feed_completion_sample(witness, step)
        self.feed_completion_sample(witness, 153, right_grasp_contact_n=7)
        for step in range(154, 254):
            self.feed_completion_sample(witness, step)
            self.assertFalse(self.try_finish(witness))
        for step in (254, 255):
            self.feed_completion_sample(witness, step)
        self.assertTrue(self.try_finish(witness))

    def test_user_cancel_after_full_witness_cannot_be_replaced_with_completion(self):
        witness = self.begin_completion_fixture()
        for step in range(61, 163):
            self.feed_completion_sample(witness, step)
        self.assertTrue(witness.result()["ok"])
        self.control("cancel", 163, "native user Stop after physics step")
        reason = self.state.episode.stop_reason
        self.assertFalse(self.try_finish(witness))
        self.assertEqual(self.state.episode.stop_reason, reason)
        self.assertEqual(self.state.episode._outcome, "cancelled")

    def test_exact_native_budget_wins_even_when_full_witness_has_just_settled(self):
        witness = self.begin_completion_fixture(max_sim_steps=162)
        for step in range(61, 163):
            self.feed_completion_sample(witness, step)
        self.assertTrue(witness.result()["ok"])
        self.assertFalse(self.try_finish(witness))
        self.assertEqual(self.state.episode.stop_reason, "simulation_step_budget_exceeded")
        self.assertEqual(self.state.episode._outcome, "failed")

    def test_expired_owner_after_full_witness_does_not_finish(self):
        witness = self.begin_completion_fixture()
        for step in range(61, 163):
            self.feed_completion_sample(witness, step)
        self.now += 1.01
        self.assertFalse(self.try_finish(witness))
        self.assertEqual(self.state.episode.stop_reason, "owner_heartbeat_expired")

    def test_completion_requires_same_episode_and_current_owner_witness(self):
        witness = self.begin_completion_fixture()
        with self.assertRaisesRegex(ValueError, "another physical episode"):
            self.try_finish(ManipulationWitness(episode_id="foreign-episode"))
        for step in range(61, 163):
            self.feed_completion_sample(witness, step)
        self.assertTrue(witness.result()["ok"])
        self.now += 0.005
        self.control("heartbeat", 163)
        self.observe(replace(witness.latest, sim_time_s=0.815, upper_body_max_joint_speed_rps=0.841))
        self.assertFalse(self.try_finish(witness))
        self.assertEqual(self.state.episode.state, "active")

    def test_request_stop_after_stable_object_release_then_prove_full_body_stop(self):
        witness = self.begin_completion_fixture()
        for step in range(61, 162):
            self.feed_completion_sample(witness, step, upper_body_max_joint_speed_rps=0.841)
            self.assertFalse(self.try_finish(witness))
        # Current measured arm speed is now under the existing limit, but the
        # policy has not already held it there for half a second. Requesting
        # hold is not declaring success: full post-hold proof is still required.
        self.feed_completion_sample(witness, 162, upper_body_max_joint_speed_rps=0.19)
        self.assertFalse(witness.result()["ok"])
        self.assertTrue(self.try_finish(witness))
        identity = {"identity": self.identity.to_wire()}
        with self.assertRaises(Pending):
            self.state.drain(identity)
        for step in range(163, 263):
            self.feed_completion_sample(witness, step)
            with self.assertRaises(Pending):
                self.state.drain(identity)
        for step in (263, 264):
            self.feed_completion_sample(witness, step)
        self.assertTrue(witness.result()["ok"])
        self.assertEqual(self.state.drain(identity)["outcome"], "completed")
        self.assertIsNotNone(self.state.authority.lease)
        receipt = self.state.acknowledge(identity)
        self.assertEqual(receipt["status"], "completed")
        self.assertTrue(receipt["verification"]["resourcesReleased"])

    def test_release_readiness_never_substitutes_for_real_grasp_and_contact_carry(self):
        witness = self.begin_completion_fixture()
        for step in range(61, 163):
            self.feed_completion_sample(witness, step)
        self.assertTrue(self.readiness.ready)
        witness.max_contact_carry_m = 0  # Synthetic witness absence, not physics.
        self.assertFalse(self.try_finish(witness))
        self.assertEqual(self.state.episode.state, "active")

    def test_closed_real_executor_scheduling_failure_keeps_episode_in_stop_path(self):
        from concurrent.futures import ThreadPoolExecutor
        import torch
        self.state.admit(self.admission())
        self.observe(self.sample())
        episode = self.state.episode
        pool = ThreadPoolExecutor(max_workers=1)
        pool.shutdown()
        worker = NS(pool=pool, action=lambda _observation: None)
        self.state.inference_in_flight = True
        future, error = schedule_native_policy_or_stop(worker, {"pose": torch.zeros(3)}, self.state, episode)
        self.assertIsNone(future)
        self.assertEqual(error, "native policy scheduling failed: RuntimeError")
        self.assertEqual(episode.state, "stopping")
        self.assertEqual(episode.stop_reason, "policy_scheduling_error: RuntimeError")
        self.assertFalse(self.state.inference_in_flight)
        self.assertIsNotNone(self.state.authority.lease)

    def test_observation_copy_failure_never_queues_policy_or_overwrites_user_cancel(self):
        self.state.admit(self.admission())
        self.observe(self.sample())
        self.control("cancel", 1, "user stop before queue")
        episode = self.state.episode
        reason = episode.stop_reason
        class InvalidObservation:
            def __deepcopy__(self, _memo):
                raise RuntimeError("actual copy fixture failure")
        submitted = []
        worker = NS(pool=NS(submit=lambda *args: submitted.append(args)), action=lambda _: None)
        self.state.inference_in_flight = True
        future, _error = schedule_native_policy_or_stop(worker, {"bad": InvalidObservation()}, self.state, episode)
        self.assertIsNone(future)
        self.assertFalse(submitted)
        self.assertEqual(episode.stop_reason, reason)
        self.assertFalse(self.state.inference_in_flight)

    def test_cancelled_episode_requires_half_second_actual_stop_before_core_ack(self):
        self.state.admit(self.admission())
        self.observe(self.sample())
        self.control("cancel", 1, "user stop")
        identity = {"identity": self.identity.to_wire()}
        with self.assertRaises(Pending):
            self.state.acknowledge(identity)
        for index in range(1, 9):
            self.now += 0.08
            self.control("heartbeat", index + 1)
            self.observe(self.sample(index * 0.08))
        drain = self.state.drain(identity)
        self.assertEqual(drain["outcome"], "cancelled")
        receipt = self.state.acknowledge(identity)
        self.assertEqual(receipt["status"], "failed")
        self.assertFalse(receipt["verification"]["graspObserved"])
        self.assertTrue(receipt["verification"]["resourcesReleased"])
        self.assertIsNone(self.state.authority.lease)
        self.assertEqual(self.state.acknowledge(identity), receipt)
        self.state.prepare_next({"taskId": "arena-task-02"})
        self.assertEqual(self.state.scenario_index, 1)
        with self.assertRaises(Pending):
            self.state.describe()

    def test_moving_body_or_pending_inference_never_drained(self):
        self.state.admit(self.admission())
        self.observe(self.sample())
        self.control("cancel", 1, "stop")
        for index in range(1, 12):
            self.now += 0.08
            self.control("heartbeat", index + 1)
            self.observe(replace(self.sample(index * 0.08), robot_linear_speed_mps=0.3))
        with self.assertRaises(Pending):
            self.state.drain({"identity": self.identity.to_wire()})
        self.state.inference_in_flight = True
        for index in range(12, 24):
            self.now += 0.08
            self.control("heartbeat", index + 1)
            self.observe(self.sample(index * 0.08))
        with self.assertRaises(Pending):
            self.state.drain({"identity": self.identity.to_wire()})

    def test_completed_receipt_needs_real_query_full_witness_and_two_phase_release(self):
        self.state.admit(self.admission())
        self.observe(self.sample())
        episode = self.state.episode
        ticket = episode.begin_policy_query(now_s=self.now)
        episode.policy_query_completed(ticket, POLICY, now_s=self.now)
        for index in range(1, 6):
            self.now += 0.05
            self.control("heartbeat", index)
            self.observe(replace(self.sample(index * 0.1), object_position=(0.5 if index < 5 else 1.1, 0, 0.35),
                robot_position=(0 if index < 5 else 0.6, 0, 0), left_grasp_contact_n=2,
                right_grasp_contact_n=2, policy_query_count=1))
        episode.request_finish(now_s=self.now)
        for index in range(6, 14):
            self.now += 0.05
            self.control("heartbeat", index)
            self.observe(replace(self.sample(index * 0.1), object_position=(1.1, 0, 0.35),
                robot_position=(0.6, 0, 0), destination_contact_n=2,
                object_contained=True, policy_query_count=1))
        identity = {"identity": self.identity.to_wire()}
        self.assertTrue(self.state.drain(identity)["controllerQuiescent"])
        self.assertEqual(episode.state, "stopping")
        self.assertIsNotNone(self.state.authority.lease)
        receipt = self.state.acknowledge(identity)
        self.assertEqual(receipt["status"], "completed")
        self.assertTrue(all(receipt["verification"].values()))
        self.assertEqual(receipt["episodeId"], self.identity.episode_id)
        self.assertEqual(episode.state, "completed")
        self.assertIsNone(self.state.authority.lease)
        with self.assertRaises(ValueError):
            self.state.admit({**self.admission(), "identity": replace(self.identity, run_id="another-run",
                episode_id="another-episode", physical_invocation_id="another-call").to_wire()})
        prior_receipt = (self.state.output / "task-01" / "core-receipt.json").read_bytes()
        old_result = {"simTimeS": 20.5, "goal": {"taskId": "arena-task-01"}}
        self.state.snapshot = {"simTimeS": 20.5, "capturedAtMs": 100, "sequence": 1, "episode": self.state.status()}
        self.assertEqual(current_scene_sim_time(old_result, "arena-task-01"), 20.5)
        self.state.prepare_next({"taskId": "arena-task-02"})
        with self.assertRaises(Pending):
            self.state.observe()
        self.state.snapshot = {"simTimeS": current_scene_sim_time(old_result, "arena-task-02"),
            "capturedAtMs": 200, "sequence": 2, "episode": None}
        self.state.prepared_index = 1
        self.state.prepare_requested = False
        self.assertEqual(self.state.observe()["simTimeS"], 0)
        self.assertIsNone(self.state.observe()["episode"])
        self.assertEqual(old_result["simTimeS"], 20.5)
        self.assertEqual((self.state.output / "task-01" / "core-receipt.json").read_bytes(), prior_receipt)

    def test_orphaned_durable_admission_blocks_automatic_takeover(self):
        self.state.admit(self.admission())
        other = LiveState("g1-arena", POLICY, self.state.scenarios, self.state.output)
        try:
            other.joint_names = self.state.joint_names
            other.prepared_index = 0
            with self.assertRaises(Pending):
                other.describe()
        finally:
            other.close()

    def test_no_reset_or_shutdown_during_active_authority(self):
        self.state.admit(self.admission())
        with self.assertRaises(ValueError):
            self.state.prepare_next({"taskId": "arena-task-02"})
        with self.assertRaises(ValueError):
            self.state.shutdown({})

    def test_bearer_auth_and_actual_binary_frame_headers(self):
        token_file = Path(self.directory.name) / "token"
        token_file.write_text("x" * 48)
        token_file.chmod(0o600)
        server = start_http(self.state, token_file, 0)
        endpoint = f"http://127.0.0.1:{server.server_port}"
        try:
            with self.assertRaises(HTTPError) as error:
                urlopen(endpoint + "/v1/describe")
            self.assertEqual(error.exception.code, 401)
            request = Request(endpoint + "/v1/describe", headers={"Authorization": "Bearer " + "x" * 48})
            with urlopen(request) as response:
                self.assertEqual(json.load(response)["robotId"], "g1-arena")
            metadata = {"kind": "third_person", "sequence": 3, "capturedAtMs": 1234,
                "width": 960, "height": 540, "encoding": "png", "frame": "third_person_cam", "simTimeS": 2,
                "clock": self.state.capture_clock()}
            self.state.frames["third_person"] = (metadata, b"actual-rendered-test-fixture")
            request = Request(endpoint + "/v1/frame?kind=third_person", headers={"Authorization": "Bearer " + "x" * 48})
            with urlopen(request) as response:
                self.assertEqual(response.headers["X-Frame-Encoding"], "png")
                self.assertEqual(response.headers["X-Frame-Sequence"], "3")
                self.assertEqual(response.headers["X-Frame-Clock-Kind"], "linux-monotonic")
                self.assertEqual(response.headers["X-Frame-Clock-Id"], metadata["clock"]["clockId"])
                self.assertEqual(int(response.headers["X-Frame-Captured-Monotonic-Ms"]), metadata["clock"]["capturedMonotonicMs"])
                self.assertEqual(response.read(), b"actual-rendered-test-fixture")
        finally:
            server.shutdown()
            server.server_close()

    def test_token_permissions_fail_closed(self):
        token = Path(self.directory.name) / "unsafe-token"
        token.write_text("x" * 48)
        token.chmod(0o644)
        with self.assertRaises(ValueError):
            start_http(self.state, token, 0)

    def test_scenario_yaw_is_world_rotation_not_teleport_action(self):
        actual = add_world_yaw((1, 0, 0, 0), 5)
        self.assertAlmostEqual(sum(value * value for value in actual), 1)
        self.assertGreater(actual[3], 0)

    def test_observer_camera_request_is_queued_and_blocks_admission_until_applied(self):
        requested = self.state.request_camera_view({"eye": [-0.45, -2.8, 1.3], "target": [0.3, -0.65, 0.1]})
        self.assertEqual(requested["status"], "queued")
        self.assertEqual(self.state.camera_view()["requestId"], 1)
        self.assertIsNone(self.state.authority.lease)
        with self.assertRaises(ValueError):
            self.state.admit(self.admission())
        with self.assertRaises(ValueError):
            self.state.request_camera_view({"eye": [1, 0, 1], "target": [0, 0, 0]})

    def test_unadmitted_failure_is_durable_keeps_denominator_and_allows_only_one_next(self):
        self.state.scenarios.append({"taskId": "arena-task-03", "seed": 44, "offsets": {}})
        result = self.state.skip_unadmitted({"taskId": "arena-task-01", "reason": "Native LLM task blocked",
                                           "submissionRequestId": "native-user-message-1"})
        self.assertFalse(result["physicalAdmission"])
        self.assertTrue(result["countedInDenominator"])
        self.assertIsNone(result["coreReceipt"])
        self.assertTrue((self.state.output / "task-01" / "unadmitted-failure.json").is_file())
        with self.assertRaises(ValueError):
            self.state.admit(self.admission())
        self.state.prepare_next({"taskId": "arena-task-02"})
        with self.assertRaises(ValueError):
            self.state.prepare_next({"taskId": "arena-task-03"})

    def test_admitted_or_foreign_task_cannot_be_marked_unadmitted(self):
        request = {"taskId": "arena-task-02", "reason": "blocked", "submissionRequestId": "message-1"}
        with self.assertRaises(ValueError):
            self.state.skip_unadmitted(request)
        self.state.admit(self.admission())
        with self.assertRaises(ValueError):
            self.state.skip_unadmitted({**request, "taskId": "arena-task-01"})

    def test_observer_camera_request_denied_for_admitted_episode_or_bad_vectors(self):
        for bad in ({"eye": [99, 0, 1], "target": [0, 0, 0]},
                    {"eye": [0, 0, 1], "target": [0, 0, 1]},
                    {"eye": [0, float("nan"), 1], "target": [0, 0, 0]}):
            with self.assertRaises(ValueError):
                self.state.request_camera_view(bad)
        self.state.admit(self.admission())
        with self.assertRaises(ValueError):
            self.state.request_camera_view({"eye": [1, 0, 1], "target": [0, 0, 0]})

    def test_invalid_actual_camera_png_and_numeric_diagnostics_are_preserved(self):
        import torch
        rgb = torch.arange(64 * 48 * 3, dtype=torch.int32).remainder(256).to(torch.uint8).reshape(1, 48, 64, 3)
        base = NS(scene={"robot_head_cam": NS(data=NS(output={"rgb": rgb, "distance_to_image_plane": torch.ones((1, 48, 64, 1))})),
                         "third_person_cam": NS(data=NS(output={"rgb": torch.zeros_like(rgb)}))})
        cameras = Cameras(base, self.state)
        with self.assertRaisesRegex(ValueError, '"kind":"third_person"'):
            cameras.capture(0)
        diagnostic = json.loads(next((self.state.output / "camera-diagnostics").glob("*.json")).read_text())
        self.assertEqual(diagnostic["dtype"], "uint8")
        self.assertEqual(diagnostic["shape"], [48, 64, 3])
        self.assertEqual(diagnostic["std"], 0)
        self.assertTrue((self.state.output / diagnostic["actualInvalidPng"]).is_file())
        self.assertFalse(self.state.frames)

    def test_actual_camera_and_snapshot_preserve_utc_rollback_and_age_real_frames_by_monotonic(self):
        import torch
        rgb = torch.arange(64 * 48 * 3, dtype=torch.int32).remainder(256).to(torch.uint8).reshape(1, 48, 64, 3)
        camera = NS(data=NS(output={"rgb": rgb, "distance_to_image_plane": torch.ones((1, 48, 64, 1))}))
        robot = NS(joint_names=self.state.joint_names, data=NS(root_pos_w=torch.zeros((1, 3)),
            root_quat_w=torch.tensor([[1, 0, 0, 0]]), joint_pos=torch.zeros((1, 43)), joint_vel=torch.zeros((1, 43))))
        base = NS(scene={"robot_head_cam": camera, "third_person_cam": camera,
            "robot": robot, "brown_box": robot, "blue_sorting_bin": robot})
        cameras = Cameras(base, self.state)
        directory = self.state.output / "actual-capture-clock-fixture"
        directory.mkdir()
        cameras.begin(directory)
        try:
            with patch("serve_arena.time.time", return_value=2000):
                cameras.capture(0, "clock-fixture", record=True)
                first = self.state.frames
            self.now += 0.1
            with patch("serve_arena.time.time", return_value=1900):
                cameras.capture(0.1, "clock-fixture", record=True)
                snapshot(base, self.state, cameras, 0.1)
            rows = list(map(json.loads, (directory / "media" / "frames.jsonl").read_text().splitlines()))
            self.assertEqual([row["capturedAtMs"] for row in rows], [2000000, 1900000])
            self.assertGreater(rows[1]["clock"]["capturedMonotonicMs"], rows[0]["clock"]["capturedMonotonicMs"])
            self.assertEqual(rows[0]["clock"]["clockId"], rows[1]["clock"]["clockId"])
            self.assertEqual(self.state.snapshot["capturedAtMs"], 1900000)
            self.assertEqual(self.state.snapshot["clock"], rows[1]["clock"])
            self.assertTrue(all(stream["healthy"] for stream in self.state.snapshot["streams"]))
            # Real old pixels cannot be made fresh by another HTTP read or a
            # backward UTC clock. Metadata remains the original capture time.
            self.state.frames = first
            self.now += 2.01
            with patch("serve_arena.time.time", return_value=1800):
                snapshot(base, self.state, cameras, 0.1)
            self.assertTrue(all(not stream["healthy"] and stream["ageMs"] >= 2100
                for stream in self.state.snapshot["streams"]))
            self.assertEqual(self.state.frames["rgb"][0]["clock"], rows[0]["clock"])
        finally:
            cameras.close()

    def test_camera_render_warmup_bounded_and_never_steps_physics(self):
        import torch
        calls = {"render": 0, "pose": 0, "capture": 0}
        def pose(*_args):
            calls["pose"] += 1
        def render():
            calls["render"] += 1
        def capture(_time):
            calls["capture"] += 1
            raise ValueError("actual blank diagnostic fixture")
        camera = NS(set_world_poses_from_view=pose, update=lambda *_args, **_kwargs: None)
        base = NS(scene={"robot_head_cam": camera, "third_person_cam": camera}, device="cpu", sim=NS(render=render))
        cameras = NS(capture=capture)
        with self.assertRaisesRegex(ValueError, "12 actual render attempts"):
            set_observer_view(base, self.state, cameras, {"eye": [1, 0, 1], "target": [0, 0, 0]}, torch)
        self.assertEqual(calls, {"render": 12, "pose": 1, "capture": 12})

    def test_persistent_reset_removes_only_incompatible_native_success_recorder(self):
        implementation = type("SuccessRecorder", (), {"__module__": "isaaclab_arena.metrics.success_rate"})
        unrelated = NS(class_type=object)
        metric = NS(name="success_rate")
        other_metric = NS(name="other_metric")
        cfg = NS(recorders=NS(success_rate=NS(class_type=implementation), unrelated=unrelated),
                 metrics=[metric, other_metric], sim=object(), actions=object())
        original_sim, original_actions = cfg.sim, cfg.actions
        report = configure_persistent_recorders(cfg)
        self.assertIsNone(cfg.recorders.success_rate)
        self.assertIs(cfg.recorders.unrelated, unrelated)
        self.assertEqual(cfg.metrics, [other_metric])
        self.assertIs(cfg.sim, original_sim)
        self.assertIs(cfg.actions, original_actions)
        self.assertFalse(report["physicalParametersChanged"])
        with self.assertRaises(ValueError):
            configure_persistent_recorders(cfg)

    def test_real_torch_cached_inference_tensor_reset_needs_consistent_mode(self):
        import torch
        cache = inference_call(torch.zeros, (1, 7))
        self.assertTrue(torch.is_inference(cache))
        with self.assertRaisesRegex(RuntimeError, "outside InferenceMode"):
            cache[0] = torch.ones(7)
        def reset():
            self.assertTrue(torch.is_inference_mode_enabled())
            cache[0] = torch.ones(7)
        inference_call(reset)
        self.assertEqual(cache.tolist(), [[1] * 7])
        self.assertFalse(torch.is_inference_mode_enabled())

    def test_actual_native_chunking_state_can_reset_after_inference_action(self):
        import torch
        import importlib.util
        # Load the actual pinned pure-Torch module directly: importing its
        # package __init__ eagerly registers unrelated GPU scene assets and
        # requires a Kit app, which this no-GPU regression intentionally lacks.
        source = Path("/workspace/isaaclab_arena/policy/action_chunking.py")
        spec = importlib.util.spec_from_file_location("native_arena_chunking_regression", source)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        native = module.ActionChunkingState(1, 50, 50, 50, "cpu")
        action = inference_call(native.get_action, lambda: torch.ones((1, 50, 50)))
        self.assertEqual(tuple(action.shape), (1, 50))
        # Native get_action replaces this cache with a newly created inference
        # tensor, so worker.reset has the same issue as Isaac articulation reset.
        self.assertTrue(torch.is_inference(native.env_requires_new_chunk))
        with self.assertRaisesRegex(RuntimeError, "outside InferenceMode"):
            native.reset()
        inference_call(native.reset)
        action = inference_call(native.get_action, lambda: torch.full((1, 50, 50), 2.0))
        self.assertEqual(action.tolist(), [[2] * 50])
        inference_call(native.reset)

    def test_semantic_aliases_bind_actual_assets_and_do_not_create_goals(self):
        readiness = {"status": "passed", "environment": "galileo_g1_locomanip_pick_and_place", "assets": {
            "brown_box": {"primPath": "/World/envs/env_0/brown_box"},
            "blue_sorting_bin": {"primPath": "/World/envs/env_0/blue_sorting_bin"},
            "galileo_locomanip": {"enabledColliders": [SCENE_ROOT + "/TaskAssets/shelf/collider",
                                                       SCENE_ROOT + "/TaskAssets/table/collider"]}}}
        catalog = authored_scene_catalog(readiness, EXPECTED_TASK_DESCRIPTION, lambda _path: True)
        self.assertEqual(set(catalog["objects"]), {"brown_box", "blue_sorting_bin"})
        self.assertIn("蓝色筐", catalog["objects"]["blue_sorting_bin"]["aliases"])
        self.assertIn("blue basket", catalog["objects"]["blue_sorting_bin"]["aliases"])
        self.assertIn("table", catalog["objects"]["blue_sorting_bin"]["authoredSupportPrimPath"])
        self.assertFalse(catalog["provenance"]["detectorPrediction"])
        measured = {"capturedAtMs": 1234, "sequence": 10, "objects": {"brown_box": {"position": {"x": 1}},
                                                                    "blue_sorting_bin": {"position": {"z": -0.264}}}}
        bound = bind_measured_poses(catalog, measured)
        self.assertEqual(bound["objects"]["blue_sorting_bin"]["measuredPose"], measured["objects"]["blue_sorting_bin"])
        self.assertEqual(bound["objects"]["blue_sorting_bin"]["measuredAtMs"], 1234)
        self.assertNotIn("measuredPose", catalog["objects"]["blue_sorting_bin"])
        self.assertIn("Negative world z", catalog["coordinateCaveat"])
        self.assertIn("Unknown or genuinely ambiguous", catalog["aliasScope"])
        self.assertNotIn("goals", catalog)
        with self.assertRaises(ValueError):
            authored_scene_catalog(readiness, EXPECTED_TASK_DESCRIPTION, lambda path: not path.endswith("/table"))
        with self.assertRaises(ValueError):
            authored_scene_catalog(readiness, "Unrelated task", lambda _path: True)
        with self.assertRaises(ValueError):
            bind_measured_poses(catalog, {"capturedAtMs": 1, "sequence": 1, "objects": {}})


if __name__ == "__main__":
    unittest.main()
