"""Authenticated local Harness transport and durable, single-owner episode state.

No simulation/model imports occur here. The simulator main thread supplies every
measurement, camera byte, and drain observation. HTTP/watchdog threads never touch
USD or an articulation. A bearer token is a host capability, never a model tool.
"""
from __future__ import annotations

from copy import deepcopy
from dataclasses import asdict
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
from pathlib import Path
import sqlite3
from threading import Event, RLock, Thread
import time
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from .clock_metadata import CLOCK_KIND, MAX_SAFE_INTEGER, validate_capture_clock
from .episode import BoundedEpisode, ControllerAuthority, ReleaseAcknowledgement
from .protocol import (EpisodeAdmission, EpisodeIdentity, ManipulationGoal, MeasuredObjectPose,
                       PolicyProvenance, PROTOCOL, RECEIPT_PROTOCOL, decode_control_message,
                       identifier, MAX_MESSAGE_BYTES)
from .scene_semantics import bind_measured_poses


class Pending(RuntimeError):
    pass


def strict_json(payload):
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError("duplicate JSON field")
            result[key] = value
        return result
    def invalid(_value):
        raise ValueError("non-finite JSON value")
    if not isinstance(payload, bytes) or not 0 < len(payload) <= MAX_MESSAGE_BYTES:
        raise ValueError("bounded JSON body required")
    result = json.loads(payload, object_pairs_hook=pairs, parse_constant=invalid)
    if not isinstance(result, dict):
        raise ValueError("JSON object required")
    return result


def exact_keys(value, keys):
    if not isinstance(value, dict) or set(value) != set(keys):
        raise ValueError("unexpected or missing request fields")


def identity_from_wire(value):
    names = ("robotId", "ownerId", "runId", "sourceSessionId", "episodeId", "physicalInvocationId")
    exact_keys(value, names)
    return EpisodeIdentity(*(value[name] for name in names))


def goal_wire(goal):
    return dict(zip(("taskId", "objectId", "sourceId", "destinationId"), vars(goal).values()))


