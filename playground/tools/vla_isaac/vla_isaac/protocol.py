"""Bounded VLA host/runner messages, not an IPC server or actuator interface.

The transport must authenticate its peer and create the admission from trusted
Core context. Identity checks below do not turn model-supplied IDs into authority.
No wire message can supply action chunks, policy substitutions, resets, physical
witnesses, or resource-release acknowledgements.
"""
from base64 import urlsafe_b64encode
from dataclasses import dataclass
from hashlib import sha256
import json
from math import isfinite, sqrt
import re


PROTOCOL = "clawspine.vla-episode.v1"
RECEIPT_PROTOCOL = "clawspine.manipulation-execution-receipt.v1"
RESOURCES = ("chassis", "arms", "hands")
HEARTBEAT_TIMEOUT_S = 1.0
MAX_MESSAGE_BYTES = 16384


def identifier(value: str, label: str) -> str:
    if (not isinstance(value, str) or not value.strip() or len(value) > 256
            or any(ord(char) < 32 or ord(char) == 127 for char in value)):
        raise ValueError(f"{label} must be 1-256 printable characters")
    return value


def positive_integer(value: int, label: str, maximum: int) -> int:
    if type(value) is not int or not 0 < value <= maximum:
        raise ValueError(f"{label} must be a positive integer at most {maximum}")
    return value


def stable_manipulation_session_id(robot_id: str) -> str:
    """Match stableAgentSessionId(robotId, 'hr-manipulation') exactly."""
    identifier(robot_id, "robotId")
    robot = robot_id.encode("utf-8")
    digest = sha256(str(len(robot)).encode("ascii") + b":" + robot + b"hr-manipulation").digest()
    return "clawspine:" + urlsafe_b64encode(digest).decode("ascii").rstrip("=")


@dataclass(frozen=True)
class EpisodeIdentity:
    robot_id: str
    owner_id: str
    run_id: str
    source_session_id: str
    episode_id: str
    physical_invocation_id: str

    def __post_init__(self):
        for key, value in vars(self).items():
            identifier(value, key)
        if self.source_session_id != stable_manipulation_session_id(self.robot_id):
            raise ValueError("sourceSessionId must be the robot's stable Manipulation HR Session")

    def to_wire(self) -> dict:
        return dict(zip(("robotId", "ownerId", "runId", "sourceSessionId", "episodeId", "physicalInvocationId"),
                        vars(self).values()))


@dataclass(frozen=True)
class ManipulationGoal:
    """One approved approach/pick/carry/place task, not four independent motions."""
    task_id: str
    object_id: str
    source_id: str
    destination_id: str

    def __post_init__(self):
        for key, value in vars(self).items():
            identifier(value, key)
        if self.source_id == self.destination_id:
            raise ValueError("source and destination must differ")


@dataclass(frozen=True)
class PolicyProvenance:
    provider: str
    model: str
    checkpoint_sha256: str
    controller: str
    embodiment: str
    execution_mode: str

    def __post_init__(self):
        for key, value in vars(self).items():
            identifier(value, key)
        if not re.fullmatch(r"[0-9a-f]{64}", self.checkpoint_sha256):
            raise ValueError("checkpointSha256 must be the exact lowercase SHA-256")
        if self.execution_mode not in ("live", "test"):
            raise ValueError("executionMode must explicitly be live or test")

    def to_wire(self) -> dict:
        return {"provider": self.provider, "model": self.model, "checkpointSha256": self.checkpoint_sha256,
                "controller": self.controller, "embodiment": self.embodiment, "executionMode": self.execution_mode}


