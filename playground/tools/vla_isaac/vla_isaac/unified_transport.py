"""Scene-neutral robot execution authority; no task definitions or goal judges.

The simulator thread publishes measurements. HTTP never accesses USD/PhysX and
cannot write a scene pose, environment joint, robot root pose, or actuator array.
"""
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hmac
import json
import math
from pathlib import Path
import threading
import time
from urllib.parse import parse_qs, urlsplit
import uuid

from .whole_body import validate_whole_body_request
from .reflex_registry import ReflexRegistry, validate_reflex_request
from .simulation_settings import DEFAULT_SETTINGS, RENDER_PRESETS, LogSampler, merge_settings
from .stereo_camera import frame_key

PROTOCOL = "clawspine.unified-sim.v1"
IDENTITY_KEYS = {"robotId", "ownerId", "runId", "sourceSessionId", "episodeId", "physicalInvocationId"}
TERMINAL = {"stopped", "failed", "cancelled"}


def finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def validate_execute(body, robot_id, now_ms):
    allowed = {"identity", "coreReservationId", "skill", "request", "deadlineMs", "maxDurationMs", "maxSimSteps", "maxPolicyQueries"}
    if not isinstance(body, dict) or set(body) - allowed:
        raise ValueError("unknown execute fields")
    identity = body.get("identity")
    if not isinstance(identity, dict) or set(identity) != IDENTITY_KEYS or any(not isinstance(v, str) or not 1 <= len(v) <= 256 for v in identity.values()):
        raise ValueError("complete bounded execution identity required")
    if identity["robotId"] != robot_id:
        raise ValueError("wrong robot")
    if not isinstance(body.get("coreReservationId"), str) or not 1 <= len(body["coreReservationId"]) <= 256:
        raise ValueError("Core reservation required")
    query_minimum = 0 if body.get("skill") == "whole_body" else 1
    query_maximum = 0 if body.get("skill") == "whole_body" else 120
    for key, low, high in (("maxDurationMs", 100, 120000), ("maxSimSteps", 1, 24000), ("maxPolicyQueries", query_minimum, query_maximum)):
        if type(body.get(key)) is not int or not low <= body[key] <= high:
            raise ValueError("invalid " + key)
    if not finite(body.get("deadlineMs")) or not now_ms < body["deadlineMs"] <= now_ms + 180000:
        raise ValueError("deadline must be within 180 seconds")
    request = body.get("request")
    if not isinstance(request, dict):
        raise ValueError("structured skill request required")
    if body.get("skill") == "navigate":
        if set(request) != {"target"}:
            raise ValueError("navigation accepts only a world pose")
        target = request["target"]
        if not isinstance(target, dict) or set(target) != {"frame", "x", "y", "yaw"} or target["frame"] != "world":
            raise ValueError("navigation world pose required")
        if any(not finite(target[key]) for key in ("x", "y", "yaw")) or max(abs(target["x"]), abs(target["y"])) > 100 or abs(target["yaw"]) > math.pi:
            raise ValueError("navigation pose out of bounds")
    elif body.get("skill") == "manipulate":
        if set(request) - {"intent", "objectId", "destinationId"}:
            raise ValueError("manipulation accepts language and optional observed references only")
        if not isinstance(request.get("intent"), str) or not 1 <= len(request["intent"].strip()) <= 4000:
            raise ValueError("bounded manipulation intent required")
        if any(not isinstance(request[key], str) or not 1 <= len(request[key]) <= 512 for key in request if key != "intent"):
            raise ValueError("invalid observed reference")
    elif body.get("skill") == "whole_body":
        (validate_reflex_request if "reflex" in request else validate_whole_body_request)(request)
    else:
        raise ValueError("unknown skill")
    return deepcopy(body)


