"""Simulator-independent single-episode lifecycle and trusted receipt builder.

This module does not open a socket, schedule a timer, run inference, acquire
Core locks, stop hardware, or publish commands. The adapter must share ONE
ControllerAuthority per robot, authenticate host controls, reserve all Core
resources before admission, and call tick() independently of blocking inference
at least every controller cycle. A stop_requested snapshot requires immediate
adapter/controller stop; holding the Python lease is not a hardware watchdog.

Only the pinned Arena mapping/WBC may turn model output into actions. No action
normalization, new controller, episode reset, or automatic retry lives here.
"""
from copy import deepcopy
from dataclasses import dataclass
from math import isfinite
from threading import Lock
from uuid import uuid4

from .evidence import ManipulationWitness, Sample, Thresholds
from .protocol import (ControlMessage, EpisodeAdmission, EpisodeIdentity, HEARTBEAT_TIMEOUT_S,
                       MeasuredObjectPose, ManipulationGoal, PolicyProvenance, RECEIPT_PROTOCOL,
                       RESOURCES, identifier)


@dataclass(frozen=True)
class AuthorityLease:
    identity: EpisodeIdentity
    core_reservation_id: str
    lease_id: str
    resources: tuple[str, ...] = RESOURCES


class ControllerAuthority:
    """One in-process actuator authority; not a substitute for Core/OS locking.

    Keep this object alive for the runner lifetime. Historical IDs deliberately
    remain consumed after release, preventing another episode under the same HR
    admission. Recovery after process restart needs the host's durable run store.
    """
    def __init__(self, robot_id: str):
        self.robot_id = identifier(robot_id, "robotId")
        self._lease: AuthorityLease | None = None
        self._used_runs: set[str] = set()
        self._used_episodes: set[str] = set()
        self._used_invocations: set[str] = set()
        self._lock = Lock()

    @property
    def lease(self) -> AuthorityLease | None:
        with self._lock:
            return self._lease

    def acquire(self, admission: EpisodeAdmission) -> AuthorityLease:
        with self._lock:
            return self._acquire(admission)

    def _acquire(self, admission: EpisodeAdmission) -> AuthorityLease:
        identity = admission.identity
        if self._lease is not None:
            raise ValueError("chassis, arms, and hands already have an episode authority")
        if identity.robot_id != self.robot_id:
            raise ValueError("authority belongs to another robot")
        if (identity.run_id in self._used_runs or identity.episode_id in self._used_episodes
                or identity.physical_invocation_id in self._used_invocations):
            raise ValueError("one episode per run: previously admitted identity cannot reset or retry")
        lease = AuthorityLease(identity, admission.core_reservation_id, str(uuid4()))
        self._used_runs.add(identity.run_id)
        self._used_episodes.add(identity.episode_id)
        self._used_invocations.add(identity.physical_invocation_id)
        self._lease = lease
        return lease

    def _release(self, lease: AuthorityLease) -> None:
        with self._lock:
            if self._lease != lease:
                raise ValueError("foreign or already released controller lease")
            self._lease = None


@dataclass(frozen=True)
class ReleaseAcknowledgement:
    """Host-only observations after physical stop and independent Core release.

    Never deserialize this from a model or ordinary control message. The host
    must query its controller and Core owner, not echo the desired flags.
    """
    lease: AuthorityLease
    controller_quiescent: bool
    core_resources_released: bool

    def __post_init__(self):
        if not isinstance(self.lease, AuthorityLease):
            raise ValueError("typed controller lease required")
        if type(self.controller_quiescent) is not bool or type(self.core_resources_released) is not bool:
            raise ValueError("release acknowledgements require observed booleans")


@dataclass(frozen=True)
class PolicyQueryTicket:
    """One host-started inference, not a model-provided counter or action buffer."""
    lease: AuthorityLease
    sequence: int


