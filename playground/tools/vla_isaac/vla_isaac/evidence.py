"""Physical demo evidence, independent of assistant prose and model predictions.

The simulator adapter must supply measured contacts/poses, not desired commands.
Absent data never proves a grasp. This is an acceptance witness, not a learned
Safety Intent Kernel and not a per-actuator semantic safety gate.
"""
from dataclasses import dataclass
from math import dist, isfinite


@dataclass(frozen=True)
class Sample:
    sim_time_s: float
    robot_position: tuple[float, float, float]
    object_position: tuple[float, float, float]
    object_speed_mps: float
    robot_linear_speed_mps: float
    robot_angular_speed_rps: float
    upper_body_max_joint_speed_rps: float
    left_grasp_contact_n: float
    right_grasp_contact_n: float
    destination_contact_n: float
    object_contained: bool
    object_dynamic: bool
    gravity_enabled: bool
    attachment_present: bool
    policy_query_count: int


@dataclass(frozen=True)
class Thresholds:
    min_lift_m: float = 0.03
    grasp_hold_s: float = 0.25
    min_contact_n: float = 0.1
    min_transport_m: float = 0.5
    max_settled_speed_mps: float = 0.1
    max_settled_angular_speed_rps: float = 0.2
    max_settled_upper_joint_speed_rps: float = 0.2
    release_settle_s: float = 0.5
    max_sample_gap_s: float = 0.15


class ManipulationWitness:
    """One admission, one physical episode; resets and stale sample gaps fail closed."""

    def __init__(self, *, episode_id: str, thresholds: Thresholds = Thresholds()):
        if not episode_id:
            raise ValueError("episode identity is required")
        for value in vars(thresholds).values():
            if isinstance(value, bool) or not isfinite(value) or value <= 0:
                raise ValueError("witness thresholds must be finite and positive")
        self.episode_id = episode_id
        self.thresholds = thresholds
        self.initial: Sample | None = None
        self.latest: Sample | None = None
        self._grasp_since: float | None = None
        self._release_since: float | None = None
        self.grasp_verified = False
        self._carry_origin: Sample | None = None
        self._carry_segment_verified = False
        self.max_lift_m = 0.0
        self.max_robot_travel_m = 0.0
        self.max_object_travel_m = 0.0
        self.max_contact_carry_m = 0.0
        self.invalid_reason: str | None = None

    def add(self, sample: Sample) -> None:
        if self.invalid_reason is not None:
            raise ValueError(self.invalid_reason)
        try:
            self._validate(sample)
            if self.initial is None:
                self.initial = sample
            previous = self.latest
            if previous is not None:
                gap = sample.sim_time_s - previous.sim_time_s
                if gap <= 0 or gap > self.thresholds.max_sample_gap_s:
                    raise ValueError("non-monotonic or missing physical sample interval")
                if sample.policy_query_count < previous.policy_query_count:
                    raise ValueError("policy counter reset inside an episode")
            self.latest = sample
            origin = self.initial
            lift = sample.object_position[2] - origin.object_position[2]
            self.max_lift_m = max(self.max_lift_m, lift)
            self.max_robot_travel_m = max(self.max_robot_travel_m, dist(sample.robot_position[:2], origin.robot_position[:2]))
            self.max_object_travel_m = max(self.max_object_travel_m, dist(sample.object_position[:2], origin.object_position[:2]))
            contact = sample.left_grasp_contact_n >= self.thresholds.min_contact_n and sample.right_grasp_contact_n >= self.thresholds.min_contact_n
            if lift >= self.thresholds.min_lift_m and contact and sample.policy_query_count > origin.policy_query_count:
                self._grasp_since = sample.sim_time_s if self._grasp_since is None else self._grasp_since
                if sample.sim_time_s - self._grasp_since >= self.thresholds.grasp_hold_s:
                    self.grasp_verified = True
                    if not self._carry_segment_verified:
                        self._carry_origin = sample
                        self._carry_segment_verified = True
            else:
                self._grasp_since = None
            if not contact:
                self._carry_origin = None
                self._carry_segment_verified = False
            if self._carry_segment_verified and contact and self._carry_origin is not None:
                carried_object = dist(sample.object_position[:2], self._carry_origin.object_position[:2])
                carried_robot = dist(sample.robot_position[:2], self._carry_origin.robot_position[:2])
                self.max_contact_carry_m = max(self.max_contact_carry_m, min(carried_object, carried_robot))
            released = (self.grasp_verified and sample.object_contained
                and sample.destination_contact_n >= self.thresholds.min_contact_n
                and sample.left_grasp_contact_n < self.thresholds.min_contact_n
                and sample.right_grasp_contact_n < self.thresholds.min_contact_n
                and sample.object_speed_mps <= self.thresholds.max_settled_speed_mps
                and sample.robot_linear_speed_mps <= self.thresholds.max_settled_speed_mps
                and sample.robot_angular_speed_rps <= self.thresholds.max_settled_angular_speed_rps
                and sample.upper_body_max_joint_speed_rps <= self.thresholds.max_settled_upper_joint_speed_rps)
            self._release_since = (sample.sim_time_s if self._release_since is None else self._release_since) if released else None
        except (ValueError, TypeError) as error:
            self.invalid_reason = str(error)
            raise

    def _validate(self, sample: Sample) -> None:
        if not isinstance(sample, Sample):
            raise ValueError("a typed physical sample is required")
        for vector in (sample.robot_position, sample.object_position):
            if len(vector) != 3 or not all(not isinstance(x, bool) and isfinite(x) for x in vector):
                raise ValueError("physical positions must be finite 3D vectors")
        values = (sample.sim_time_s, sample.object_speed_mps, sample.robot_linear_speed_mps,
                  sample.robot_angular_speed_rps, sample.upper_body_max_joint_speed_rps,
                  sample.left_grasp_contact_n, sample.right_grasp_contact_n, sample.destination_contact_n)
        if not all(not isinstance(x, bool) and isfinite(x) and x >= 0 for x in values):
            raise ValueError("invalid physical time, speed, or contact measurement")
        if type(sample.policy_query_count) is not int or sample.policy_query_count < 0:
            raise ValueError("invalid actual policy query count")
        for flag in (sample.object_contained, sample.object_dynamic, sample.gravity_enabled, sample.attachment_present):
            if type(flag) is not bool:
                raise ValueError("physical flags must be actual booleans")
        if not sample.object_dynamic or not sample.gravity_enabled or sample.attachment_present:
            raise ValueError("kinematic, gravity-disabled, or attached objects cannot prove a VLA grasp")

    def result(self) -> dict:
        latest = self.latest
        released = (latest is not None and self._release_since is not None
                    and latest.sim_time_s - self._release_since >= self.thresholds.release_settle_s)
        transported = self.max_contact_carry_m >= self.thresholds.min_transport_m
        return {
            "protocol": "clawspine.manipulation-witness.v1",
            "episodeId": self.episode_id,
            "ok": self.invalid_reason is None and self.grasp_verified and released and transported,
            "graspVerified": self.grasp_verified,
            "transportVerified": transported,
            "placementVerified": released,
            "releaseVerified": released,
            "stopped": released,
            "maxLiftM": self.max_lift_m,
            "maxRobotTravelM": self.max_robot_travel_m,
            "maxObjectTravelM": self.max_object_travel_m,
            "maxContactCarryM": self.max_contact_carry_m,
            "policyQueryCount": latest.policy_query_count - self.initial.policy_query_count if latest and self.initial else 0,
            "failure": self.invalid_reason,
            "resourcesReleased": False,  # Must be confirmed by the Core owner after this witness.
        }