class UnifiedState:
    def __init__(self, robot_id, scene_id, run_id, output, clock=time.monotonic, settings_file=None):
        self.robot_id, self.scene_id, self.run_id = robot_id, scene_id, run_id
        self.output = Path(output)
        self.output.mkdir(parents=True, exist_ok=True)
        self.clock, self.clock_id = clock, str(uuid.uuid4())
        self.lock, self.closed = threading.RLock(), threading.Event()
        self.description = None
        self.snapshot, self.audit_snapshot, self.frames = None, None, {}
        self.execution, self.seen_ids = None, set()
        self.events = (self.output / "events.jsonl").open("x")
        self.audit = (self.output / "audit.jsonl").open("x")
        self.phase = "authoring"
        self.shutdown_requested = False
        self.reflex_registry = None
        self.settings = deepcopy(DEFAULT_SETTINGS)
        self.settings_file = Path(settings_file) if settings_file else None
        self._settings_stamp, self._settings_poll = None, -math.inf
        self.active_render_quality = None
        self.pointcloud = None
        self.log_sampler = LogSampler()
        self.reload_settings(force=True)

    def update_settings(self, patch, source="host-http"):
        with self.lock:
            value = merge_settings(patch, self.settings)
            if value != self.settings:
                self.settings = value
                self.event("settings-updated", settings=value, source=source)
            return self.settings_status()

    def settings_status(self):
        with self.lock:
            return {"settings": deepcopy(self.settings), "activeRenderQuality": self.active_render_quality,
                "renderRestartRequired": self.active_render_quality is not None and
                    RENDER_PRESETS[self.settings["renderQuality"]]["observerSize"] != RENDER_PRESETS[self.active_render_quality]["observerSize"],
                "renderRestartReason": "Observer camera resolution changes at scene creation; cadence and lighting apply live."}

    def reload_settings(self, force=False):
        if self.settings_file is None or (not force and self.clock() - self._settings_poll < 1.0):
            return
        self._settings_poll = self.clock()
        try:
            stat = self.settings_file.stat()
            stamp = (stat.st_mtime_ns, stat.st_size)
            if stamp != self._settings_stamp:
                self.update_settings(json.loads(self.settings_file.read_text()), source="host-settings-file")
                self._settings_stamp = stamp
        except (OSError, ValueError, TypeError) as error:
            if force:
                raise ValueError("cannot load simulation settings file: " + str(error)) from error
            # Atomic host writes should not fail; if they do, retain the last
            # accepted settings and emit a bounded diagnostic, not a body stop.
            stamp = ("error", str(error))
            if self._settings_stamp != stamp:
                self._settings_stamp = stamp
                self.event("settings-file-error", error=str(error), retainedSettings=True)

    def enable_reflexes(self, workspace):
        self.reflex_registry = ReflexRegistry(workspace, self.event)

    def register_reflex(self, body):
        with self.lock:
            if self.reflex_registry is None:
                raise RuntimeError("robot workspace / low-reflex loading unavailable")
            result = self.reflex_registry.register(body)
            archive = self.output / "low-reflex-sources"
            archive.mkdir(exist_ok=True)
            target = archive / (result["sourceSha256"] + ".py")
            if not target.exists():
                target.write_bytes(self.reflex_registry.resolve(result)["source"])
            return result

    def unregister_reflex(self, body):
        with self.lock:
            if self.reflex_registry is None:
                raise RuntimeError("low-reflex loading unavailable")
            return self.reflex_registry.unregister(body)

    def measured_clock(self):
        return {"kind": "linux-monotonic", "clockId": self.clock_id, "capturedMonotonicMs": math.floor(self.clock() * 1000)}

    def event(self, kind, **payload):
        with self.lock:
            if kind == "robot-control" and not self.log_sampler.control_due(self.settings, self.clock()):
                return
            self.events.write(json.dumps({"event": kind, "capturedAtMs": int(time.time() * 1000), "clock": self.measured_clock(), **payload}, allow_nan=False) + "\n")
            self.events.flush()

    def status(self):
        if self.execution is None:
            return {"protocol": PROTOCOL, "status": "idle", "state": "idle", "resourcesReleased": True}
        return deepcopy({**{k: v for k, v in self.execution.items() if not k.startswith("_")}, "state": self.execution["status"]})

    def stream_health(self):
        now_ms = math.floor(self.clock() * 1000)
        values = []
        for name, (frame, _pixels) in self.frames.items():
            age = now_ms - frame["clock"]["capturedMonotonicMs"]
            values.append({"name": name, "ageMs": age, "maxAgeMs": 2000,
                "healthy": 0 <= age < 2000, "capturedAtMs": frame["capturedAtMs"], "sequence": frame["sequence"]})
        return values

    def execute(self, body):
        with self.lock:
            value = validate_execute(body, self.robot_id, int(time.time() * 1000))
            if self.description is None or self.snapshot is None:
                raise RuntimeError("backend not ready")
            if "skills" in self.description and value["skill"] not in self.description["skills"]:
                raise ValueError("skill not available in selected backend control mode")
            if self.execution is not None and not self.execution.get("resourcesReleased", False):
                raise RuntimeError("previous Core reservation has not been released")
            module = None
            if value["skill"] == "whole_body" and "reflex" in value["request"]:
                if self.reflex_registry is None:
                    raise ValueError("low-reflex loading unavailable")
                module = self.reflex_registry.resolve(value["request"]["reflex"])
                value["request"]["reflex"]["version"] = module["metadata"]["version"]
            episode_id = value["identity"]["episodeId"]
            if episode_id in self.seen_ids:
                raise ValueError("execution identity replay")
            self.seen_ids.add(episode_id)
            self.execution = {**value, "protocol": PROTOCOL, "executionId": str(uuid.uuid4()), "status": "active", "resourcesReleased": False,
                "controllerQuiescent": False, "reason": None, "policyQueriesAttempted": 0, "policyQueriesCompleted": 0,
                "nativeControlSteps": 0, "navigationControlSteps": 0, "wholeBodyControlSteps": 0, "holdControlSteps": 0, "physicsSteps": 0,
                "startedAtMs": int(time.time() * 1000), "_started": self.clock(), "_heartbeat": self.clock(), "_sequence": -1,
                "_deadline": self.clock() + (value["deadlineMs"] - int(time.time() * 1000)) / 1000}
            if module is not None:
                self.execution.update(_reflexModule=module, lowReflex=deepcopy(module["metadata"]), lowReflexTicks=0)
            self.phase = "admitted"
            self.event("execution-admitted", execution=self.status())
            return self.status()

    def require_identity(self, identity):
        if self.execution is None or identity != self.execution["identity"]:
            raise ValueError("wrong execution identity")

    def request_stop(self, reason, outcome="cancelled", hold_mode="measured-hold"):
        if hold_mode not in ("measured-hold", "commanded-upper-hold"):
            raise ValueError("unknown stop hold mode")
        e = self.execution
        # An urgent stop revokes a normal completion's preload-preserving hold,
        # even when the physical drain is already underway. Never downgrade it.
        escalate = e and e["status"] == "stopping" and e.get("holdMode") == "commanded-upper-hold" and hold_mode == "measured-hold"
        if e and (e["status"] == "active" or escalate):
            e.update(status="stopping", reason=reason, holdMode=hold_mode, _outcome=outcome, _stop_started=self.clock())
            self.phase = "draining"
            self.event("stop-requested", reason=reason, outcome=outcome, holdMode=hold_mode, escalated=bool(escalate), identity=e["identity"])

    def tick(self):
        with self.lock:
            e = self.execution
            if e and (e["status"] == "active" or (e["status"] == "stopping" and e.get("holdMode") == "commanded-upper-hold")):
                now = self.clock()
                if now - e["_heartbeat"] > 1.0:
                    self.request_stop("owner-heartbeat-expired", "failed")
                elif now > e["_deadline"] or (now - e["_started"]) * 1000 >= e["maxDurationMs"]:
                    self.request_stop("wall-budget-exhausted", "stopped")
                elif e["physicsSteps"] >= e["maxSimSteps"]:
                    self.request_stop("physics-budget-exhausted", "stopped")

    def control(self, body):
        with self.lock:
            if not isinstance(body, dict) or set(body) - {"protocol", "identity", "sequence", "command", "reason"} or body.get("protocol") != PROTOCOL:
                raise ValueError("invalid control envelope")
            self.require_identity(body.get("identity"))
            sequence = body.get("sequence")
            if type(sequence) is not int or sequence <= self.execution["_sequence"]:
                raise ValueError("stale control sequence")
            self.execution["_sequence"] = sequence
            command = body.get("command")
            if command == "heartbeat":
                self.execution["_heartbeat"] = self.clock()
            elif command == "cancel":
                self.request_stop(str(body.get("reason", "owner-cancel"))[:512])
            elif command != "status":
                raise ValueError("unknown control command")
            self.tick()
            return self.status()

    def finish_stopped(self, measurements):
        with self.lock:
            e = self.execution
            if e is None or e["status"] != "stopping":
                raise ValueError("measured stop has no stopping execution")
            e.update(status=e.get("_outcome", "stopped"), controllerQuiescent=True, measurements=deepcopy(measurements),
                stoppedAtMs=int(time.time() * 1000), evidenceRef="audit.jsonl")
            self.phase = "closed"
            self.event("controller-measured-quiescent", execution=self.status())

    def drain(self, body, acknowledge=False):
        with self.lock:
            if not isinstance(body, dict) or set(body) != {"identity"}:
                raise ValueError("drain accepts exact identity only")
            self.require_identity(body["identity"])
            if self.execution["status"] not in TERMINAL or not self.execution["controllerQuiescent"]:
                raise RuntimeError("physical drain pending")
            if acknowledge:
                self.execution["resourcesReleased"] = True
                self.event("core-release-acknowledged", identity=body["identity"])
            return {"protocol": "clawspine.unified-sim-drain.v1", "identity": deepcopy(body["identity"]),
                "executionId": self.execution["executionId"], "controllerQuiescent": True, "outcome": self.execution["status"],
                "capturedAtMs": int(time.time() * 1000), "evidenceRef": "audit.jsonl", "measurements": deepcopy(self.execution["measurements"]),
                "reason": self.execution.get("reason"),
                "resourcesReleased": self.execution["resourcesReleased"]}