class LiveState:
    """One robot and one durable run store, shared with one simulator process."""

    def __init__(self, robot_id, policy, scenarios, output, clock=time.monotonic):
        self.lock = RLock()
        self.clock = clock
        # Identifies this LiveState lifetime, not an OS/container boot or task.
        # Never remint on scene reset and never compare captures across states.
        self.clock_id = str(uuid4())
        self.robot_id = identifier(robot_id, "robotId")
        self.policy = policy
        self.scenarios = deepcopy(scenarios)
        if not self.scenarios or len(self.scenarios) > 100:
            raise ValueError("bounded fixed scenario manifest required")
        for index, scenario in enumerate(self.scenarios):
            identifier(scenario["taskId"], "taskId")
            if scenario["taskId"] in {item["taskId"] for item in self.scenarios[:index]}:
                raise ValueError("duplicate scenario identity")
        self.output = Path(output)
        self.output.mkdir(parents=True, exist_ok=True)
        self.database = sqlite3.connect(self.output / "admissions.sqlite3", check_same_thread=False)
        self.database.execute("PRAGMA synchronous=FULL")
        self.database.execute("PRAGMA journal_mode=WAL")
        self.database.execute("CREATE TABLE IF NOT EXISTS admissions (run TEXT PRIMARY KEY, episode TEXT UNIQUE, invocation TEXT UNIQUE, request TEXT NOT NULL, receipt TEXT)")
        self.database.execute("CREATE TABLE IF NOT EXISTS skipped (task TEXT PRIMARY KEY, submission TEXT UNIQUE, record TEXT NOT NULL)")
        self.database.commit()
        self.recovery_required = bool(self.database.execute("SELECT 1 FROM admissions WHERE receipt IS NULL LIMIT 1").fetchone())
        self.authority = ControllerAuthority(robot_id)
        self.episode = None
        self.scenario_index = 0
        self.prepared_index = None
        self.prepare_requested = True
        self.prepare_error = None
        self.joint_names = []
        self.snapshot = None
        self.scene_catalog = None
        self.frames = {}
        self.camera_view_request = None
        self.camera_view_status = {"status": "uninitialized"}
        self.camera_view_sequence = 0
        self.selected_camera_view = None
        self.drained = None
        self.stop_since = None
        self.object_pose = None
        self.closed = Event()
        self.active_directory = None
        self.receipt = None
        self.skipped_current = False
        self.inference_in_flight = False
        self.events = (self.output / "backend-events.jsonl").open("a", encoding="utf-8")
        self.watchdog = Thread(target=self._watchdog, daemon=True, name="arena-owner-watchdog")
        self.watchdog.start()

    @property
    def scenario(self):
        return self.scenarios[self.scenario_index]

    def clock_metadata(self):
        """Capture the injected monotonic clock once, with state provenance."""
        seconds = self.clock()
        if (type(seconds) not in (int, float) or seconds < 0
                or seconds > MAX_SAFE_INTEGER / 1000 or not math.isfinite(seconds)):
            raise ValueError("monotonic clock must be finite and nonnegative")
        milliseconds = seconds * 1000
        if not math.isfinite(milliseconds) or milliseconds > MAX_SAFE_INTEGER:
            raise ValueError("monotonic milliseconds must be a safe integer")
        return validate_capture_clock({"kind": CLOCK_KIND, "clockId": self.clock_id,
            "capturedMonotonicMs": math.floor(milliseconds)})

    def capture_clock(self):
        return self.clock_metadata()

    def current_clock(self):
        capture = self.capture_clock()
        return {"kind": capture["kind"], "clockId": capture["clockId"],
                "nowMonotonicMs": capture["capturedMonotonicMs"]}

    def event(self, name, **values):
        with self.lock:
            self.events.write(json.dumps({"event": name, "capturedAtMs": int(time.time() * 1000), **values}, allow_nan=False) + "\n")
            self.events.flush()

    def _watchdog(self):
        while not self.closed.wait(0.05):
            with self.lock:
                if self.episode is not None:
                    old = self.episode.stop_reason
                    self.episode.tick(self.clock())
                    if self.episode.stop_reason != old:
                        self.event("episode-state", **self.status())

    def status(self):
        if self.episode is None:
            return None
        snap = self.episode.snapshot()
        return {"identity": snap["identity"], "state": snap["state"],
                **({"reason": snap["stopReason"]} if snap["stopReason"] else {})}

    def describe(self):
        with self.lock:
            if self.recovery_required:
                raise Pending("orphaned durable admission requires explicit host recovery; automatic takeover is forbidden")
            if not self.joint_names or self.prepared_index != self.scenario_index:
                raise Pending(self.prepare_error or "simulator preparing scene")
            return {"protocol": PROTOCOL, "robotId": self.robot_id,
                    "clock": self.current_clock(),
                    "embodiment": self.policy.embodiment, "jointNames": self.joint_names,
                    "policy": self.policy.to_wire(), "goals": [goal_wire(self.approved_goal())],
                    "cameraKinds": ["rgb", "depth", "third_person"],
                    "scenario": deepcopy(self.scenario), "scenarioIndex": self.scenario_index,
                    "scenarioCount": len(self.scenarios),
                    "sceneCatalog": bind_measured_poses(self.scene_catalog, self.snapshot),
                    "capabilityBoundary": "One box-from-shelf-to-blue-bin mobile manipulation family; not arbitrary object grasping"}

    def approved_goal(self):
        return ManipulationGoal(self.scenario["taskId"], "brown_box", "shelf", "blue_sorting_bin")

    def observe(self):
        with self.lock:
            if self.snapshot is None or self.prepared_index != self.scenario_index:
                raise Pending("no prepared measured scene")
            result = deepcopy(self.snapshot)
            result["episode"] = self.status()
            result["scenario"] = deepcopy(self.scenario)
            return result

    def admit(self, data):
        exact_keys(data, ("identity", "goal", "policy", "coreReservationId", "deadlineMs",
                          "maxDurationMs", "maxSimSteps", "maxPolicyQueries"))
        identity = identity_from_wire(data["identity"])
        with self.lock:
            self.describe()
            if self.authority.lease is not None:
                raise ValueError("previous episode has not completed physical drain and Core release")
            if self.skipped_current:
                raise ValueError("the current task is already durably counted as unadmitted failure")
            if self.camera_view_request is not None or self.camera_view_status["status"] in ("queued", "applying"):
                raise ValueError("observer camera calibration must finish before admission")
            if (self.output / f"task-{self.scenario_index + 1:02d}").exists():
                raise ValueError("one admission per fixed scenario; use authenticated prepare-next after release")
            if data["goal"] != goal_wire(self.approved_goal()) or data["policy"] != self.policy.to_wire():
                raise ValueError("goal or policy is not the currently prepared pinned scenario")
            deadline = data["deadlineMs"]
            if type(deadline) is not int or not 0 < deadline - int(time.time() * 1000) <= 600000:
                raise ValueError("admission deadline must be future and bounded by ten minutes")
            admission = EpisodeAdmission(identity, self.approved_goal(), self.policy,
                data["coreReservationId"], min(data["maxDurationMs"], deadline - int(time.time() * 1000)),
                data["maxSimSteps"], data["maxPolicyQueries"])
            # Commit replay protection BEFORE authority can publish one action.
            try:
                self.database.execute("INSERT INTO admissions VALUES (?, ?, ?, ?, NULL)",
                    (identity.run_id, identity.episode_id, identity.physical_invocation_id, json.dumps(data)))
                self.database.commit()
            except sqlite3.IntegrityError as error:
                raise ValueError("durable replay: run, episode or physical invocation already admitted") from error
            self.episode = BoundedEpisode(admission, authority=self.authority, approved_goal=self.approved_goal(),
                expected_policy=self.policy, now_s=self.clock())
            # Paths are generated from the trusted manifest index, never wire IDs.
            self.active_directory = self.output / f"task-{self.scenario_index + 1:02d}"
            self.active_directory.mkdir(exist_ok=False)
            self.drained = self.receipt = self.stop_since = None
            self.event("admitted", admission=data, scenario=self.scenario)
            return deepcopy(self.status())

    def control(self, payload):
        with self.lock:
            if self.episode is None:
                raise ValueError("no active episode")
            control = decode_control_message(payload, expected_identity=self.episode.admission.identity)
            if control.command in ("heartbeat", "status") and control.sequence <= self.episode._last_sequence:
                # Concurrent HTTP requests may arrive out of order. An old
                # heartbeat/status is an idempotent NO-OP, never a renewed lease.
                self.episode.tick(self.clock())
                return deepcopy(self.status())
            self.episode.control(control, now_s=self.clock())
            if control.command == "cancel":
                self.drained = None
                self.event("owner-cancel", **self.status())
            return deepcopy(self.status())

    def require_identity(self, data):
        exact_keys(data, ("identity",))
        if self.episode is None or identity_from_wire(data["identity"]) != self.episode.admission.identity:
            raise ValueError("foreign episode identity")

    def drain(self, data):
        with self.lock:
            self.require_identity(data)
            if self.drained is None:
                raise Pending("measured whole-body drain is not complete")
            return deepcopy(self.drained)

    def acknowledge(self, data):
        with self.lock:
            self.require_identity(data)
            if self.receipt is not None:
                return deepcopy(self.receipt)
            self.drain(data)
            admission = self.episode.admission
            evidence = str(self.active_directory / "physical-contacts.json")
            receipt = self.episode.acknowledge_release(
                ReleaseAcknowledgement(self.episode.lease, True, True), now_s=self.clock(),
                completed_at_ms=int(time.time() * 1000), object_pose=self.object_pose, evidence_ref=evidence)
            if receipt is None:
                receipt = {"protocol": RECEIPT_PROTOCOL, **{key: value for key, value in admission.identity.to_wire().items()
                    if key != "ownerId"}, "status": "failed", "objectId": admission.goal.object_id,
                    "sourceId": admission.goal.source_id, "destinationId": admission.goal.destination_id,
                    "state": {"objectPose": self.object_pose.to_wire() if self.object_pose else None,
                        "grasp": "unknown", "placement": "unknown", "robotMotion": "stopped"},
                    "policy": self.policy.to_wire(), "evidenceRef": evidence, "completedAtMs": int(time.time() * 1000),
                    "verification": {"graspObserved": False, "placementObserved": False,
                        "releaseObserved": False, "robotStopped": True, "resourcesReleased": True}}
            self.receipt = receipt
            self.database.execute("UPDATE admissions SET receipt=? WHERE run=?", (json.dumps(receipt), admission.identity.run_id))
            self.database.commit()
            (self.active_directory / "core-receipt.json").write_text(json.dumps(receipt, indent=2) + "\n")
            self.event("core-release-acknowledged", receipt=receipt)
            return deepcopy(receipt)

    def prepare_next(self, data):
        exact_keys(data, ("taskId",))
        with self.lock:
            released_current = (self.receipt is not None and self.episode is not None
                and self.episode.admission.goal.task_id == self.scenario["taskId"]
                and self.episode.state in ("completed", "cancelled", "failed"))
            if self.authority.lease is not None or (not released_current and not self.skipped_current):
                raise ValueError("preparation requires previous Core release or a durable unadmitted task failure")
            if self.camera_view_request is not None:
                raise ValueError("finish observer camera calibration before preparing another task")
            if self.scenario_index + 1 >= len(self.scenarios):
                raise ValueError("fixed scenario manifest exhausted")
            if self.scenarios[self.scenario_index + 1]["taskId"] != data["taskId"]:
                raise ValueError("only the next preregistered scenario can be prepared")
            self.scenario_index += 1
            self.prepare_requested = True
            self.prepared_index = None
            self.episode = None
            self.skipped_current = False
            self.frames = {}
            self.event("prepare-next-requested", scenario=self.scenario)
            return {"status": "preparing", "taskId": self.scenario["taskId"]}

    def skip_unadmitted(self, data):
        """Record a failed user task without inventing physical admission/proof."""
        exact_keys(data, ("taskId", "reason", "submissionRequestId"))
        identifier(data["reason"], "failure reason")
        identifier(data["submissionRequestId"], "native user submission request ID")
        with self.lock:
            self.describe()
            if data["taskId"] != self.scenario["taskId"]:
                raise ValueError("only the current fixed task can be marked failed")
            if self.authority.lease is not None or self.episode is not None:
                raise ValueError("an admitted task must physically drain; it cannot be skipped")
            directory = self.output / f"task-{self.scenario_index + 1:02d}"
            if self.skipped_current or directory.exists():
                raise ValueError("one recorded outcome per fixed task")
            record = {"schema": "clawspine.arena-unadmitted-task-failure.v1", "status": "failed",
                **deepcopy(data), "scenario": deepcopy(self.scenario), "capturedAtMs": int(time.time() * 1000),
                "physicalAdmission": False, "coreReceipt": None, "countedInDenominator": True,
                "recordedBy": "authenticated suite administrator; not an LLM tool"}
            try:
                self.database.execute("INSERT INTO skipped VALUES (?, ?, ?)",
                    (data["taskId"], data["submissionRequestId"], json.dumps(record)))
                self.database.commit()
            except sqlite3.IntegrityError as error:
                raise ValueError("task or native submission already durably recorded") from error
            self.skipped_current = True
            directory.mkdir(exist_ok=False)
            (directory / "unadmitted-failure.json").write_text(json.dumps(record, indent=2) + "\n")
            self.event("unadmitted-task-failed", failure=record)
            return record

    def measured(self, sample, object_pose):
        with self.lock:
            if self.episode is None or self.episode.state not in ("active", "stopping"):
                return
            self.episode.observe(sample, now_s=self.clock())
            self.object_pose = object_pose
            limits = self.episode._witness.thresholds
            stopped = (sample.robot_linear_speed_mps <= limits.max_settled_speed_mps
                and sample.robot_angular_speed_rps <= limits.max_settled_angular_speed_rps
                and sample.upper_body_max_joint_speed_rps <= limits.max_settled_upper_joint_speed_rps)
            if self.episode.state != "stopping" or not stopped or self.inference_in_flight:
                self.stop_since = self.drained = None
                return
            self.stop_since = sample.sim_time_s if self.stop_since is None else self.stop_since
            if sample.sim_time_s - self.stop_since < limits.release_settle_s:
                return
            if self.episode._outcome == "completed" and not self.episode._witness.result()["ok"]:
                return
            self.drained = {"protocol": "clawspine.vla-physical-drain.v1",
                "identity": self.episode.admission.identity.to_wire(), "outcome": self.episode._outcome,
                "controllerQuiescent": True, "capturedAtMs": int(time.time() * 1000)}

    def close(self):
        self.closed.set()
        self.watchdog.join(timeout=2)
        with self.lock:
            self.events.close()
            self.database.close()

    def shutdown(self, data):
        exact_keys(data, ())
        with self.lock:
            if self.authority.lease is not None:
                raise ValueError("shutdown requires physical drain and Core release first")
            self.event("authenticated-shutdown-requested")
            self.closed.set()
            return {"status": "shutting-down"}

    def request_camera_view(self, data):
        """Host fixture administrator only; no USD work from the HTTP thread."""
        exact_keys(data, ("eye", "target"))
        for name in ("eye", "target"):
            vector = data[name]
            if (not isinstance(vector, list) or len(vector) != 3
                    or not all(type(value) in (int, float) and math.isfinite(value) and abs(value) <= 10 for value in vector)):
                raise ValueError("observer camera vectors must be finite and within ten metres")
        if math.dist(data["eye"], data["target"]) < 0.1:
            raise ValueError("observer eye and target must differ")
        with self.lock:
            self.describe()
            if self.authority.lease is not None:
                raise ValueError("observer camera cannot be changed during an admitted episode")
            if self.camera_view_request is not None:
                raise ValueError("another observer camera request is pending")
            if self.camera_view_sequence >= 32:
                raise ValueError("bounded observer camera calibration budget exhausted")
            self.camera_view_sequence += 1
            self.camera_view_request = {"requestId": self.camera_view_sequence, **deepcopy(data)}
            self.camera_view_status = {"status": "queued", **deepcopy(self.camera_view_request)}
            self.event("observer-camera-requested", **self.camera_view_status)
            return deepcopy(self.camera_view_status)

    def camera_view(self):
        with self.lock:
            return deepcopy(self.camera_view_status)


