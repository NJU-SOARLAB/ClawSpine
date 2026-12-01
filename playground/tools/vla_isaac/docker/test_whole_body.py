"""CPU-only contract/playback tests; no claimed simulator or task success."""
from copy import deepcopy
import json
from pathlib import Path
from types import SimpleNamespace
import tempfile
import time
import unittest
from unittest.mock import patch
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vla_isaac.whole_body import (WholeBodySegment, describe_whole_body, load_experiment_limits,
    DEFAULT_EXPERIMENT_LIMITS, resolve_experiment_limits, stopped_whole_body_measurement, validate_measured_targets, validate_whole_body_request, whole_body_fall_reason)
from vla_isaac.unified_transport import UnifiedState, validate_execute


UPPER_JOINT_NAMES = tuple(f"{side}_{joint}_joint" for side in ("left", "right") for joint in (
    "shoulder_pitch", "shoulder_roll", "shoulder_yaw", "elbow", "wrist_roll", "wrist_pitch", "wrist_yaw",
    "hand_index_0", "hand_index_1", "hand_middle_0", "hand_middle_1", "hand_thumb_0", "hand_thumb_1", "hand_thumb_2"))
NAMES = ["leg-" + str(index) for index in range(15)] + list(UPPER_JOINT_NAMES)


def description():
    return describe_whole_body(NAMES, [[-2.0, 2.0] for _ in NAMES], UPPER_JOINT_NAMES)


def request():
    return {"upperJointPositions": {"left_shoulder_pitch_joint": 0.4},
        "velocity": {"frame": "body", "vx": 0.1, "vy": 0.0, "wz": 0.0}, "durationMs": 1000}


def measured():
    return {name: {"position": 0.0, "velocity": 0.0} for name in NAMES}


def admission():
    return {"identity": {"robotId": "g1", "ownerId": "owner", "runId": "run", "sourceSessionId": "session",
        "episodeId": "episode", "physicalInvocationId": "physical"}, "coreReservationId": "core", "skill": "whole_body",
        "request": request(), "deadlineMs": int(time.time() * 1000) + 30000, "maxDurationMs": 30000,
        "maxSimSteps": 6000, "maxPolicyQueries": 0}


