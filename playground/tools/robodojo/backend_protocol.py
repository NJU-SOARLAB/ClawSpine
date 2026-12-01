"""Authenticated RoboDojo transport; simulator operations stay on its main thread.

This module deliberately has no simulator or numerical dependencies. The public
API contains robot observations/execution receipts only. Benchmark outcome is
stored separately and served only with the outer evaluator's credential.
"""
from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hmac
import json
import math
import queue
import re
import threading
import time


CAMERAS = ("cam_head", "cam_left_wrist", "cam_right_wrist")
JOINT_DIMS = {f"{side}_{part}_joint_state": dim for side in ("left", "right")
              for part, dim in (("arm", 6), ("ee", 1))}
EE_DIMS = {f"{side}_{part}": dim for side in ("left", "right")
           for part, dim in (("ee_pose", 7), ("ee_joint_state", 1))}


def validate_action_request(payload, max_chunk=250, ee_enabled=True):
    if not isinstance(payload, dict) or set(payload) != {"requestId", "actions"}:
        raise ValueError("Expected exactly requestId and actions")
    request_id = payload["requestId"]
    if not isinstance(request_id, str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", request_id):
        raise ValueError("Invalid requestId")
    actions = payload["actions"]
    if not isinstance(actions, list) or not 1 <= len(actions) <= max_chunk:
        raise ValueError(f"actions must contain 1–{max_chunk} control targets")
    for action in actions:
        if not isinstance(action, dict):
            raise ValueError("Each action must be a robot target object")
        if set(action) == set(JOINT_DIMS):
            dims = JOINT_DIMS
        elif ee_enabled and set(action) == set(EE_DIMS):
            dims = EE_DIMS
        else:
            raise ValueError("Expected complete dual_x5 joint targets or supported world EE targets")
        for key, dim in dims.items():
            values = action[key]
            if (not isinstance(values, list) or len(values) != dim or
                any(isinstance(x, bool) or not isinstance(x, (int, float)) or not math.isfinite(x) for x in values)):
                raise ValueError(f"{key} must contain {dim} finite numbers")
            if key.endswith("ee_joint_state") and not 0 <= values[0] <= 1:
                raise ValueError("Gripper opening must be normalized to [0,1]")
            if key.endswith("ee_pose") and not math.isclose(sum(x*x for x in values[3:]), 1, abs_tol=0.02):
                raise ValueError("EE quaternion [qw,qx,qy,qz] must have unit norm")
    return deepcopy(payload)


@dataclass
class ActionJob:
    payload: dict
    done: threading.Event = field(default_factory=threading.Event)
    cancel: threading.Event = field(default_factory=threading.Event)
    receipt: dict | None = None


class EpisodeController:
    """Thread-safe mailbox with idempotent admission and truthful drain state."""
    def __init__(self, *, ee_enabled=True, max_chunk=250, request_timeout=180):
        self.lock = threading.RLock()
        self.changed = threading.Condition(self.lock)
        self.queue = queue.Queue(maxsize=8)
        self.jobs = {}
        self.cancelled_ids = set()
        self.active = None
        self.ready = False
        self.stopped = False
        self.episode_ended = False
        self.finish_requested = threading.Event()
        self.stop_reason = None
        self.observation = None
        self.evaluation = {"taskSuccess": None, "finalized": False}
        self.executed = 0
        self.simulated_seconds = 0.0
        self.request_timeout = request_timeout
        self.capabilities = {"actionModes": ["joint", "ee"] if ee_enabled else ["joint"],
                             "maxChunkSize": max_chunk, "controlFrequencyHz": 25,
                             "cameras": list(CAMERAS), "eePoseFrame": "world",
                             "eePoseOrder": ["x", "y", "z", "qw", "qx", "qy", "qz"]}

    def state(self):
        with self.lock:
            pending = sum(not j.done.is_set() and j is not self.active for j in self.jobs.values())
            return {"schema": "clawspine.robodojo.state.v1", "embodiment": "dual_x5",
                    "clockMode": "stepped-on-control; physics paused between control calls",
                    "releaseMeaning": "action queue drained; joint velocity is not asserted zero",
                    "ready": self.ready, "stopped": self.stopped, "episodeEnded": self.episode_ended,
                    "activeRequestId": self.active.payload["requestId"] if self.active else None,
                    "queuedRequests": pending, "drained": self.active is None and pending == 0,
                    "resourceReleased": self.active is None and pending == 0,
                    "executedControlCalls": self.executed, "simulatedSeconds": self.simulated_seconds,
                    "stopReason": self.stop_reason, "capabilities": deepcopy(self.capabilities)}

    def observe(self):
        with self.lock:
            if self.observation is None:
                raise RuntimeError("Robot observation is not ready")
            return {**deepcopy(self.observation), "execution": self.state()}

    def publish(self, observation, executed, simulated_seconds, *, ended=False):
        with self.lock:
            self.observation = deepcopy(observation)
            self.executed = executed
            self.simulated_seconds = simulated_seconds
            self.episode_ended = ended
            self.ready = True
            self.changed.notify_all()

    def submit(self, payload):
        payload = validate_action_request(payload, self.capabilities["maxChunkSize"], "ee" in self.capabilities["actionModes"])
        with self.lock:
            previous = self.jobs.get(payload["requestId"])
            if previous:
                if previous.payload != payload:
                    raise ValueError("requestId is already associated with different targets")
                return previous
            if payload["requestId"] in self.cancelled_ids:
                job = ActionJob(payload)
                self.jobs[payload["requestId"]] = job
                self.complete(job, status="cancelled", reason="request-cancelled-before-admission")
                return job
            if not self.ready or self.stopped or self.episode_ended or self.finish_requested.is_set():
                raise RuntimeError("Action admission closed: robot not ready, stopped, or episode ended")
            job = ActionJob(payload)
            try:
                self.queue.put_nowait(job)
            except queue.Full as error:
                raise RuntimeError("Robot action queue is full") from error
            self.jobs[payload["requestId"]] = job
            return job

    def next_job(self, timeout=0.1):
        try:
            job = self.queue.get(timeout=timeout)
        except queue.Empty:
            return None
        with self.lock:
            if job.done.is_set():
                return None
            self.active = job
            return job

    def complete(self, job, *, status, executed=0, simulated_seconds=0.0, reason=None, extra=None):
        with self.lock:
            if job.done.is_set():
                return job.receipt
            if self.active is job:
                self.active = None
            receipt = {"requestId": job.payload["requestId"], "status": status,
                       "requestedControlCalls": len(job.payload["actions"]),
                       "executedControlCalls": executed, "simulatedSeconds": simulated_seconds,
                       "resourceReleased": True}
            if reason:
                receipt["reason"] = reason
            if extra:
                receipt.update(extra)
            job.receipt = receipt
            job.done.set()
            receipt["state"] = self.state()
            receipt["drained"] = receipt["state"]["drained"]
            self.changed.notify_all()
            return receipt

    def cancel_request(self, request_id):
        with self.lock:
            if not isinstance(request_id, str) or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", request_id):
                raise ValueError("Invalid requestId")
            job = self.jobs.get(request_id)
            if not job:
                # Cancellation can outrun its request on another TCP connection.
                # A tombstone prevents a late request from gaining authority.
                self.cancelled_ids.add(request_id)
                job = ActionJob({"requestId": request_id, "actions": []})
                self.complete(job, status="cancelled", reason="request-cancelled-before-admission")
                return job
            job.cancel.set()
            if self.active is not job and not job.done.is_set():
                self.complete(job, status="cancelled", reason="request-cancelled-before-execution")
            return job

    def stop(self, reason="stop-requested"):
        with self.lock:
            self.stopped = True
            self.stop_reason = str(reason)[:256]
            for job in self.jobs.values():
                if job.done.is_set():
                    continue
                job.cancel.set()
                if job is not self.active:
                    self.complete(job, status="cancelled", reason=self.stop_reason)
            self.changed.notify_all()

    def drain(self, timeout=None):
        deadline = time.monotonic() + (self.request_timeout if timeout is None else timeout)
        with self.changed:
            while not self.state()["drained"]:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                self.changed.wait(remaining)
            return True

    def resume(self):
        with self.lock:
            if not self.ready or not self.state()["drained"] or self.episode_ended or self.finish_requested.is_set():
                raise RuntimeError("Resume requires a ready, drained, unfinished episode")
            self.stopped = False
            self.stop_reason = None
            return self.state()


def start_http(controller, host, port, public_token, admin_token):
    if host != "127.0.0.1":
        raise ValueError("Robot transport binds to loopback only")
    if not public_token or not admin_token or public_token == admin_token:
        raise ValueError("Distinct nonempty actor and evaluator credentials are required")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def send(self, code, value):
            data = json.dumps(value, allow_nan=False).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                self.wfile.write(data)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def authenticate(self):
            expected = admin_token if self.path in ("/evaluation", "/finish") else public_token
            valid = hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + expected)
            if not valid:
                self.send(401, {"error": "Unauthorized"})
            return valid

        def do_GET(self):
            if not self.authenticate():
                return
            if self.path == "/health":
                self.send(200, controller.state())
            elif self.path == "/state":
                with controller.lock:
                    observation = controller.observation or {}
                    self.send(200, {**controller.state(), "state": deepcopy(observation.get("state", {})),
                                    "capturedAtMs": observation.get("capturedAtMs")})
            elif self.path == "/observation":
                try:
                    self.send(200, controller.observe())
                except RuntimeError as error:
                    self.send(503, {"error": str(error)})
            elif self.path == "/evaluation":
                with controller.lock:
                    self.send(200, deepcopy(controller.evaluation))
            else:
                self.send(404, {"error": "Unknown route"})

        def do_POST(self):
            if not self.authenticate():
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 2_000_000:
                    raise ValueError("JSON body length must be 1–2000000 bytes")
                body = json.loads(self.rfile.read(length), parse_constant=lambda _: (_ for _ in ()).throw(ValueError("Nonfinite JSON")))
                if not isinstance(body, dict):
                    raise ValueError("Expected JSON object")
                if self.path == "/action":
                    job = controller.submit(body)
                    if not job.done.wait(controller.request_timeout):
                        controller.cancel_request(job.payload["requestId"])
                        self.send(504, {"error": "Action timed out; cancellation requested", "requestId": job.payload["requestId"],
                                        "resourceReleased": job.done.is_set(), "state": controller.state()})
                    else:
                        self.send(200, job.receipt)
                elif self.path == "/cancel":
                    job = controller.cancel_request(body.get("requestId"))
                    if not job.done.wait(controller.request_timeout):
                        self.send(504, {"error": "Cancellation pending", "resourceReleased": False, "state": controller.state()})
                    else:
                        self.send(200, job.receipt)
                elif self.path in ("/stop", "/finish"):
                    controller.stop(body.get("reason", "episode-finished" if self.path == "/finish" else "stop-requested"))
                    drained = controller.drain()
                    if self.path == "/finish" and drained:
                        controller.finish_requested.set()
                    self.send(200 if drained else 504, controller.state())
                elif self.path == "/resume":
                    self.send(200, controller.resume())
                else:
                    self.send(404, {"error": "Unknown route"})
            except (ValueError, TypeError) as error:
                self.send(400, {"error": str(error)})
            except RuntimeError as error:
                self.send(409, {"error": str(error), "state": controller.state()})

    server = ThreadingHTTPServer((host, port), Handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True, name="robodojo-http").start()
    return server