@dataclass(frozen=True)
class EpisodeAdmission:
    """Host-only admission after target, intent, and Core resource authorization.

    The owning host selects budgets/provenance; there is deliberately no generic
    from-JSON admission constructor or model-facing raw-policy execution entry.
    """
    identity: EpisodeIdentity
    goal: ManipulationGoal
    policy: PolicyProvenance
    core_reservation_id: str
    max_duration_ms: int = 180000
    max_sim_steps: int = 36000
    max_policy_queries: int = 1000

    def __post_init__(self):
        if not isinstance(self.identity, EpisodeIdentity) or not isinstance(self.goal, ManipulationGoal):
            raise ValueError("typed host identity and goal are required")
        if not isinstance(self.policy, PolicyProvenance):
            raise ValueError("typed pinned policy provenance is required")
        identifier(self.core_reservation_id, "coreReservationId")
        positive_integer(self.max_duration_ms, "maxDurationMs", 600000)
        positive_integer(self.max_sim_steps, "maxSimSteps", 100000)
        positive_integer(self.max_policy_queries, "maxPolicyQueries", 10000)


@dataclass(frozen=True)
class MeasuredObjectPose:
    frame: str
    position: tuple[float, float, float]
    orientation: tuple[float, float, float, float]

    def __post_init__(self):
        identifier(self.frame, "frame")
        if (not isinstance(self.position, tuple) or len(self.position) != 3
                or not isinstance(self.orientation, tuple) or len(self.orientation) != 4
                or not all(type(value) in (int, float) and isfinite(value)
                           for value in self.position + self.orientation)):
            raise ValueError("measured object pose must contain finite immutable vectors")
        if abs(sqrt(sum(value * value for value in self.orientation)) - 1) > 0.001:
            raise ValueError("measured object orientation must be a unit quaternion")

    def to_wire(self) -> dict:
        return {"frame": self.frame, "position": dict(zip("xyz", self.position)),
                "orientation": dict(zip("xyzw", self.orientation))}


@dataclass(frozen=True)
class ControlMessage:
    identity: EpisodeIdentity
    command: str
    sequence: int
    reason: str | None = None

    def __post_init__(self):
        if not isinstance(self.identity, EpisodeIdentity):
            raise ValueError("typed episode identity is required")
        if self.command not in ("heartbeat", "cancel", "status"):
            raise ValueError("only heartbeat, cancel, and status are control messages")
        positive_integer(self.sequence, "sequence", 9007199254740991)
        if self.command == "cancel":
            identifier(self.reason, "cancel reason")
        elif self.reason is not None:
            raise ValueError("reason is only valid for cancel")

    def to_wire(self) -> dict:
        result = {"protocol": PROTOCOL, "identity": self.identity.to_wire(),
                  "command": self.command, "sequence": self.sequence}
        if self.reason is not None:
            result["reason"] = self.reason
        return result


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON object key")
        result[key] = value
    return result


def _reject_constant(_value):
    raise ValueError("non-finite JSON constant")


def decode_control_message(payload: bytes, *, expected_identity: EpisodeIdentity) -> ControlMessage:
    """Strict bounded JSON decoding after transport peer authentication.

    Identity equality is full binding, not just runId. Sequence replay checks
    belong to the live episode; decoding never renews a lease or executes work.
    """
    if not isinstance(payload, bytes) or not payload or len(payload) > MAX_MESSAGE_BYTES:
        raise ValueError("control message must be bounded non-empty UTF-8 bytes")
    try:
        data = json.loads(payload.decode("utf-8"), object_pairs_hook=_unique_object, parse_constant=_reject_constant)
    except (UnicodeDecodeError, json.JSONDecodeError, RecursionError) as error:
        raise ValueError("invalid control JSON") from error
    if not isinstance(data, dict):
        raise ValueError("control message must be an object")
    required = {"protocol", "identity", "command", "sequence"}
    if data.get("command") == "cancel":
        required.add("reason")
    if set(data) != required or data["protocol"] != PROTOCOL:
        raise ValueError("unknown fields or protocol in control message")
    if data["identity"] != expected_identity.to_wire():
        raise ValueError("foreign episode identity")
    return ControlMessage(expected_identity, data["command"], data["sequence"], data.get("reason"))