class WholeBodyTests(unittest.TestCase):
    def test_request_is_frozen_by_deep_copy(self):
        value = request()
        accepted = validate_whole_body_request(value)
        value["velocity"]["vx"] = 10
        self.assertEqual(accepted["velocity"]["vx"], 0.1)

    def test_controller_allows_only_actual_upper_group_not_leg_or_scene_joints(self):
        self.assertEqual(len(UPPER_JOINT_NAMES), 28)
        for name in ("waist_yaw_joint", "left_hip_pitch_joint", "/World/cupboard/hinge", "hinge"):
            value = request()
            value["upperJointPositions"] = {name: 0.1}
            self.assertEqual(validate_whole_body_request(value), value)
            with self.assertRaisesRegex(ValueError, "loaded WBC upper-body group"):
                validate_measured_targets(value, measured(), description())

    def test_no_hidden_root_scene_or_actuator_fields(self):
        for key in ("rootPose", "sceneJoints", "teleport", "actuatorEffort", "goal", "baseHeight"):
            value = request()
            value[key] = 0
            with self.assertRaises(ValueError):
                validate_whole_body_request(value)

    def test_duration_is_bounded_and_matches_fixed_control_ticks(self):
        for duration in (True, 0, -1, float("nan")):
            value = request()
            value["durationMs"] = duration
            with self.assertRaises(ValueError):
                validate_whole_body_request(value)
        for duration in (199, 201, 2001, 2020):
            value = request()
            value["durationMs"] = duration
            self.assertEqual(validate_whole_body_request(value)["durationMs"], duration)
            with self.assertRaises(ValueError):
                validate_measured_targets(value, measured(), description())
        for duration in (20, 200, 1000, 2000):
            value = request()
            value["durationMs"] = duration
            self.assertEqual(validate_whole_body_request(value)["durationMs"], duration)

    def test_nonfinite_or_boolean_joint_targets_rejected(self):
        for target in (True, "0", None, float("nan"), float("inf"), -float("inf")):
            value = request()
            value["upperJointPositions"]["left_shoulder_pitch_joint"] = target
            with self.assertRaises(ValueError):
                validate_whole_body_request(value)

    def test_velocity_uses_body_frame_and_translation_norm_not_independent_axes(self):
        for velocity in ({"frame": "world", "vx": 0, "vy": 0, "wz": 0},
                         {"frame": "body", "vx": float("nan"), "vy": 0, "wz": 0},
                         {"frame": "body", "vx": True, "vy": 0, "wz": 0}):
            value = request()
            value["velocity"] = velocity
            with self.assertRaises(ValueError):
                validate_whole_body_request(value)
        for velocity in ({"frame": "body", "vx": .2, "vy": .2, "wz": 0},
                         {"frame": "body", "vx": 0, "vy": 0, "wz": .401}):
            value = request()
            value["velocity"] = velocity
            self.assertEqual(validate_whole_body_request(value), value)
            with self.assertRaisesRegex(ValueError, "experiment limit"):
                validate_measured_targets(value, measured(), description())

    def test_limits_are_actual_and_mapping_is_verified(self):
        actual = describe_whole_body(NAMES, [[-.8, 1.2] for _ in NAMES], UPPER_JOINT_NAMES)
        self.assertEqual(actual["jointLimits"]["left_shoulder_pitch_joint"], {"lower": -.8, "upper": 1.2, "unit": "rad"})
        self.assertFalse(actual["vlaRequired"])
        reduced = describe_whole_body(NAMES, [[-.8, 1.2] for _ in NAMES], UPPER_JOINT_NAMES[:-1])
        self.assertEqual(reduced["jointNames"], list(UPPER_JOINT_NAMES[:-1]))
        for bad_group in ([], [*UPPER_JOINT_NAMES, "not-in-articulation"], [*UPPER_JOINT_NAMES, UPPER_JOINT_NAMES[0]]):
            with self.assertRaises(RuntimeError):
                describe_whole_body(NAMES, [[-2, 2] for _ in NAMES], bad_group)

    def test_measured_start_slew_bound_and_actual_limits_reject_not_clip(self):
        value = request()
        value["upperJointPositions"]["left_shoulder_pitch_joint"] = .6
        with self.assertRaisesRegex(ValueError, "configured joint interpolation speed"):
            validate_measured_targets(value, measured(), description())
        limits = description()
        limits["jointLimits"]["left_shoulder_pitch_joint"]["upper"] = .3
        with self.assertRaisesRegex(ValueError, "actual robot joint limits"):
            validate_measured_targets(request(), measured(), limits)
        with self.assertRaisesRegex(ValueError, "measured start"):
            validate_measured_targets(request(), {}, description())

    def test_linear_interpolation_preserves_all_omitted_joint_targets_and_leg_inputs(self):
        initial = [.12] * 43 + [99, 99, 99, .75, 0, 0, 0]
        playback = WholeBodySegment(request(), NAMES, initial, description())
        shoulder_index = NAMES.index("left_shoulder_pitch_joint")
        previous = initial[shoulder_index]
        for step in range(50):
            action = playback.next_action()
            self.assertAlmostEqual(action[shoulder_index], .12 + (.4 - .12) * (step + 1) / 50)
            self.assertLessEqual(abs(action[shoulder_index] - previous), .5 * .02 + 1e-9)
            previous = action[shoulder_index]
            self.assertEqual([value for index, value in enumerate(action[:43]) if index != shoulder_index], [.12] * 42)
            self.assertEqual(action[43:], [.1, 0, 0, .75, 0, 0, 0])
        self.assertTrue(playback.complete)
        with self.assertRaisesRegex(RuntimeError, "measured stop"):
            playback.next_action()
        self.assertEqual(initial[43:], [99, 99, 99, .75, 0, 0, 0])

    def test_empty_joint_map_allows_velocity_only_command(self):
        value = request()
        value["upperJointPositions"] = {}
        self.assertEqual(validate_whole_body_request(value)["upperJointPositions"], {})

    def test_query_budget_must_be_zero_and_only_whole_body_allows_zero(self):
        value = admission()
        self.assertEqual(validate_execute(value, "g1", int(time.time() * 1000))["maxPolicyQueries"], 0)
        value["maxPolicyQueries"] = 1
        with self.assertRaises(ValueError):
            validate_execute(value, "g1", int(time.time() * 1000))
        value.update(skill="navigate", request={"target": {"frame": "world", "x": 0, "y": 0, "yaw": 0}}, maxPolicyQueries=0)
        with self.assertRaises(ValueError):
            validate_execute(value, "g1", int(time.time() * 1000))

    def test_mode_capability_checked_before_admission_but_limits_belong_to_controller(self):
        with tempfile.TemporaryDirectory() as directory:
            state = UnifiedState("g1", "scene", "run", directory)
            try:
                state.description = {"skills": ["navigate", "manipulate"]}
                state.snapshot = {"joints": measured()}
                with self.assertRaisesRegex(ValueError, "control mode"):
                    state.execute(admission())
                self.assertIsNone(state.execution)
                state.description = {"skills": ["navigate", "whole_body"], "wholeBody": description()}
                bad = admission()
                bad["request"]["upperJointPositions"]["left_shoulder_pitch_joint"] = .7
                result = state.execute(bad)
                with self.assertRaisesRegex(ValueError, "configured joint interpolation speed"):
                    WholeBodySegment(bad["request"], NAMES, [0.0] * 43 + [0, 0, 0, .75, 0, 0, 0], description())
                self.assertEqual(result["wholeBodyControlSteps"], 0)
                self.assertEqual(result["policyQueriesCompleted"], 0)
                state.request_stop("whole-body-segment-complete", "stopped")
                state.finish_stopped({"stableDurationS": .5})
                self.assertFalse(state.drain({"identity": admission()["identity"]})["resourcesReleased"])
                self.assertTrue(state.drain({"identity": admission()["identity"]}, acknowledge=True)["resourcesReleased"])
            finally:
                state.events.close()
                state.audit.close()

    def test_experiment_configuration_can_override_or_remove_optional_limits(self):
        limits = resolve_experiment_limits({"maxJointSpeedRadps": 2, "maxTranslationMps": .6})
        self.assertEqual(limits, {**DEFAULT_EXPERIMENT_LIMITS, "maxJointSpeedRadps": 2, "maxTranslationMps": .6})
        disabled = {name: None for name in limits}
        actual = describe_whole_body(NAMES, [[-2, 2] for _ in NAMES], UPPER_JOINT_NAMES, disabled)
        value = request()
        value.update(upperJointPositions={"left_shoulder_pitch_joint": 1.9}, durationMs=10000,
            velocity={"frame": "body", "vx": 2, "vy": 2, "wz": 3})
        self.assertEqual(validate_measured_targets(value, measured(), actual), value)
        self.assertIsNone(actual["durationMaxMs"])
        value["upperJointPositions"]["left_shoulder_pitch_joint"] = 3
        with self.assertRaisesRegex(ValueError, "actual robot joint limits"):
            validate_measured_targets(value, measured(), actual)
        for invalid in ({"typo": 1}, {"maxTranslationMps": -1}, {"maxJointSpeedRadps": True}, {"maxYawRateRadps": float("inf")}):
            with self.assertRaises(ValueError):
                resolve_experiment_limits(invalid)

    def test_optional_json_config_defaults_and_load(self):
        self.assertEqual(load_experiment_limits()["maxDurationMs"], 2000)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "whole-body.json"
            path.write_text(json.dumps({"maxJointSpeedRadps": None, "maxDurationMs": 4000}))
            value = load_experiment_limits(path)
            self.assertIsNone(value["maxJointSpeedRadps"])
            self.assertEqual(value["maxDurationMs"], 4000)

    def test_measured_stop_residual_is_not_semantic_success(self):
        actual = measured()
        actual["left_shoulder_pitch_joint"]["position"] = .35
        result = stopped_whole_body_measurement(request(), actual)
        self.assertAlmostEqual(result["jointPositionErrorsRad"]["left_shoulder_pitch_joint"], -.05)
        self.assertFalse(result["semanticTaskSuccessClaimed"])

    def test_posture_wire_shape_and_no_fictional_controller_range(self):
        value = {**request(), "bodyPosture": {"pelvisHeightM": .35, "torsoOrientationRpy": {"roll": .1, "pitch": -.2, "yaw": .3}}}
        self.assertEqual(validate_whole_body_request(value), value)
        capability = description()["bodyPosture"]
        self.assertEqual(capability["controller"], "homie_v2")
        self.assertIsNone(capability["validatedReachabilityRange"])
        for posture in ({}, [], {"pelvisHeightM": True}, {"pelvisHeightM": 0}, {"pelvisHeightM": float("nan")},
                {"teleport": True}, {"torsoOrientationRpy": {"roll": 0, "pitch": 0}}, {"torsoOrientationRpy": {"roll": 0, "pitch": 0, "yaw": float("inf")}}):
            with self.assertRaisesRegex(ValueError, "bodyPosture"):
                validate_whole_body_request({**request(), "bodyPosture": posture})

    def test_direct_crouch_interpolates_policy_reference_and_preserves_omissions(self):
        value = {**request(), "upperJointPositions": {}, "bodyPosture": {"pelvisHeightM": .55, "torsoOrientationRpy": {"roll": .1, "pitch": .2, "yaw": 0}}}
        initial = [.12] * 43 + [0, 0, 0, .75, 0, 0, 0]
        segment = WholeBodySegment(value, NAMES, initial, description())
        for step in range(50):
            action = segment.next_action()
            self.assertAlmostEqual(action[46], .75 - .2 * (step + 1) / 50)
            self.assertAlmostEqual(action[48], .2 * (step + 1) / 50)
            self.assertEqual(action[:43], initial[:43])
        follow = WholeBodySegment({**request(), "upperJointPositions": {}}, NAMES, action, description())
        self.assertEqual(follow.next_action()[46:50], action[46:50])
        with self.assertRaisesRegex(ValueError, "posture exceeds"):
            WholeBodySegment({**value, "bodyPosture": {"pelvisHeightM": .2}}, NAMES, initial, description())
        unlimited = description()
        unlimited["experimentLimits"]["maxPelvisSpeedMps"] = None
        self.assertIsInstance(WholeBodySegment({**value, "bodyPosture": {"pelvisHeightM": .2}}, NAMES, initial, unlimited), WholeBodySegment)

    def test_upright_crouch_is_not_a_fall_and_tilt_guard_is_configurable(self):
        for height in (.7, .44, .3, .2):
            self.assertIsNone(whole_body_fall_reason(height, [1, 0, 0, 0], DEFAULT_EXPERIMENT_LIMITS))
        self.assertEqual(whole_body_fall_reason(.3, [.70710678, .70710678, 0, 0], DEFAULT_EXPERIMENT_LIMITS), "robot-base-tilt-limit")
        self.assertIsNone(whole_body_fall_reason(.3, [.70710678, .70710678, 0, 0], {**DEFAULT_EXPERIMENT_LIMITS, "maxBaseTiltRad": None}))

    def test_backend_loop_ends_segment_without_llm_and_never_constructs_vla(self):
        self.assert_backend_loop(False)

    def test_backend_loop_runs_registered_python_each_tick_without_vla(self):
        self.assert_backend_loop(True)

    def test_applied_targets_survive_navigation_and_omitted_joint_segment(self):
        self.assert_backend_loop(False, continuation=True)

    def test_applied_targets_survive_navigation_and_registered_reflex_start(self):
        self.assert_backend_loop(True, continuation=True)

    def test_cancel_rejects_pending_segment_action_and_clears_retained_target(self):
        self.assert_backend_loop(False, continuation=True, cancel_pending=True)

    def test_cancel_during_completion_drain_switches_to_fixed_measured_hold(self):
        self.assert_backend_loop(False, cancel_drain=True)

    def test_crouch_posture_survives_normal_completion_navigation_and_partial_segment(self):
        self.assert_backend_loop(False, continuation=True, posture=True)

    def test_crouch_cancellation_does_not_command_unsolicited_stand_up(self):
        self.assert_backend_loop(False, cancel_drain=True, posture=True)

    def assert_backend_loop(self, registered, continuation=False, cancel_pending=False, cancel_drain=False, posture=False):
        """Exercise the real loop against a CPU tensor fake, not a physics test."""
        try:
            import torch
        except ImportError:
            self.skipTest("CPU Torch unavailable; no simulated physical-success claim")
        import serve_unified_scene as backend

        with tempfile.TemporaryDirectory() as directory:
            scene_file = Path(directory) / "scene.usd"
            scene_file.write_text("mock-only-not-a-real-USD-scene")
            state = UnifiedState("g1", "scene", "run", directory, clock=lambda: 100.0)
            if registered:
                (Path(directory) / "module.py").write_text('def step(observation, elapsed_s, parameters):\n    return {"upperJointPositions": {"left_shoulder_pitch_joint": .4}, "velocity": {"frame": "body", "vx": .1, "vy": 0, "wz": 0}}\n')
                state.enable_reflexes(directory)
                state.register_reflex({"name": "cpu_test", "sourcePath": "module.py"})
            records, groups = [], {}
            robot = SimpleNamespace(joint_names=NAMES, data=SimpleNamespace(joint_pos=torch.zeros((1, 43)),
                root_pos_w=torch.tensor([[0.0, 0.0, 0.75]]), root_quat_w=torch.tensor([[1., 0., 0., 0.]]),
                soft_joint_pos_limits=torch.tensor([[[-2.0, 2.0]] * 43])))
            term = SimpleNamespace(action_dim=50, wbc_g1_joints_order=dict(zip(NAMES, range(43))),
                robot_model=SimpleNamespace(get_joint_group_indices=lambda _name: range(15, 43)))
            base = SimpleNamespace(scene={"robot": robot, "third_person_cam": SimpleNamespace(set_world_poses_from_view=lambda *_a: None)},
                action_manager=SimpleNamespace(get_term=lambda _name: term), step_dt=.02, device="cpu",
                sim=SimpleNamespace(render=lambda: None),
                clawspine_camera_config={},
                clawspine_scene_metadata={"sourceIdentity": {}, "backgroundUsd": str(scene_file)})
            recorders = []

            class FakeRecorder:
                def __init__(self, *_args):
                    self.sequence, self.last_camera, self.quiet_since = 0, 0, None
                    self.control_source = "authoring-hold"
                    recorders.append(self)
                    self.capture_measurements()

                def cameras(self):
                    pass

                def capture_measurements(self):
                    state.audit_snapshot = {"measurements": {"linearSpeedMps": 0.0}, "sceneJoints": {}}
                    state.snapshot = {"joints": {name: {"position": float(robot.data.joint_pos[0, index]), "velocity": 0.0}
                        for index, name in enumerate(NAMES)}}

            class FakeEnv:
                unwrapped = base
                holds = 0
                last_hold_mode = None
                closed = False

                def reset(self, **_kwargs):
                    return {}, {}

                def step(self, action):
                    recorder = recorders[0]
                    recorder.sequence += 4
                    # Contact/tracking lag: requested .4 rad is measured .1 rad.
                    # Resetting the position target to measurement loses preload.
                    robot.data.joint_pos[:] = action[:, :43] * .25
                    if state.execution is not None:
                        records.append((recorder.control_source, action[0].tolist()))
                        groups.setdefault(state.execution["identity"]["episodeId"], []).append(records[-1])
                        state.execution["physicsSteps"] += 4
                        if state.execution["status"] == "stopping":
                            if self.last_hold_mode != recorder.control_source:
                                self.holds = 0
                                self.last_hold_mode = recorder.control_source
                            self.holds += 1
                            if cancel_drain and recorder.control_source == "commanded-upper-hold":
                                state.request_stop("cpu-test-owner-cancel")
                            if self.holds == 25:
                                state.finish_stopped({"stableDurationS": .5})
                    recorder.capture_measurements()
                    return {}, 0, False, False, {}

                def close(self):
                    self.closed = True

            class FakeApp:
                stage = 0

                def is_running(self):
                    if state.execution is None:
                        value = admission()
                        if posture:
                            value["request"]["bodyPosture"] = {"pelvisHeightM": .55}
                        if registered:
                            value["request"] = {"reflex": {"name": "cpu_test"}, "durationMs": 1000}
                        state.execute(value)
                    elif continuation and state.execution["status"] in backend.TERMINAL and self.stage < 2:
                        state.drain({"identity": state.execution["identity"]}, acknowledge=True)
                        self.stage += 1
                        env.holds = 0
                        value = admission()
                        value["identity"]["episodeId"] = "next-" + str(self.stage)
                        if self.stage == 1:
                            value.update(skill="navigate", request={"target": {"frame": "world", "x": 1., "y": 0., "yaw": 0.}}, maxPolicyQueries=1)
                        elif registered:
                            # This module omits every joint; its initial command
                            # must inherit the prior applied upper setpoints.
                            (Path(directory) / "omitted.py").write_text('def step(observation, elapsed_s, parameters):\n    return {"upperJointPositions": {}, "velocity": {"frame": "body", "vx": 0, "vy": 0, "wz": 0}}\n')
                            state.register_reflex({"name": "omitted", "sourcePath": "omitted.py"})
                            value["request"] = {"reflex": {"name": "omitted"}, "durationMs": 1000}
                        else:
                            value["request"]["upperJointPositions"] = {}
                        state.execute(value)
                    return state.execution["status"] not in backend.TERMINAL

            def obstruction(*_args):
                if cancel_pending and state.execution["identity"]["episodeId"] == "next-2":
                    # Simulates a cancellation after next_action(), before the
                    # final authority check. This action must never be applied.
                    state.request_stop("cpu-test-owner-cancel")
                return False

            def navigation(*_args):
                return [.1, 0., 0.], state.execution["navigationControlSteps"] >= 3

            env = FakeEnv()
            args = SimpleNamespace(control_mode="whole_body", seed=42, spawn="0,0,0,0", observer_eye="0,-3,2",
                observer_target="0,0,.8", scene_id="scene", scene_usd=str(scene_file), no_policy=False, render_gpu=0)
            try:
                with patch.dict(sys.modules, {"carb": SimpleNamespace(settings=SimpleNamespace(get_settings=lambda: {}))}), \
                     patch.object(backend, "make_environment", return_value=env), \
                     patch.object(backend, "SceneMeasurements", return_value=SimpleNamespace(robot_model={})), \
                     patch.object(backend, "Recorder", FakeRecorder), \
                     patch.object(backend, "translation_obstructed", side_effect=obstruction), \
                     patch.object(backend, "navigation_command", side_effect=navigation), \
                     patch.object(backend, "NativePolicy", side_effect=AssertionError("VLA must not be constructed")):
                    backend.run(args, state, FakeApp(), None)
                first = groups["episode"]
                self.assertEqual(len(first), 76 if cancel_drain else 75)
                source = "registered-low-reflex-homie-v2" if registered else "whole-body-joint-velocity-homie-v2"
                self.assertEqual([kind for kind, _action in first[:50]], [source] * 50)
                self.assertEqual([source for source, _action in first[50:]],
                    ["commanded-upper-hold"] + ["measured-hold"] * 25 if cancel_drain else ["commanded-upper-hold"] * 25)
                self.assertEqual(first[49][1][43:46], [float(torch.tensor(.1)), 0, 0])
                self.assertEqual(first[50][1][43:46], [0, 0, 0])
                self.assertEqual(first[49][1][:43], first[50][1][:43])
                held_height = float(torch.tensor(.55 if posture else .75))
                self.assertEqual(first[49][1][46], held_height)
                self.assertEqual(first[50][1][46], held_height)
                arm_index = NAMES.index("left_shoulder_pitch_joint")
                self.assertAlmostEqual(first[-1][1][arm_index], .1 if cancel_drain else .4, places=6)
                if cancel_drain:
                    for source, action in first[51:]:
                        self.assertEqual(source, "measured-hold")
                        self.assertAlmostEqual(action[arm_index], .1, places=6)
                        self.assertEqual(action[43:], [0., 0., 0., held_height, 0., 0., 0.])
                if continuation:
                    self.assertEqual(len(groups["next-1"]), 28)
                    for _source, action in groups["next-1"]:
                        self.assertAlmostEqual(action[arm_index], .4, places=6)
                        self.assertEqual(action[46:], [held_height, 0., 0., 0.])
                    if cancel_pending:
                        self.assertEqual(len(groups["next-2"]), 25)
                        for source, action in groups["next-2"]:
                            self.assertEqual(source, "measured-hold")
                            self.assertAlmostEqual(action[arm_index], .1, places=6)
                            self.assertEqual(action[43:], [0., 0., 0., held_height, 0., 0., 0.])
                    else:
                        self.assertEqual(len(groups["next-2"]), 75)
                        for _source, action in groups["next-2"]:
                            self.assertAlmostEqual(action[arm_index], .4, places=6)
                            self.assertEqual(action[46], held_height)
                result = state.status()
                self.assertEqual(result["reason"], "cpu-test-owner-cancel" if cancel_pending or cancel_drain else "whole-body-segment-complete")
                self.assertEqual(result["holdMode"], "measured-hold" if cancel_pending or cancel_drain else "commanded-upper-hold")
                if not cancel_pending:
                    self.assertEqual(result["wholeBodyControlSteps"], 50)
                if registered:
                    self.assertEqual(result["lowReflexTicks"], 50)
                self.assertEqual(result["policyQueriesAttempted"], 0)
                self.assertEqual(result["nativeControlSteps"], 0)
                self.assertFalse(state.description["nativeVlaClientInstantiated"])
                self.assertFalse(result["resourcesReleased"])
                self.assertTrue(env.closed)
            finally:
                state.events.close()
                state.audit.close()


if __name__ == "__main__":
    unittest.main()
