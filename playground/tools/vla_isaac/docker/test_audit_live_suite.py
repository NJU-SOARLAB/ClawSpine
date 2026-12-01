"""Synthetic audit-fixture tests, never counted as real simulator acceptance."""
from dataclasses import asdict
import json
from pathlib import Path
import tempfile
import unittest

from PIL import Image

from audit_live_suite import audit_suite, replay_case
from serve_arena import POLICY, WEIGHT_DIGESTS
from vla_isaac.evidence import ManipulationWitness, Sample
from vla_isaac.protocol import EpisodeIdentity, RECEIPT_PROTOCOL, stable_manipulation_session_id
from vla_isaac.release_transition import NativeReleaseStopReadiness, STAGED_STOP_VERSION


class IndependentAuditTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.directory = self.root / "task-01"
        self.directory.mkdir()
        self.task = {"taskId": "arena-task-01", "seed": 42, "offsets": {}}
        self.identity = EpisodeIdentity("g1-arena", "owner", "run", stable_manipulation_session_id("g1-arena"), "episode", "physical").to_wire()
        self.witness = ManipulationWitness(episode_id="episode")
        lines = []
        for index in range(221):
            release = index >= 100
            distance = 0.6 * max(0, min(39, index - 60)) / 39
            sample = Sample(index * 0.005, (distance, 0, 0), (0.5 + distance, 0, 0.3 if index == 0 else 0.35),
                0, 0, 0, 0, 2 if 0 < index < 100 else 0, 2 if 0 < index < 100 else 0,
                2 if release else 0, release, True, True, False, int(index > 0))
            self.witness.add(sample)
            vectors = [[0, 0, 0] for _ in range(17)]
            vectors[0] = [sample.left_grasp_contact_n, 0, 0]
            vectors[8] = [sample.right_grasp_contact_n, 0, 0]
            vectors[16] = [sample.destination_contact_n, 0, 0]
            lines.append(json.dumps({"type": "actual-post-physics-sample", "sample": asdict(sample),
                "normalForceVectorsWorld": vectors, "actualSupportSleepThresholds": {"brown_box": 0, "blue_sorting_bin": 0},
                "attachmentAudit": {"attachments": []}}))
        (self.directory / "physical-samples.jsonl").write_text("\n".join(lines) + "\n")
        self.online = {"episodeId": "episode", "identity": self.identity, "policy": POLICY.to_wire(),
            "actualObserverCamera": {"eye": [-0.5, -4.0, 1.5], "target": [0.2, -0.7, 0.0]},
            "checkpointManifest": WEIGHT_DIGESTS, "goal": {"taskId": "arena-task-01", "objectId": "brown_box", "sourceId": "shelf", "destinationId": "blue_sorting_bin"},
            "scenarioPreparation": {"scenario": self.task, "poseWritesOnlyBeforeAdmission": True},
            "initialResetOnly": True, "actualPhysicsDt": 0.005, "actualControlDt": 0.02,
            "actualJointNames": [f"j{index}" for index in range(43)],
            "setup": {"supportSleep": {"enabled": True}, "filters": list(range(17)), "groups": {
                "leftHandRigidBodyPaths": list(range(8)), "rightHandRigidBodyPaths": list(range(8, 16)), "destinationFilterPaths": [16]}},
            "witness": self.witness.result(), "physicsSamples": 221, "modelRpc": {"attempted": 1, "completed": 1}}
        self.write_online()
        self.receipt = {"protocol": RECEIPT_PROTOCOL, **self.identity, "policy": POLICY.to_wire(),
            "objectId": "brown_box", "sourceId": "shelf", "destinationId": "blue_sorting_bin", "status": "completed",
            "state": {"grasp": "released", "placement": "at_destination", "robotMotion": "stopped",
                "objectPose": {"frame": "world", "position": dict(zip("xyz", self.witness.latest.object_position))}},
            "verification": {key: True for key in ("graspObserved", "placementObserved", "releaseObserved", "robotStopped", "resourcesReleased")}}
        self.write_receipt()
        media = self.directory / "media"
        media.mkdir()
        frames = []
        for index in range(2):
            files = {}
            for view, shape in (("first-person", (640, 480)), ("third-person", (960, 540))):
                (media / view).mkdir(exist_ok=True)
                files[view] = f"{view}/{index:06d}.png"
                Image.new("RGB", shape, "white").save(media / files[view])
            frames.append(json.dumps({"episodeId": "episode", "sequence": index + 1,
                "capturedAtMs": 1000 + index * 1000, "simTimeS": 0 if index == 0 else 1.1, "files": files}))
        (media / "frames.jsonl").write_text("\n".join(frames) + "\n")

    def tearDown(self):
        self.temporary.cleanup()

    def write_online(self):
        (self.directory / "physical-contacts.json").write_text(json.dumps(self.online))

    def write_receipt(self):
        (self.directory / "core-receipt.json").write_text(json.dumps(self.receipt))

    def test_replays_raw_vectors_and_two_synchronized_views(self):
        result = replay_case(self.directory, self.task)
        self.assertTrue(result["physicalCoreAccepted"])
        self.assertEqual(result["actualPhysicsSamples"], 221)
        self.assertEqual(result["media"]["synchronizedFramePairs"], 2)

    def test_missing_nine_cases_remain_in_denominator_and_no_global_harness_pass(self):
        suite = {"suiteId": "synthetic", "tasks": [{**self.task, "taskId": f"arena-task-{index:02d}"} for index in range(1, 11)],
                 "plannedTrials": 10, "requiredSuccesses": 7}
        result = audit_suite(self.root, suite)
        self.assertEqual(result["physicalCoreSuccesses"], 1)
        self.assertEqual(result["physicalCoreSuccessRate"], 0.1)
        self.assertFalse(result["physicalCoreCriterionMet"])
        self.assertFalse(result["fullHarnessDeliveryAccepted"])

    def test_changed_online_witness_fails_independent_replay(self):
        self.online["witness"]["maxLiftM"] = 99
        self.write_online()
        with self.assertRaises(ValueError):
            replay_case(self.directory, self.task)

    def test_raw_contact_aggregate_corruption_fails(self):
        path = self.directory / "physical-samples.jsonl"
        rows = path.read_text().splitlines()
        row = json.loads(rows[5])
        row["normalForceVectorsWorld"][0] = [999, 0, 0]
        rows[5] = json.dumps(row)
        path.write_text("\n".join(rows) + "\n")
        with self.assertRaises(ValueError):
            replay_case(self.directory, self.task)

    def test_foreign_core_receipt_or_missing_release_cannot_pass(self):
        self.receipt["episodeId"] = "foreign"
        self.write_receipt()
        with self.assertRaises(ValueError):
            replay_case(self.directory, self.task)
        self.receipt["episodeId"] = "episode"
        self.receipt["verification"]["resourcesReleased"] = False
        self.write_receipt()
        self.assertFalse(replay_case(self.directory, self.task)["physicalCoreAccepted"])

    def test_missing_actual_third_camera_file_fails(self):
        (self.directory / "media" / "third-person" / "000001.png").unlink()
        with self.assertRaises(ValueError):
            replay_case(self.directory, self.task)

    def add_monotonic_media(self):
        clock_id = "10000000-0000-4000-8000-000000000001"
        self.online["clock"] = {"kind": "linux-monotonic", "clockId": clock_id, "capturedMonotonicMs": 5000}
        self.write_online()
        path = self.directory / "media" / "frames.jsonl"
        rows = list(map(json.loads, path.read_text().splitlines()))
        for index, row in enumerate(rows):
            row["clock"] = {**self.online["clock"], "capturedMonotonicMs": 5100 + index * 1000}
        path.write_text("\n".join(map(json.dumps, rows)) + "\n")
        return path, rows

    def test_new_recorded_monotonic_clock_accepts_utc_rollback_but_preserves_diagnostic(self):
        path, rows = self.add_monotonic_media()
        rows[1]["capturedAtMs"] = 859
        path.write_text("\n".join(map(json.dumps, rows)) + "\n")
        original = path.read_bytes()
        result = replay_case(self.directory, self.task)
        self.assertTrue(result["physicalCoreAccepted"])
        self.assertEqual(result["media"]["durationMonotonicMs"], 1000)
        self.assertEqual(result["media"]["durationWallMs"], -141)
        self.assertEqual(result["media"]["utcClockRegressions"][0]["backwardMs"], 141)
        self.assertEqual(path.read_bytes(), original)

    def test_legacy_utc_rollback_still_fails_without_new_original_monotonic_fields(self):
        path = self.directory / "media" / "frames.jsonl"
        rows = list(map(json.loads, path.read_text().splitlines()))
        rows[1]["capturedAtMs"] = 859
        path.write_text("\n".join(map(json.dumps, rows)) + "\n")
        with self.assertRaisesRegex(ValueError, "legacy camera acquisition"):
            replay_case(self.directory, self.task)

    def test_new_media_rejects_changed_missing_future_basis_and_regressing_monotonic(self):
        path, rows = self.add_monotonic_media()
        for clock in (None, {**rows[1]["clock"], "clockId": "10000000-0000-4000-8000-000000000002"},
                {**rows[1]["clock"], "capturedMonotonicMs": 5099},
                {**rows[1]["clock"], "capturedMonotonicMs": 5100},
                {**rows[1]["clock"], "capturedMonotonicMs": -1},
                {**rows[1]["clock"], "kind": "wall-clock"}):
            changed = [rows[0], {**rows[1], "clock": clock}]
            path.write_text("\n".join(map(json.dumps, changed)) + "\n")
            with self.subTest(clock=clock), self.assertRaises(ValueError):
                replay_case(self.directory, self.task)
        self.online["clock"]["capturedMonotonicMs"] = 999999
        self.write_online()
        path.write_text("\n".join(map(json.dumps, rows)) + "\n")
        with self.assertRaisesRegex(ValueError, "predates episode"):
            replay_case(self.directory, self.task)

    def staged_stop_fixture(self):
        path = self.directory / "physical-samples.jsonl"
        rows = list(map(json.loads, path.read_text().splitlines()))
        for index in range(len(rows), 401):
            rows.append({**rows[-1], "sample": {**rows[-1]["sample"], "sim_time_s": index * 0.005}})
        witness = ManipulationWitness(episode_id="episode")
        readiness = NativeReleaseStopReadiness(physics_dt_s=0.005, thresholds=witness.thresholds)
        for index, row in enumerate(rows):
            row["controlStep"] = (index + 3) // 4
            row["phase"] = "native-policy" if index <= 200 else "measured-hold"
            row["sample"]["upper_body_max_joint_speed_rps"] = 0.841 if 100 <= index < 200 else 0
            sample = Sample(**row["sample"])
            witness.add(sample)
            readiness.observe(sample)
            if index == 200:
                self.online["releaseReadinessAtFinish"] = readiness.snapshot()
                self.online["preHoldWitnessAtFinish"] = witness.result()
        self.online.update({"completionTransition": {"algorithm": STAGED_STOP_VERSION},
            "modelReleaseObservedAtStep": 50, "witness": witness.result(), "physicsSamples": 401})
        self.write_online()
        path.write_text("\n".join(map(json.dumps, rows)) + "\n")
        return path, rows

    def test_staged_stop_replays_release_readiness_and_unchanged_full_post_hold_witness(self):
        self.staged_stop_fixture()
        self.assertFalse(self.online["preHoldWitnessAtFinish"]["ok"])
        result = replay_case(self.directory, self.task)
        self.assertTrue(result["physicalCoreAccepted"])
        self.assertTrue(result["stagedStopReplay"]["releaseReadinessAtFinishMatchesRawReplay"])
        self.assertGreaterEqual(result["stagedStopReplay"]["postHoldContinuousFullSettlementS"], 0.5)

    def test_changed_staged_readiness_or_resumed_native_actions_cannot_pass(self):
        path, rows = self.staged_stop_fixture()
        self.online["releaseReadinessAtFinish"]["continuousObjectReleaseS"] = 999
        self.write_online()
        with self.assertRaisesRegex(ValueError, "original readiness"):
            replay_case(self.directory, self.task)
        rows[202]["phase"] = "native-policy"
        path.write_text("\n".join(map(json.dumps, rows)) + "\n")
        with self.assertRaisesRegex(ValueError, "native policy resumed"):
            replay_case(self.directory, self.task)

    def test_unadmitted_failure_remains_a_failure_without_fabricated_physical_artifacts(self):
        task = {**self.task, "taskId": "arena-task-02"}
        directory = self.root / "task-02"
        directory.mkdir()
        failure = {"schema": "clawspine.arena-unadmitted-task-failure.v1", "taskId": task["taskId"],
            "scenario": task, "countedInDenominator": True, "physicalAdmission": False,
            "coreReceipt": None, "reason": "Native LLM blocked", "submissionRequestId": "native-message"}
        (directory / "unadmitted-failure.json").write_text(json.dumps(failure))
        suite = {"suiteId": "synthetic", "tasks": [self.task, task], "plannedTrials": 10, "requiredSuccesses": 7}
        result = audit_suite(self.root, suite)
        self.assertEqual(result["physicalCoreSuccesses"], 1)
        self.assertEqual(result["cases"][1]["status"], "unadmitted-failure")
        self.assertFalse(result["cases"][1]["physicalCoreAccepted"])
        self.assertFalse(result["fullHarnessDeliveryAccepted"])


if __name__ == "__main__":
    unittest.main()