def start_http(state, token_file, admin_token_file, port):
    actor_token = Path(token_file).read_text().strip()
    admin_token = Path(admin_token_file).read_text().strip()
    if len(actor_token) < 24 or len(admin_token) < 24 or actor_token == admin_token:
        raise ValueError("separate strong actor/admin tokens required")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def reply(self, status, value):
            data = json.dumps(value, allow_nan=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def authenticated(self, admin=False):
            expected = admin_token if admin else actor_token
            return hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + expected)

        def do_GET(self):
            split = urlsplit(self.path)
            admin = split.path == "/v1/audit-snapshot"
            if not self.authenticated(admin):
                self.reply(401, {"error": "unauthorized"})
                return
            frame = None
            code, value = 200, None
            with state.lock:
                if split.path == "/v1/describe" and state.description is not None:
                    value = deepcopy(state.description)
                    value["simulationSettings"] = state.settings_status()
                    value["clock"] = {"kind": "linux-monotonic", "clockId": state.clock_id, "nowMonotonicMs": math.floor(state.clock() * 1000)}
                elif split.path == "/v1/observe" and state.snapshot is not None:
                    value = deepcopy(state.snapshot)
                    value["execution"] = state.status() if state.execution else None
                    value["streams"] = state.stream_health()
                elif split.path == "/v1/low-reflexes":
                    value = state.reflex_registry.list() if state.reflex_registry else {"modules": [], "available": False}
                elif split.path == "/v1/settings":
                    value = state.settings_status()
                elif split.path == "/v1/pointcloud":
                    if not state.settings["privilegedInfo"] and not state.settings["observations"]["depth"]:
                        code, value = 403, {"error": "depth observation disabled"}
                    elif state.pointcloud is None:
                        code, value = 503, {"error": "actual calibrated depth not ready"}
                    else:
                        value = deepcopy(state.pointcloud)
                elif admin and state.audit_snapshot is not None:
                    value = deepcopy(state.audit_snapshot)
                elif split.path == "/v1/frame":
                    query = parse_qs(split.query)
                    kind, eye, resolution = (query.get(key, [fallback])[0] for key, fallback in
                                             (("kind", "rgb"), ("eye", "left"), ("resolution", "half")))
                    channel = {"rgb": "rgb", "depth": "depth", "third_person": "thirdPerson"}.get(kind)
                    try:
                        key = frame_key(kind, eye, resolution)
                    except ValueError:
                        code, value = 400, {"error": "invalid camera selector"}
                    else:
                        if channel and (state.settings["privilegedInfo"] or state.settings["observations"][channel]):
                            frame = deepcopy(state.frames.get(key))
                        else:
                            code, value = 403, {"error": "camera observation disabled"}
                    if frame is None and code == 200:
                        code, value = 404, {"error": "actual frame unavailable"}
                else:
                    code, value = (503 if state.description is None else 404), {"error": "not-ready" if state.description is None else "not-found"}
            # Network backpressure cannot hold the independent watchdog lock.
            if frame is None:
                self.reply(code, value)
                return
            metadata, pixels = frame
            self.send_response(200)
            self.send_header("Content-Type", "image/png" if metadata["encoding"] == "png" else "application/octet-stream")
            self.send_header("Content-Length", str(len(pixels)))
            for field, header in {"frameId": "Id", "sequence": "Sequence", "simTimeS": "Sim-Time-S", "capturedAtMs": "Captured-At-Ms", "width": "Width", "height": "Height", "encoding": "Encoding"}.items():
                self.send_header("X-Frame-" + header, str(metadata[field]))
            for field, header in {"kind": "Kind", "clockId": "Id", "capturedMonotonicMs": "Captured-Monotonic-Ms"}.items():
                self.send_header("X-Frame-Clock-" + header, str(metadata["clock"][field]))
            self.send_header("X-Frame-Captured-Monotonic-Ms", str(metadata["clock"]["capturedMonotonicMs"]))
            if metadata.get("episodeId"):
                self.send_header("X-Frame-Episode-Id", metadata["episodeId"])
            for field, header in (("intrinsics", "Intrinsics"), ("cameraPose", "Camera-Pose"), ("fov", "Fov")):
                if metadata.get(field):
                    self.send_header("X-Frame-" + header, json.dumps(metadata[field], separators=(",", ":"), allow_nan=False))
            for field, header in (("eye", "Eye"), ("sensorId", "Sensor-Id"), ("resolution", "Resolution"),
                                  ("stereoBaselineM", "Stereo-Baseline-M"), ("sampling", "Sampling"), ("depthSource", "Depth-Source")):
                if metadata.get(field) is not None:
                    self.send_header("X-Frame-" + header, str(metadata[field]))
            self.end_headers()
            self.wfile.write(pixels)

        def do_POST(self):
            # Settings are a human/launcher preference, not a model tool for
            # silently granting itself additional observation privileges.
            if not self.authenticated(admin=self.path == "/v1/settings"):
                self.reply(401, {"error": "unauthorized"})
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 1 <= length <= 16384:
                    raise ValueError("request exceeds bounded payload")
                body = json.loads(self.rfile.read(length))
                if self.path == "/v1/execute":
                    result = state.execute(body)
                elif self.path == "/v1/control":
                    result = state.control(body)
                elif self.path == "/v1/drain":
                    result = state.drain(body)
                elif self.path == "/v1/acknowledge-core-release":
                    result = state.drain(body, acknowledge=True)
                elif self.path == "/v1/low-reflex/register":
                    result = state.register_reflex(body)
                elif self.path == "/v1/low-reflex/unregister":
                    result = state.unregister_reflex(body)
                elif self.path == "/v1/settings":
                    result = state.update_settings(body)
                else:
                    self.reply(404, {"error": "not-found"})
                    return
                self.reply(200, result)
            except (ValueError, TypeError, KeyError) as error:
                self.reply(400, {"error": str(error)})
            except RuntimeError as error:
                self.reply(409, {"error": str(error)})

    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True, name="unified-sim-http").start()

    def watchdog():
        while not state.closed.wait(0.02):
            state.tick()

    threading.Thread(target=watchdog, daemon=True, name="unified-owner-watchdog").start()
    return server