class BoundedEpisode:
    """One host-admitted complete approach/pick/carry/place transaction.

    Serialize calls on the runner's control loop; inference runs outside that
    loop so tick/cancel remain responsive. Only ControllerAuthority is thread-safe.
    """
    def __init__(self, admission: EpisodeAdmission, *, authority: ControllerAuthority,
                 approved_goal: ManipulationGoal, expected_policy: PolicyProvenance,
                 now_s: float, thresholds: Thresholds = Thresholds()):
        if not isinstance(admission, EpisodeAdmission):
            raise ValueError("typed host admission required")
        if admission.goal != approved_goal or admission.policy != expected_policy:
            raise ValueError("goal or exact pinned policy differs from host approval")
        self._validate_time(now_s)
        self._witness = ManipulationWitness(episode_id=admission.identity.episode_id, thresholds=thresholds)
        self.admission = admission
        self._authority = authority
        self.lease = authority.acquire(admission)
        self.state = "active"
        self.stop_reason: str | None = None
        self._outcome: str | None = None
        self._clock = now_s
        self._last_heartbeat = now_s
        self._deadline = now_s + admission.max_duration_ms / 1000
        self._last_sequence = 0
        self._last_sample_received: float | None = None
        self._policy_queries = 0
        self._pending_query: PolicyQueryTicket | None = None
        self._sim_steps = 0
        self._receipt: dict | None = None

    @staticmethod
    def _validate_time(now_s: float) -> None:
        if type(now_s) not in (float, int) or not isfinite(now_s) or now_s < 0:
            raise ValueError("host monotonic time must be finite and non-negative")

    def _stop(self, outcome: str, reason: str) -> None:
        if self.state in ("completed", "cancelled", "failed"):
            return
        # Failure/cancellation can revoke a pending successful finish, never vice versa.
        if self._outcome not in ("failed", "cancelled") or outcome == "failed":
            self._outcome, self.stop_reason = outcome, reason
        self.state = "stopping"

    def tick(self, now_s: float) -> dict:
        """Use local time, never a peer's supplied timestamp. Late heartbeats cannot revive."""
        try:
            self._validate_time(now_s)
            if now_s < self._clock:
                raise ValueError("host monotonic clock regressed")
        except ValueError:
            self._stop("failed", "invalid_host_clock")
            raise
        self._clock = now_s
        if self.state in ("active", "stopping"):
            if now_s >= self._deadline:
                self._stop("failed", "episode_deadline_exceeded")
            elif now_s - self._last_heartbeat >= HEARTBEAT_TIMEOUT_S:
                self._stop("failed", "owner_heartbeat_expired")
        return self.snapshot()

    def control(self, message: ControlMessage, *, now_s: float) -> dict:
        if not isinstance(message, ControlMessage) or message.identity != self.admission.identity:
            raise ValueError("foreign episode control")
        if message.sequence <= self._last_sequence:
            raise ValueError("replayed or out-of-order control sequence")
        self.tick(now_s)
        self._last_sequence = message.sequence
        if message.command == "heartbeat" and self.state in ("active", "stopping"):
            # Updating bookkeeping after expiry cannot change the failed outcome.
            self._last_heartbeat = now_s
        elif message.command == "cancel":
            self._stop("cancelled", "owner_cancelled: " + message.reason)
        return self.snapshot()

    def require_action_authority(self, *, now_s: float) -> AuthorityLease:
        self.tick(now_s)
        if self.state != "active" or self._authority.lease != self.lease:
            raise ValueError("episode has no active action authority; adapter must stop")
        if self._witness.initial is None:
            raise ValueError("initial measured physical baseline is required before policy/actions")
        if self._last_sample_received is None or now_s - self._last_sample_received >= HEARTBEAT_TIMEOUT_S:
            self._stop("failed", "physical_sample_stale")
            raise ValueError("fresh physical observations required; adapter must stop")
        if self._sim_steps >= self.admission.max_sim_steps:
            self._stop("failed", "simulation_step_budget_exceeded")
            raise ValueError("simulation step budget exhausted; adapter must stop")
        return self.lease

    def begin_policy_query(self, *, now_s: float) -> PolicyQueryTicket:
        self.require_action_authority(now_s=now_s)
        if self._pending_query is not None:
            raise ValueError("only one policy query may be in flight")
        if self._policy_queries >= self.admission.max_policy_queries:
            self._stop("failed", "policy_query_budget_exceeded")
            raise ValueError("policy query budget exhausted")
        self._pending_query = PolicyQueryTicket(self.lease, self._policy_queries + 1)
        return self._pending_query

    def policy_query_completed(self, ticket: PolicyQueryTicket, observed_policy: PolicyProvenance, *, now_s: float) -> None:
        """Called by the pinned inference adapter only after an actual successful query.

        A predicted chunk is never a physical observation. The caller must check
        require_action_authority() again immediately before applying any output.
        """
        self.require_action_authority(now_s=now_s)
        if self._pending_query is None or ticket != self._pending_query:
            raise ValueError("foreign, unstarted, or repeated policy query completion")
        if observed_policy != self.admission.policy:
            self._stop("failed", "policy_provenance_changed")
            raise ValueError("actual policy identity differs from pinned admission")
        self._policy_queries += 1
        self._pending_query = None

    def observe(self, sample: Sample, *, now_s: float) -> None:
        """Trusted simulator measurements; remains open while stopping to observe settling."""
        self.tick(now_s)
        if self.state not in ("active", "stopping"):
            raise ValueError("terminal episode cannot accept samples or reset")
        try:
            if not isinstance(sample, Sample):
                raise ValueError("typed measured physical sample required")
            initial = self._witness.initial
            if initial is not None and sample.policy_query_count != initial.policy_query_count + self._policy_queries:
                raise ValueError("physical sample query counter differs from actual episode queries")
            self._witness.add(sample)
        except (ValueError, TypeError):
            self._stop("failed", "invalid_physical_witness")
            raise
        if initial is not None:
            self._sim_steps += 1
        self._last_sample_received = now_s
        if self._sim_steps > self.admission.max_sim_steps:
            self._stop("failed", "simulation_step_budget_exceeded")

    def request_finish(self, *, now_s: float) -> None:
        """Stop policy execution before collecting final placement/stop/release evidence."""
        self.tick(now_s)
        if self.state != "active":
            raise ValueError("only an active non-cancelled episode may request successful finish")
        if self._pending_query is not None:
            raise ValueError("finish requires policy inference quiescence")
        self._stop("completed", "finish_requested")

    def fail(self, reason: str, *, now_s: float) -> None:
        identifier(reason, "failure reason")
        self.tick(now_s)
        self._stop("failed", reason)

    def acknowledge_release(self, acknowledgement: ReleaseAcknowledgement, *, now_s: float,
                            completed_at_ms: int, object_pose: MeasuredObjectPose | None = None,
                            evidence_ref: str | None = None) -> dict | None:
        """Only after the adapter observes controller stop AND independent Core release.

        A cancelled/failed episode may safely release authority but never receive
        a completed receipt, even if delayed physics or inference later succeeds.
        """
        self.tick(now_s)
        if self.state != "stopping":
            raise ValueError("release requires a stopping episode")
        if (not isinstance(acknowledgement, ReleaseAcknowledgement) or acknowledgement.lease != self.lease
                or not acknowledgement.controller_quiescent or not acknowledgement.core_resources_released):
            raise ValueError("exact controller stop and Core release acknowledgement required")
        latest, limits = self._witness.latest, self._witness.thresholds
        if (latest is None or self._last_sample_received is None
                or now_s - self._last_sample_received >= HEARTBEAT_TIMEOUT_S
                or latest.robot_linear_speed_mps > limits.max_settled_speed_mps
                or latest.robot_angular_speed_rps > limits.max_settled_angular_speed_rps
                or latest.upper_body_max_joint_speed_rps > limits.max_settled_upper_joint_speed_rps):
            raise ValueError("fresh independently measured whole-body stop required before release")
        receipt = None
        if self._outcome == "completed":
            witness = self._witness.result()
            if not witness["ok"] or self._policy_queries <= 0:
                raise ValueError("physical grasp/carry/placement/release witness incomplete")
            if not isinstance(object_pose, MeasuredObjectPose) or object_pose.position != latest.object_position:
                raise ValueError("original measured object pose must match the latest physical sample")
            identifier(evidence_ref, "evidenceRef")
            if type(completed_at_ms) is not int or not 0 <= completed_at_ms <= 9007199254740991:
                raise ValueError("completedAtMs must be epoch milliseconds")
            identity, goal = self.admission.identity, self.admission.goal
            receipt = {"protocol": RECEIPT_PROTOCOL, "runId": identity.run_id, "robotId": identity.robot_id,
                       "sourceSessionId": identity.source_session_id, "episodeId": identity.episode_id,
                       "physicalInvocationId": identity.physical_invocation_id, "status": "completed",
                       "objectId": goal.object_id, "sourceId": goal.source_id, "destinationId": goal.destination_id,
                       "state": {"objectPose": object_pose.to_wire(), "grasp": "released",
                                 "placement": "at_destination", "robotMotion": "stopped"},
                       "policy": self.admission.policy.to_wire(), "evidenceRef": evidence_ref,
                       "completedAtMs": completed_at_ms,
                       "verification": {"graspObserved": True, "placementObserved": True,
                                        "releaseObserved": True, "robotStopped": True, "resourcesReleased": True}}
        self._authority._release(self.lease)
        self.state = self._outcome
        self._receipt = receipt
        return deepcopy(receipt)

    @property
    def receipt(self) -> dict | None:
        return deepcopy(self._receipt)

    def snapshot(self) -> dict:
        return {"protocol": "clawspine.vla-episode-state.v1", "identity": self.admission.identity.to_wire(),
                "state": self.state, "stopRequested": self.state == "stopping", "stopReason": self.stop_reason,
                "policyQueryCount": self._policy_queries, "simSteps": self._sim_steps,
                "policyQueryInFlight": self._pending_query is not None,
                "resources": list(RESOURCES), "resourcesReleased": self._authority.lease != self.lease,
                "policy": self.admission.policy.to_wire(), "witness": self._witness.result()}
