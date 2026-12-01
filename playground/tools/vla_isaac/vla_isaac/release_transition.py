"""Native release-to-stop phase boundary and legacy hand-clear diagnostics.

Every actual post-physics sample contributes. Even a sustained clear-hand
reading cannot prove that the arms/body have finished withdrawing and settling.
Stable object release plus current body limits permits a stop request; only the
full existing post-hold witness and Core release permit successful completion.
These trackers never write an action or change acceptance thresholds.
"""
from dataclasses import asdict
from math import isfinite

from .evidence import Sample, Thresholds


RELEASE_TRANSITION_VERSION = "clawspine.native-release-continuous-dwell.v1"
RELEASE_DWELL_S = 0.25
STAGED_STOP_VERSION = "clawspine.native-object-release-then-measured-stop.v1"


class NativeReleaseStopReadiness:
    """A phase boundary for requesting stop, never a successful receipt.

    The object must already be stably released for the existing settle interval.
    Current body speeds must be within the existing limits, but a continuous
    whole-body stop is established *after* requesting hold. GR00T has no EOS;
    requiring its ongoing policy to have stopped continuously before asking it
    to stop can keep an otherwise released episode alive until its budget ends.
    """

    def __init__(self, *, physics_dt_s: float, thresholds: Thresholds):
        if type(physics_dt_s) not in (int, float) or not isfinite(physics_dt_s) or physics_dt_s <= 0:
            raise ValueError("actual positive finite physics timestep required")
        if not isinstance(thresholds, Thresholds) or any(type(value) not in (int, float)
                or not isfinite(value) or value <= 0 for value in vars(thresholds).values()):
            raise ValueError("unchanged physical witness thresholds required")
        self.physics_dt_s, self.thresholds = physics_dt_s, thresholds
        self.latest = None
        self._since = None
        self._samples = self._resets = 0

    def observe(self, sample: Sample):
        if not isinstance(sample, Sample):
            raise ValueError("actual typed physical sample required for stop readiness")
        values = (sample.sim_time_s, sample.left_grasp_contact_n, sample.right_grasp_contact_n,
            sample.destination_contact_n, sample.object_speed_mps, sample.robot_linear_speed_mps,
            sample.robot_angular_speed_rps, sample.upper_body_max_joint_speed_rps)
        if any(type(value) not in (int, float) or not isfinite(value) or value < 0 for value in values):
            raise ValueError("finite nonnegative actual stop-readiness measurements required")
        if (type(sample.object_contained) is not bool or sample.object_dynamic is not True
                or sample.gravity_enabled is not True or sample.attachment_present is not False):
            raise ValueError("actual dynamic gravity-enabled unattached object required")
        if self.latest is not None:
            gap = sample.sim_time_s - self.latest.sim_time_s
            if gap <= 0:
                raise ValueError("non-monotonic stop-readiness sample")
            if gap > self.physics_dt_s * 1.5:
                self._reset()
        self.latest = sample
        self._samples += 1
        limits = self.thresholds
        stable_release = (sample.object_contained and sample.destination_contact_n >= limits.min_contact_n
            and sample.left_grasp_contact_n < limits.min_contact_n
            and sample.right_grasp_contact_n < limits.min_contact_n
            and sample.object_speed_mps <= limits.max_settled_speed_mps)
        if stable_release:
            if self._since is None:
                self._since = sample.sim_time_s
        else:
            self._reset()

    def _reset(self):
        if self._since is not None:
            self._resets += 1
        self._since = None

    @property
    def current_body_within_limits(self):
        sample, limits = self.latest, self.thresholds
        return sample is not None and (sample.robot_linear_speed_mps <= limits.max_settled_speed_mps
            and sample.robot_angular_speed_rps <= limits.max_settled_angular_speed_rps
            and sample.upper_body_max_joint_speed_rps <= limits.max_settled_upper_joint_speed_rps)

    @property
    def ready(self):
        return (self.latest is not None and self._since is not None
            and self.latest.sim_time_s - self._since >= self.thresholds.release_settle_s
            and self.current_body_within_limits)

    def snapshot(self):
        return {"algorithm": STAGED_STOP_VERSION, "ready": self.ready,
            "minimumContinuousObjectReleaseS": self.thresholds.release_settle_s,
            "continuousObjectReleaseS": 0 if self._since is None else self.latest.sim_time_s - self._since,
            "objectReleaseSinceSimTimeS": self._since,
            "latestSimTimeS": self.latest.sim_time_s if self.latest else None,
            "currentBodyWithinExistingLimits": self.current_body_within_limits,
            "physicsDtS": self.physics_dt_s, "actualPhysicsSamplesObserved": self._samples,
            "dwellResets": self._resets, "existingWitnessThresholds": asdict(self.thresholds),
            "authorizesSuccessfulReceipt": False,
            "requiredAfterHold": "unchanged full continuous release/body-stop witness and independent Core release",
            "policyAuthorityUntilReadiness": "unchanged native GR00T actions; cancellation and budgets take priority",
            "finalAcceptanceThresholdsChanged": False, "fingerOpenCommandIssued": False}


class NativeReleaseDwell:
    def __init__(self, *, physics_dt_s: float, min_contact_n: float, dwell_s: float = RELEASE_DWELL_S):
        if any(type(value) not in (int, float) or not isfinite(value) or value <= 0
               for value in (physics_dt_s, min_contact_n, dwell_s)):
            raise ValueError("release transition parameters must be finite and positive")
        self.physics_dt_s, self.min_contact_n, self.dwell_s = physics_dt_s, min_contact_n, dwell_s
        self._since = None
        self._latest = None
        self._samples = 0
        self._resets = 0

    def observe(self, sample: Sample):
        if not isinstance(sample, Sample) or not isfinite(sample.sim_time_s) or sample.sim_time_s < 0:
            raise ValueError("release dwell requires an actual typed physics sample")
        if self._latest is not None:
            gap = sample.sim_time_s - self._latest
            if gap <= 0:
                raise ValueError("non-monotonic release dwell sample")
            if gap > self.physics_dt_s * 1.5:
                # Do not bridge a missing physical sample with a guessed state.
                self._reset()
        self._latest = sample.sim_time_s
        self._samples += 1
        released = (sample.object_contained and sample.destination_contact_n >= self.min_contact_n
                    and sample.left_grasp_contact_n < self.min_contact_n
                    and sample.right_grasp_contact_n < self.min_contact_n)
        if released:
            if self._since is None:
                self._since = sample.sim_time_s
        else:
            self._reset()

    def _reset(self):
        if self._since is not None:
            self._resets += 1
        self._since = None

    @property
    def ready(self):
        return self._since is not None and self._latest is not None and self._latest - self._since >= self.dwell_s

    def snapshot(self):
        return {"algorithm": RELEASE_TRANSITION_VERSION, "minimumContinuousReleaseS": self.dwell_s,
            "physicsDtS": self.physics_dt_s, "existingContactThresholdN": self.min_contact_n,
            "releaseSinceSimTimeS": self._since, "latestSimTimeS": self._latest,
            "continuousReleaseS": 0 if self._since is None or self._latest is None else self._latest - self._since,
            "actualPhysicsSamplesObserved": self._samples, "dwellResets": self._resets, "ready": self.ready,
            "measurementSource": "every actual post-physics sample, including between control endpoints",
            "authorizesPolicyToHoldTransition": False,
            "policyAuthorityUntilCompletion": "unchanged native GR00T actions until full physical witness; cancellation/budget expiry takes priority",
            "finalAcceptanceThresholdsChanged": False, "fingerOpenCommandIssued": False}
