"""Pure contract tests; no claimed robot/task success."""
from copy import deepcopy
from pathlib import Path
import tempfile
import time
import unittest
import sys
from urllib.request import Request, urlopen
from urllib.error import HTTPError
import json
import math
import hashlib

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vla_isaac.unified_transport import PROTOCOL, UnifiedState, validate_execute, start_http
from serve_unified_scene import navigation_command, navigation_stop_measurement, navigation_stop_outcome, world_translation_direction, load_navigation_config


def command(now=None):
    now = int(time.time() * 1000) if now is None else now
    return {"identity": {"robotId": "g1", "ownerId": "owner", "runId": "run", "sourceSessionId": "session", "episodeId": "episode", "physicalInvocationId": "physical"},
        "coreReservationId": "core", "skill": "navigate", "request": {"target": {"frame": "world", "x": 1, "y": 0, "yaw": 0}},
        "deadlineMs": now + 30000, "maxDurationMs": 30000, "maxSimSteps": 6000, "maxPolicyQueries": 20}


class UnifiedContracts(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.now = 100.0
        self.state = UnifiedState("g1", "scene", "run", self.tmp.name, clock=lambda: self.now)
        self.state.description, self.state.snapshot = {}, {}

    def tearDown(self):
        self.state.events.close()
        self.state.audit.close()
        self.tmp.cleanup()

    def test_scene_neutral_navigation(self):
        self.assertEqual(validate_execute(command(0), "g1", 0)["skill"], "navigate")
        nav, done = navigation_command([0, 0, .75], [1, 0, 0, 0], {"x": 1, "y": 0, "yaw": 0})
        self.assertEqual(nav, [.25, 0, 0])
        self.assertFalse(done)

    def test_navigation_near_target_does_not_enter_native_stand_deadzone(self):
        command, arrived = navigation_command([.95, 0, .75], [1, 0, 0, 0], {"x": 1, "y": 0, "yaw": 0})
        self.assertFalse(arrived)
        self.assertGreaterEqual(command[0], .06)
        self.assertLessEqual(command[0], .25)

    def test_navigation_requests_stop_inside_strict_approach_threshold(self):
        command, arrived = navigation_command([.98, 0, .75], [1, 0, 0, 0], {"x": 1, "y": 0, "yaw": 0})
        self.assertTrue(arrived)
        self.assertEqual(command, [0, 0, 0])

    def test_navigation_requires_heading_not_only_distance(self):
        _command, arrived = navigation_command([1, 0, .75], [1, 0, 0, 0], {"x": 1, "y": 0, "yaw": .2})
        self.assertFalse(arrived)

    def test_navigation_tiny_lateral_error_does_not_request_half_turn(self):
        command, arrived = navigation_command([1, .04, .75], [1, 0, 0, 0], {"x": 1, "y": 0, "yaw": 0})
        self.assertFalse(arrived)
        for actual, expected in zip(command, [0, -.06, 0]):
            self.assertAlmostEqual(actual, expected)

    def test_navigation_overshoot_requests_bounded_backward_correction(self):
        command, arrived = navigation_command([1.04, 0, .75], [1, 0, 0, 0], {"x": 1, "y": 0, "yaw": 0})
        self.assertFalse(arrived)
        self.assertEqual(command, [-.06, 0, 0])

    def test_collision_rays_follow_lateral_and_reverse_velocity(self):
        self.assertEqual(world_translation_direction(0, .06, 0), (0, 1, 0))
        self.assertEqual(world_translation_direction(-.06, 0, 0), (-1, 0, 0))
        self.assertIsNone(world_translation_direction(0, 0, 0))

    def test_navigation_stopped_drift_outside_tolerance_is_not_convergence(self):
        measurement = navigation_stop_measurement([.88, 0, .75], [1, 0, 0, 0], {"frame": "world", "x": 1, "y": 0, "yaw": 0})
        self.assertFalse(measurement["converged"])
        self.assertAlmostEqual(measurement["positionErrorM"], .12)
        self.assertEqual(measurement["positionToleranceM"], .05)

    def test_navigation_stopped_pose_reports_actual_residual(self):
        measurement = navigation_stop_measurement([.98, .01, .75], [1, 0, 0, 0], {"frame": "world", "x": 1, "y": 0, "yaw": 0})
        self.assertTrue(measurement["converged"])
        self.assertAlmostEqual(measurement["positionErrorM"], .0005 ** .5)

    def test_navigation_drift_returns_failed_not_active_or_converged(self):
        self.assertEqual(navigation_stop_outcome("navigation-pose-reached", "stopped", {"converged": False}),
            ("navigation-stopped-outside-tolerance", "failed"))

    def test_navigation_budget_failure_keeps_actual_cause(self):
        self.assertEqual(navigation_stop_outcome("wall-budget-exhausted", "stopped", {"converged": False}),
            ("wall-budget-exhausted", "failed"))

    def test_navigation_cancel_is_not_upgraded_even_if_pose_converged(self):
        self.assertEqual(navigation_stop_outcome("owner-cancel", "cancelled", {"converged": True}),
            ("owner-cancel", "cancelled"))

    def practical_navigation(self):
        path = Path(self.tmp.name) / "navigation.json"
        values = {"minWalkSpeedMps": .20, "stopDistanceM": .10, "stopHeadingRad": .20,
                  "positionToleranceM": .20, "headingToleranceRad": .35}
        path.write_text(json.dumps(values))
        config, identity = load_navigation_config(path)
        self.assertEqual(identity["sha256"], hashlib.sha256(path.read_bytes()).hexdigest())
        return config

    def test_practical_navigation_stops_without_centimetre_or_fine_heading_chasing(self):
        config = self.practical_navigation()
        target = {"frame": "world", "x": 1, "y": 0, "yaw": .15}
        _, arrived = navigation_command([.91, 0, .75], [1, 0, 0, 0], target, config)
        self.assertTrue(arrived)
        self.assertFalse(navigation_command([.91, 0, .75], [1, 0, 0, 0], target)[1])
        measured = navigation_stop_measurement([.85, 0, .75], [1, 0, 0, 0], {**target, "yaw": .30}, config)
        self.assertTrue(measured["converged"])
        self.assertAlmostEqual(measured["positionErrorM"], .15)
        self.assertAlmostEqual(measured["headingErrorRad"], .30)
        self.assertEqual(navigation_stop_outcome("navigation-pose-reached", "stopped", measured),
                         ("navigation-pose-reached", "stopped"))
        self.assertFalse(navigation_stop_measurement([.79, 0, .75], [1, 0, 0, 0], target, config)["converged"])
        self.assertFalse(navigation_stop_measurement([1, 0, .75], [1, 0, 0, 0], {**target, "yaw": .36}, config)["converged"])

    def test_practical_speed_is_local_navigation_only_and_remains_capped(self):
        config = self.practical_navigation()
        target = {"x": 1, "y": 0, "yaw": 0}
        self.assertEqual(navigation_command([.85, 0, .75], [1, 0, 0, 0], target, config)[0], [.20, 0, 0])
        self.assertEqual(navigation_command([0, 0, .75], [1, 0, 0, 0], target, config)[0], [.25, 0, 0])

    def test_practical_tolerance_never_resurrects_cancel_timeout_or_obstacle_and_release_stays_explicit(self):
        config = self.practical_navigation()
        measured = navigation_stop_measurement([.9, 0, .75], [1, 0, 0, 0], {"x": 1, "y": 0, "yaw": .15}, config)
        for reason, outcome in [("owner-cancel", "cancelled"), ("wall-budget-exhausted", "failed"), ("navigation-obstacle", "failed")]:
            self.assertEqual(navigation_stop_outcome(reason, outcome, measured), (reason, outcome))
        self.state.execute(command())
        self.state.request_stop("owner-cancel", "cancelled")
        self.state.finish_stopped({"stableDurationS": .505, "navigation": measured})
        receipt = self.state.drain({"identity": command()["identity"]})
        self.assertEqual(receipt["outcome"], "cancelled")
        self.assertFalse(receipt["resourcesReleased"])
        self.assertTrue(self.state.drain({"identity": command()["identity"]}, acknowledge=True)["resourcesReleased"])

    def test_navigation_configuration_fails_closed_and_defaults_are_backward_compatible(self):
        defaults, identity = load_navigation_config()
        self.assertEqual(defaults, {"minWalkSpeedMps": .06, "stopDistanceM": .025, "stopHeadingRad": .07,
                                    "positionToleranceM": .05, "headingToleranceRad": .12})
        self.assertEqual(identity, {"source": "legacy-defaults", "sha256": None})
        path = Path(self.tmp.name) / "invalid-navigation.json"
        for patch in [{"minWalkSpeedMps": .26}, {"stopDistanceM": .06}, {"stopHeadingRad": .13},
                      {"positionToleranceM": math.nan}, {"headingToleranceRad": math.inf},
                      {"headingToleranceRad": math.pi + .01}, {"minWalkSpeedMps": True},
                      {"minWalkSpeedMps": "0.2"}, {"positionToleranceM": 0}, {"goal": "private"}, []]:
            path.write_text(json.dumps(patch))
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                load_navigation_config(path)

    def test_actor_cannot_write_joint_or_scene_pose(self):
        for key in ("jointPositions", "rootPose", "scene", "goalPredicates", "taskId"):
            payload = command(0)
            payload[key] = {}
            with self.assertRaises(ValueError):
                validate_execute(payload, "g1", 0)

    def test_freeform_manipulation_not_goal_catalog(self):
        payload = command(0)
        payload.update(skill="manipulate", request={"intent": "Open the nearest cupboard and inspect it.", "objectId": "actual-observed-ref"})
        self.assertEqual(validate_execute(payload, "g1", 0)["request"], payload["request"])

    def test_unknown_nested_field_denied(self):
        payload = command(0)
        payload["request"]["target"]["joint"] = 1
        with self.assertRaises(ValueError):
            validate_execute(payload, "g1", 0)

    def test_watchdog_exact_one_second_and_terminal_drain(self):
        self.state.execute(command())
        self.now += 1.001
        self.state.tick()
        self.assertEqual(self.state.status()["reason"], "owner-heartbeat-expired")
        with self.assertRaises(RuntimeError):
            self.state.drain({"identity": command()["identity"]})
        self.state.finish_stopped({"stableDurationS": .5})
        receipt = self.state.drain({"identity": command()["identity"]})
        self.assertEqual(receipt["outcome"], "failed")
        self.assertFalse(receipt["resourcesReleased"])
        self.assertTrue(self.state.drain({"identity": command()["identity"]}, acknowledge=True)["resourcesReleased"])

    def test_identity_replay_and_owner_mismatch(self):
        self.state.execute(command())
        self.state.request_stop("cancel")
        self.state.finish_stopped({})
        self.state.drain({"identity": command()["identity"]}, acknowledge=True)
        with self.assertRaises(ValueError):
            self.state.execute(command())
        other = deepcopy(command()["identity"])
        other["ownerId"] = "foreign"
        with self.assertRaises(ValueError):
            self.state.drain({"identity": other})

    def test_heartbeat_after_stop_does_not_restore_authority(self):
        self.state.execute(command())
        self.state.request_stop("cancel")
        result = self.state.control({"protocol": PROTOCOL, "identity": command()["identity"], "sequence": 0, "command": "heartbeat"})
        self.assertEqual(result["status"], "stopping")

    def test_cancel_escalates_normal_completion_drain_and_cannot_be_downgraded(self):
        self.state.execute(command())
        self.state.request_stop("navigation-pose-reached", "stopped", "commanded-upper-hold")
        result = self.state.control({"protocol": PROTOCOL, "identity": command()["identity"], "sequence": 0, "command": "cancel"})
        self.assertEqual(result["holdMode"], "measured-hold")
        self.assertEqual(result["reason"], "owner-cancel")
        self.state.request_stop("late-completion", "stopped", "commanded-upper-hold")
        self.state.finish_stopped({"holdMode": "measured-hold", "stableDurationS": .5})
        self.assertEqual(self.state.status()["status"], "cancelled")

    def test_owner_loss_escalates_normal_completion_drain(self):
        self.state.execute(command())
        self.state.request_stop("navigation-pose-reached", "stopped", "commanded-upper-hold")
        self.now += 1.001
        self.state.tick()
        self.assertEqual(self.state.status()["holdMode"], "measured-hold")
        self.assertEqual(self.state.status()["reason"], "owner-heartbeat-expired")

    def test_deadlines_finite_and_bounded(self):
        for value in (float("nan"), float("inf"), -1, 9999999999):
            payload = command(0)
            payload["deadlineMs"] = value
            with self.assertRaises(ValueError):
                validate_execute(payload, "g1", 0)

    def test_old_core_must_be_acknowledged_before_next_command(self):
        self.state.execute(command())
        self.state.request_stop("done", "stopped")
        self.state.finish_stopped({})
        second = command()
        second["identity"]["episodeId"] = "second"
        with self.assertRaises(RuntimeError):
            self.state.execute(second)
        self.state.drain({"identity": command()["identity"]}, acknowledge=True)
        self.assertEqual(self.state.execute(second)["status"], "active")

    def test_no_task_or_semantic_result_in_description_contract(self):
        status = self.state.execute(command())
        for key in ("goalAchieved", "taskSuccess", "taskId", "predicate", "referencePlan"):
            self.assertNotIn(key, status)
        self.assertEqual(status["state"], status["status"])

    def test_stream_age_uses_actual_monotonic_capture(self):
        self.state.frames["rgb"] = ({"clock": self.state.measured_clock(), "capturedAtMs": 123, "sequence": 1}, b"pixels")
        self.assertEqual(self.state.stream_health()[0]["ageMs"], 0)
        self.now += 2.1
        health = self.state.stream_health()[0]
        self.assertEqual(health["ageMs"], 2100)
        self.assertFalse(health["healthy"])


class UnifiedHttp(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.state = UnifiedState("g1", "scene", "run", self.tmp.name)
        self.actor, self.admin = "a" * 64, "b" * 64
        actor_file, admin_file = Path(self.tmp.name) / "actor.token", Path(self.tmp.name) / "admin.token"
        actor_file.write_text(self.actor)
        admin_file.write_text(self.admin)
        self.state.description = {"protocol": PROTOCOL}
        self.state.snapshot = {"sequence": 1}
        self.state.audit_snapshot = {"private": "audit"}
        self.server = start_http(self.state, actor_file, admin_file, 0)
        self.url = "http://127.0.0.1:" + str(self.server.server_port)

    def tearDown(self):
        self.state.closed.set()
        self.server.shutdown()
        self.server.server_close()
        self.state.events.close()
        self.state.audit.close()
        self.tmp.cleanup()

    def request(self, path, token, body=None):
        return urlopen(Request(self.url + path, headers={"Authorization": "Bearer " + token},
            data=json.dumps(body).encode() if body is not None else None), timeout=2)

    def test_actor_cannot_read_private_audit(self):
        with self.assertRaises(HTTPError) as error:
            self.request("/v1/audit-snapshot", self.actor)
        self.assertEqual(error.exception.code, 401)
        with self.request("/v1/audit-snapshot", self.admin) as response:
            self.assertEqual(json.load(response), {"private": "audit"})

    def test_admin_not_actor_and_scene_reset_not_exposed(self):
        with self.assertRaises(HTTPError) as error:
            self.request("/v1/execute", self.admin, command())
        self.assertEqual(error.exception.code, 401)
        for path in ("/v1/reset", "/v1/set-scene-joints", "/v1/set-root-pose"):
            with self.assertRaises(HTTPError) as error:
                self.request(path, self.actor, {})
            self.assertEqual(error.exception.code, 404)

    def test_actual_frame_bytes_and_clock_headers_unchanged(self):
        metadata = {"frameId": "frame", "sequence": 2, "simTimeS": .02, "capturedAtMs": 123,
            "width": 1, "height": 1, "encoding": "32FC1", "clock": self.state.measured_clock(), "episodeId": "episode"}
        self.state.frames["depth"] = (metadata, b"\x00\x00\x80\x3f")
        with self.request("/v1/frame?kind=depth", self.actor) as response:
            self.assertEqual(response.read(), b"\x00\x00\x80\x3f")
            self.assertEqual(response.headers["X-Frame-Encoding"], "32FC1")
            self.assertEqual(response.headers["X-Frame-Episode-Id"], "episode")
            self.assertEqual(response.headers["X-Frame-Captured-Monotonic-Ms"], str(metadata["clock"]["capturedMonotonicMs"]))

    def test_settings_are_human_owned_not_actor_self_granted(self):
        with self.assertRaises(HTTPError) as error:
            self.request("/v1/settings", self.actor, {"privilegedInfo": True})
        self.assertEqual(error.exception.code, 401)
        with self.request("/v1/settings", self.admin, {"asyncSimulation": True}) as response:
            self.assertTrue(json.load(response)["settings"]["asyncSimulation"])
        with self.request("/v1/settings", self.actor) as response:
            self.assertFalse(json.load(response)["settings"]["privilegedInfo"])

    def test_pointcloud_reports_not_ready_then_measured_points_and_disabled_depth(self):
        with self.assertRaises(HTTPError) as error:
            self.request("/v1/pointcloud", self.actor)
        self.assertEqual(error.exception.code, 503)
        self.state.pointcloud = {"frame": "world", "points": [[0, 0, 1]], "source": "measured-distance_to_image_plane"}
        with self.request("/v1/pointcloud", self.actor) as response:
            self.assertEqual(json.load(response), self.state.pointcloud)
        self.state.update_settings({"observations": {"depth": False}})
        with self.assertRaises(HTTPError) as error:
            self.request("/v1/pointcloud", self.actor)
        self.assertEqual(error.exception.code, 403)
        self.state.update_settings({"privilegedInfo": True})
        with self.request("/v1/pointcloud", self.actor) as response:
            self.assertEqual(response.status, 200)

    def test_depth_exports_measured_intrinsics_and_ros_camera_pose(self):
        metadata = {"frameId": "frame", "sequence": 2, "simTimeS": .02, "capturedAtMs": 123,
            "width": 1, "height": 1, "encoding": "32FC1", "clock": self.state.measured_clock(),
            "intrinsics": {"fx": 1, "fy": 1, "cx": 0, "cy": 0, "width": 1, "height": 1},
            "cameraPose": {"convention": "ros-optical", "frame": "world", "position": {"x": 1, "y": 2, "z": 3},
                "orientation": {"x": 0, "y": 0, "z": 0, "w": 1}}}
        self.state.frames["depth"] = (metadata, b"\x00\x00\x80\x3f")
        with self.request("/v1/frame?kind=depth", self.actor) as response:
            self.assertEqual(json.loads(response.headers["X-Frame-Intrinsics"]), metadata["intrinsics"])
            self.assertEqual(json.loads(response.headers["X-Frame-Camera-Pose"]), metadata["cameraPose"])

    def test_stereo_selectors_distinguish_eyes_and_honor_sensor_permission(self):
        metadata = {"frameId": "frame", "sequence": 2, "simTimeS": .02, "capturedAtMs": 123,
            "width": 1920, "height": 1080, "encoding": "png", "clock": self.state.measured_clock(),
            "eye": "right", "sensorId": "robot_right_cam", "resolution": "full", "stereoBaselineM": .065}
        self.state.frames["rgb:right:full"] = (metadata, b"right camera fixture")
        with self.request("/v1/frame?kind=rgb&eye=right&resolution=full", self.actor) as response:
            self.assertEqual(response.read(), b"right camera fixture")
            self.assertEqual(response.headers["X-Frame-Eye"], "right")
            self.assertEqual(response.headers["X-Frame-Stereo-Baseline-M"], "0.065")
        with self.assertRaises(HTTPError) as error:
            self.request("/v1/frame?kind=rgb&eye=center", self.actor)
        self.assertEqual(error.exception.code, 400)
        self.state.update_settings({"observations": {"rgb": False}})
        with self.assertRaises(HTTPError) as error:
            self.request("/v1/frame?kind=rgb&eye=right&resolution=full", self.actor)
        self.assertEqual(error.exception.code, 403)


if __name__ == "__main__":
    unittest.main()