def start_http(state, token_file, port):
    token_path = Path(token_file)
    if not token_path.is_file() or token_path.stat().st_mode & 0o077:
        raise ValueError("bearer capability file must exist with owner-only permissions")
    token = token_path.read_text().strip()
    if len(token) < 32 or any(character.isspace() for character in token):
        raise ValueError("bounded strong bearer token required")
    if len(token) > 256:
        raise ValueError("bearer token too long")

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_args):
            pass  # Never log bearer headers or request bodies.

        def setup(self):
            super().setup()
            self.connection.settimeout(2)

        def handle(self):
            try:
                super().handle()
            except (BrokenPipeError, ConnectionResetError, TimeoutError):
                # Bounded callers can disconnect during Kit's cold startup.
                # This neither changes admission state nor merits secret-prone
                # request traceback logging.
                self.close_connection = True

        def send(self, status, data, content_type="application/json", headers=None):
            body = json.dumps(data, allow_nan=False).encode() if content_type == "application/json" else data
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            for name, value in (headers or {}).items():
                self.send_header(name, str(value))
            self.end_headers()
            self.wfile.write(body)
            self.close_connection = True

        def dispatch(self):
            if not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + token):
                self.send(401, {"error": "unauthorized"})
                return
            url = urlsplit(self.path)
            try:
                if self.command == "GET":
                    if url.path == "/v1/describe":
                        self.send(200, state.describe())
                    elif url.path == "/v1/observe":
                        self.send(200, state.observe())
                    elif url.path == "/v1/camera-view":
                        self.send(200, state.camera_view())
                    elif url.path == "/v1/frame":
                        kind = parse_qs(url.query).get("kind", [""])[0]
                        with state.lock:
                            frame = state.frames.get(kind)
                            if frame is None:
                                raise Pending("frame not available")
                            metadata, body = deepcopy(frame[0]), frame[1]
                            capture = validate_capture_clock(metadata.get("clock"), state.clock_id)
                            if capture["capturedMonotonicMs"] > state.current_clock()["nowMonotonicMs"]:
                                raise ValueError("future monotonic frame capture")
                        self.send(200, body, "application/octet-stream" if kind == "depth" else "image/png",
                            {"X-Frame-Metadata": json.dumps(metadata, separators=(",", ":")),
                             "X-Frame-Encoding": metadata["encoding"], "X-Frame-Sequence": metadata["sequence"],
                             "X-Frame-Captured-At-Ms": metadata["capturedAtMs"], "X-Frame-Width": metadata["width"],
                             "X-Frame-Height": metadata["height"], "X-Frame-Id": metadata["frame"],
                             "X-Frame-Sim-Time-S": metadata["simTimeS"],
                             "X-Frame-Clock-Kind": capture["kind"],
                             "X-Frame-Clock-Id": capture["clockId"],
                             "X-Frame-Captured-Monotonic-Ms": capture["capturedMonotonicMs"],
                             "X-Frame-Episode-Id": metadata.get("episodeId") or ""})
                    else:
                        self.send(404, {"error": "unknown endpoint"})
                    return
                if self.headers.get("Transfer-Encoding") is not None:
                    raise ValueError("transfer encoding is not supported")
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= MAX_MESSAGE_BYTES:
                    raise ValueError("bounded content length required")
                payload = self.rfile.read(length)
                data = strict_json(payload)
                handlers = {"/v1/admit": state.admit, "/v1/drain": state.drain,
                    "/v1/acknowledge-core-release": state.acknowledge, "/v1/prepare-next": state.prepare_next,
                    "/v1/shutdown": state.shutdown, "/v1/camera-view": state.request_camera_view,
                    "/v1/skip-unadmitted": state.skip_unadmitted}
                if url.path == "/v1/control":
                    result = state.control(payload)
                elif url.path in handlers:
                    result = handlers[url.path](data)
                else:
                    self.send(404, {"error": "unknown endpoint"})
                    return
                self.send(200, result)
            except Pending as error:
                self.send(409, {"error": str(error), "pending": True})
            except (ValueError, TypeError, KeyError, json.JSONDecodeError) as error:
                self.send(400, {"error": str(error)})
            except Exception as error:
                state.event("http-error", errorType=type(error).__name__)
                self.send(500, {"error": "backend operation failed"})

        do_GET = dispatch
        do_POST = dispatch

    class Server(ThreadingHTTPServer):
        daemon_threads = True
        request_queue_size = 16

    server = Server(("127.0.0.1", port), Handler)
    Thread(target=server.serve_forever, daemon=True, name="arena-host-http").start()
    return server
