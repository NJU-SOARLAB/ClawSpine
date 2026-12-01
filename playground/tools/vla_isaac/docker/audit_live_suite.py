"""Independent, read-only replay of all preregistered physical suite cases.

This audits recorded actual physics/camera artifacts, not the DSH screen or LLM
trajectory. Its output deliberately cannot claim full Harness delivery success.
Missing and failed trials stay in the original denominator. Container-only.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path

from serve_arena import POLICY, WEIGHT_DIGESTS, load_suite
from vla_isaac.evidence import ManipulationWitness, Sample
from vla_isaac.clock_metadata import validate_capture_clock
from vla_isaac.release_transition import NativeReleaseStopReadiness, STAGED_STOP_VERSION
from vla_isaac.live_transport import identity_from_wire
from vla_isaac.protocol import RECEIPT_PROTOCOL


def read_json(path, maximum=4 * 1024 * 1024):
    if not path.is_file() or path.stat().st_size > maximum:
        raise ValueError(f"missing or unbounded artifact: {path.name}")
    return json.loads(path.read_text())


def checksum(path):
    result = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            result.update(block)
    return result.hexdigest()


def inspect_media(directory, identity, expected_clock=None):
    from PIL import Image
    index = directory / "media" / "frames.jsonl"
    if not index.is_file() or index.stat().st_size > 4 * 1024 * 1024:
        raise ValueError("missing or unbounded actual dual-camera index")
    count = 0
    first_wall = last_wall = last_sim = last_sequence = None
    expected_clock = validate_capture_clock(expected_clock) if expected_clock is not None else None
    first_mono = last_mono = None
    utc_regressions = []
    frame_digests = hashlib.sha256()
    with index.open() as stream:
        for line in stream:
            row = json.loads(line)
            if row["episodeId"] != identity["episodeId"]:
                raise ValueError("camera frame belongs to another episode")
            wall, sim, sequence = row["capturedAtMs"], row["simTimeS"], row["sequence"]
            if (type(wall) is not int or type(sequence) is not int or not isinstance(sim, (int, float))
                    or not math.isfinite(sim) or sim < 0):
                raise ValueError("invalid actual camera clock or sequence")
            if count and (sim < last_sim or sequence <= last_sequence):
                raise ValueError("camera acquisition clocks/sequences regress")
            if expected_clock is None:
                # Old batches retain their original strict UTC audit. Never
                # upgrade history by inventing a monotonic capture clock.
                if "clock" in row or count and wall < last_wall:
                    raise ValueError("legacy camera acquisition clocks/sequences regress or clock schema changes")
            else:
                clock = validate_capture_clock(row.get("clock"), expected_clock["clockId"])
                mono = clock["capturedMonotonicMs"]
                if mono < expected_clock["capturedMonotonicMs"] or count and mono <= last_mono:
                    raise ValueError("camera monotonic capture clock regresses or predates episode")
                if count and wall < last_wall:
                    utc_regressions.append({"frameIndex": count, "sequence": sequence,
                        "previousCapturedAtMs": last_wall, "capturedAtMs": wall,
                        "backwardMs": last_wall - wall})
                first_mono = mono if first_mono is None else first_mono
                last_mono = mono
            if set(row["files"]) != {"first-person", "third-person"}:
                raise ValueError("one synchronized actual camera view is absent")
            for view, expected_shape in (("first-person", (640, 480)), ("third-person", (960, 540))):
                relative = Path(row["files"][view])
                if relative.is_absolute() or ".." in relative.parts or relative.parts[0] != view:
                    raise ValueError("camera file escapes its task media directory")
                path = directory / "media" / relative
                if not path.is_file() or path.stat().st_size > 8 * 1024 * 1024:
                    raise ValueError("actual frame missing or unbounded")
                with Image.open(path) as actual:
                    if actual.format != "PNG" or actual.size != expected_shape:
                        raise ValueError("actual camera encoding or dimensions differ")
                    actual.verify()
                frame_digests.update(relative.as_posix().encode() + b"\0" + checksum(path).encode() + b"\n")
            first_wall = wall if first_wall is None else first_wall
            last_wall, last_sim, last_sequence = wall, sim, sequence
            count += 1
            if count > 2000:
                raise ValueError("camera frame budget exceeded")
    if count < 2:
        raise ValueError("too few camera frames to document a physical episode")
    return {"synchronizedFramePairs": count, "firstCapturedAtMs": first_wall,
        "lastCapturedAtMs": last_wall, "lastSimTimeS": last_sim,
        "durationWallMs": last_wall - first_wall, "indexSha256": checksum(index),
        "orderedCameraFilesSha256": frame_digests.hexdigest(),
        **({"clock": {"kind": expected_clock["kind"], "clockId": expected_clock["clockId"],
                "firstCapturedMonotonicMs": first_mono, "lastCapturedMonotonicMs": last_mono},
            "durationMonotonicMs": last_mono - first_mono,
            "utcClockRegressions": utc_regressions,
            "utcValuesPreserved": True} if expected_clock is not None else {}),
        "dshScreenVideoAudited": False}


def replay_case(directory, task):
    online = read_json(directory / "physical-contacts.json")
    identity = online["identity"]
    identity_from_wire(identity)
    if set(identity) != {"robotId", "ownerId", "runId", "sourceSessionId", "episodeId", "physicalInvocationId"}:
        raise ValueError("incomplete physical admission identity")
    if online.get("episodeId") != identity["episodeId"] or online.get("policy") != POLICY.to_wire():
        raise ValueError("episode or exact pinned policy mismatch")
    if online.get("checkpointManifest") != WEIGHT_DIGESTS:
        raise ValueError("checkpoint shard references differ")
    if online.get("actualObserverCamera") != {"eye": [-0.5, -4.0, 1.5], "target": [0.2, -0.7, 0.0]}:
        raise ValueError("task observer camera is not the visually verified complete-coverage pin")
    if online["scenarioPreparation"]["scenario"] != task:
        raise ValueError("actual prepared fixture is not the preregistered case")
    expected_goal = {"taskId": task["taskId"], "objectId": "brown_box", "sourceId": "shelf", "destinationId": "blue_sorting_bin"}
    early_development_goal = dict(zip(("task_id", "object_id", "source_id", "destination_id"), expected_goal.values()))
    if online.get("goal") not in (expected_goal, early_development_goal):
        raise ValueError("actual admission goal differs from the preregistered scene goal")
    if not online["scenarioPreparation"]["poseWritesOnlyBeforeAdmission"] or not online["initialResetOnly"]:
        raise ValueError("reset or fixture mutation boundary was not preserved")
    if online["actualPhysicsDt"] != 0.005 or online["actualControlDt"] != 0.02:
        raise ValueError("actual control or physics timestep changed")
    if len(online["actualJointNames"]) != 43 or len(set(online["actualJointNames"])) != 43:
        raise ValueError("not the actual unique 43-joint articulation")
    setup = online["setup"]
    if not setup["supportSleep"]["enabled"] or len(setup["filters"]) != 17:
        raise ValueError("wrong disclosed contact measurement profile")
    groups = setup["groups"]
    if [len(groups[key]) for key in ("leftHandRigidBodyPaths", "rightHandRigidBodyPaths", "destinationFilterPaths")] != [8, 8, 1]:
        raise ValueError("actual contact groups do not match the pinned scene")
    samples = directory / "physical-samples.jsonl"
    if not samples.is_file() or samples.stat().st_size > 128 * 1024 * 1024:
        raise ValueError("missing or unbounded real physics sample stream")
    witness = ManipulationWitness(episode_id=identity["episodeId"])
    staged_stop = online.get("completionTransition", {}).get("algorithm") == STAGED_STOP_VERSION
    readiness = NativeReleaseStopReadiness(physics_dt_s=0.005, thresholds=witness.thresholds) if staged_stop else None
    first_hold = ready_at_finish = pre_hold_witness = post_hold_since = None
    count = 0
    body_stop_since = None
    with samples.open() as stream:
        for line in stream:
            row = json.loads(line)
            if row.get("type") != "actual-post-physics-sample":
                raise ValueError("nonphysical row in raw physics stream")
            raw = row["sample"]
            sample = Sample(**{**raw, "robot_position": tuple(raw["robot_position"]),
                              "object_position": tuple(raw["object_position"])})
            if not math.isclose(sample.sim_time_s, count * 0.005, abs_tol=1e-9, rel_tol=0):
                raise ValueError("missing/extra/nonmonotonic 200 Hz actual physics sample")
            vectors = row["normalForceVectorsWorld"]
            if len(vectors) != 17 or any(len(vector) != 3 or not all(math.isfinite(x) for x in vector) for vector in vectors):
                raise ValueError("actual normal-force vector matrix shape/values invalid")
            norms = [math.sqrt(sum(x * x for x in vector)) for vector in vectors]
            for group, field in (("leftHandRigidBodyPaths", "left_grasp_contact_n"),
                    ("rightHandRigidBodyPaths", "right_grasp_contact_n"),
                    ("destinationFilterPaths", "destination_contact_n")):
                measured = sum(norms[index] for index in groups[group])
                if not math.isclose(measured, getattr(sample, field), rel_tol=1e-5, abs_tol=1e-5):
                    raise ValueError("witness contact aggregate disagrees with raw measured vector groups")
            if row["actualSupportSleepThresholds"] != {"brown_box": 0, "blue_sorting_bin": 0}:
                raise ValueError("measurement condition changed inside admitted episode")
            if row["attachmentAudit"]["attachments"] or sample.attachment_present:
                raise ValueError("attachment cannot prove a learned physical grasp")
            witness.add(sample)
            if readiness is not None:
                readiness.observe(sample)
                if row.get("phase") == "measured-hold" and first_hold is None:
                    first_hold = {"simTimeS": sample.sim_time_s, "controlStep": row["controlStep"]}
                if first_hold is not None and row.get("phase") == "native-policy":
                    raise ValueError("native policy resumed after measured stop")
                if (row.get("phase") == "native-policy"
                        and row.get("controlStep") == online.get("modelReleaseObservedAtStep")):
                    ready_at_finish, pre_hold_witness = readiness.snapshot(), witness.result()
            limits = witness.thresholds
            body_stopped = (sample.robot_linear_speed_mps <= limits.max_settled_speed_mps
                and sample.robot_angular_speed_rps <= limits.max_settled_angular_speed_rps
                and sample.upper_body_max_joint_speed_rps <= limits.max_settled_upper_joint_speed_rps)
            body_stop_since = (sample.sim_time_s if body_stop_since is None else body_stop_since) if body_stopped else None
            if staged_stop:
                fully_released_while_holding = (row.get("phase") == "measured-hold" and body_stopped and sample.object_contained
                    and sample.object_speed_mps <= limits.max_settled_speed_mps
                    and sample.destination_contact_n >= limits.min_contact_n
                    and sample.left_grasp_contact_n < limits.min_contact_n
                    and sample.right_grasp_contact_n < limits.min_contact_n)
                post_hold_since = (sample.sim_time_s if post_hold_since is None else post_hold_since) if fully_released_while_holding else None
            count += 1
    replayed = witness.result()
    if replayed != online["witness"] or count != online["physicsSamples"]:
        raise ValueError("independent raw replay differs from online final witness/sample count")
    if online["modelRpc"]["completed"] != witness.latest.policy_query_count or online["modelRpc"]["attempted"] < online["modelRpc"]["completed"]:
        raise ValueError("real model query counter differs across physical evidence")
    receipt = read_json(directory / "core-receipt.json")
    if receipt.get("protocol") != RECEIPT_PROTOCOL:
        raise ValueError("not a Core manipulation execution receipt")
    for key in ("robotId", "runId", "sourceSessionId", "episodeId", "physicalInvocationId"):
        if receipt.get(key) != identity[key]:
            raise ValueError("Core receipt belongs to a different physical admission")
    if receipt.get("policy") != online["policy"]:
        raise ValueError("Core receipt policy binding differs")
    for key, expected in (("objectId", "brown_box"), ("sourceId", "shelf"), ("destinationId", "blue_sorting_bin")):
        if receipt.get(key) != expected:
            raise ValueError("Core receipt target binding differs")
    media = inspect_media(directory, identity, online.get("clock"))
    if media["lastSimTimeS"] > witness.latest.sim_time_s + 1e-9:
        raise ValueError("camera claims simulation time beyond actual physical evidence")
    verification = receipt["verification"]
    whole_body_stop = {"verified": body_stop_since is not None
        and witness.latest.sim_time_s - body_stop_since >= witness.thresholds.release_settle_s,
        "continuousSeconds": 0 if body_stop_since is None else witness.latest.sim_time_s - body_stop_since,
        "lastRobotLinearSpeedMps": witness.latest.robot_linear_speed_mps,
        "lastRobotAngularSpeedRps": witness.latest.robot_angular_speed_rps,
        "lastUpperBodyMaxJointSpeedRps": witness.latest.upper_body_max_joint_speed_rps}
    if verification.get("robotStopped") is True and not whole_body_stop["verified"]:
        raise ValueError("Core receipt claims robot stop without half-second measured whole-body quiescence")
    passed = (replayed["ok"] is True and receipt["status"] == "completed"
        and set(verification) == {"graspObserved", "placementObserved", "releaseObserved", "robotStopped", "resourcesReleased"}
        and all(value is True for value in verification.values()) and online["modelRpc"]["completed"] > 0)
    if passed:
        if staged_stop:
            if (ready_at_finish != online.get("releaseReadinessAtFinish") or not ready_at_finish
                    or not ready_at_finish["ready"] or pre_hold_witness != online.get("preHoldWitnessAtFinish")
                    or not pre_hold_witness["graspVerified"] or not pre_hold_witness["transportVerified"]
                    or first_hold is None or first_hold["controlStep"] <= online["modelReleaseObservedAtStep"]
                    or post_hold_since is None
                    or witness.latest.sim_time_s - post_hold_since < witness.thresholds.release_settle_s):
                raise ValueError("completed staged stop lacks original readiness or full post-hold physical witness")
        expected_state = {"grasp": "released", "placement": "at_destination", "robotMotion": "stopped"}
        if any(receipt["state"].get(key) != value for key, value in expected_state.items()):
            raise ValueError("completed receipt's measured terminal state is inconsistent")
        pose = receipt["state"]["objectPose"]
        if pose["frame"] != "world" or tuple(pose["position"][key] for key in "xyz") != witness.latest.object_position:
            raise ValueError("completed Core object pose differs from actual final physical sample")
    return {"taskId": task["taskId"], "physicalCoreAccepted": passed,
        "identity": identity, "replayedWitness": replayed, "actualPhysicsSamples": count,
        "actualModelQueries": online["modelRpc"]["completed"], "coreReceiptStatus": receipt["status"],
        "wholeBodyStopReplay": whole_body_stop, "coreResourcesReleased": verification.get("resourcesReleased") is True,
        "rawPhysicsSha256": checksum(samples), "coreReceiptSha256": checksum(directory / "core-receipt.json"),
        **({"stagedStopReplay": {"algorithm": STAGED_STOP_VERSION, "firstMeasuredHold": first_hold,
            "releaseReadinessAtFinishMatchesRawReplay": ready_at_finish is not None and ready_at_finish == online.get("releaseReadinessAtFinish"),
            "postHoldContinuousFullSettlementS": 0 if post_hold_since is None else witness.latest.sim_time_s - post_hold_since,
            "nativeActionsResumedAfterStop": False}} if staged_stop else {}),
        "media": media, "scope": "physical replay + Core receipt + dual actual cameras; DSH/LLM/video join still required"}


def audit_suite(root, suite):
    results = []
    for index, task in enumerate(suite["tasks"], 1):
        try:
            directory = Path(root) / f"task-{index:02d}"
            skipped = directory / "unadmitted-failure.json"
            if skipped.is_file():
                failure = read_json(skipped)
                if (failure.get("schema") != "clawspine.arena-unadmitted-task-failure.v1"
                        or failure.get("taskId") != task["taskId"] or failure.get("scenario") != task
                        or failure.get("countedInDenominator") is not True or failure.get("physicalAdmission") is not False
                        or failure.get("coreReceipt") is not None or (directory / "physical-contacts.json").exists()):
                    raise ValueError("invalid or contradictory unadmitted task failure record")
                result = {"taskId": task["taskId"], "physicalCoreAccepted": False,
                    "status": "unadmitted-failure", "failure": failure, "failureSha256": checksum(skipped)}
            else:
                result = replay_case(directory, task)
        except Exception as error:
            result = {"taskId": task["taskId"], "physicalCoreAccepted": False,
                      "auditErrorType": type(error).__name__, "auditError": str(error)}
        results.append(result)
    planned = suite.get("plannedTrials", len(suite["tasks"]))
    successes = sum(result["physicalCoreAccepted"] for result in results)
    return {"schema": "clawspine.arena-independent-physical-suite-audit.v1", "suiteId": suite["suiteId"],
        "plannedTrials": planned, "auditedManifestCases": len(results), "physicalCoreSuccesses": successes,
        "physicalCoreSuccessRate": successes / planned if planned else 0,
        "physicalCoreCriterionMet": len(results) == planned and successes >= suite["requiredSuccesses"],
        "fullHarnessDeliveryAccepted": False,
        "remainingJoin": "Native DSH user message, real Mission/HR LLM trajectory, terminal receipt, DSH recording and synchronized final task video",
        "cases": results}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--physical-dir", required=True)
    parser.add_argument("--task-suite", required=True)
    args = parser.parse_args()
    if not Path("/.dockerenv").exists():
        raise RuntimeError("run this independent audit only inside pinned Arena Docker")
    suite = load_suite(args.task_suite)
    print(json.dumps(audit_suite(args.physical_dir, suite), indent=2, allow_nan=False))


if __name__ == "__main__":
    main()
