"""Small shared simulation preferences; not a semantic safety/task policy.

The host persists this JSON. The body consumes it read-only so process restarts
do not reset user choices. These observation switches govern the public LR
callback, not a security sandbox around arbitrary trusted Python modules.
"""
from copy import deepcopy
import math


DEFAULT_SETTINGS = {
    "privilegedInfo": False,
    "observations": {"rgb": True, "depth": True, "thirdPerson": True,
                     "joints": True, "odometry": True, "contacts": True},
    "allowSimulationRestart": True,
    "asyncSimulation": False,
    "renderQuality": "performance",
    "logging": {"full": False, "rgb": True, "depth": True,
                "lowFrequencyImages": True, "lowFrequencyIntervalS": 30},
    "dashboard": {"showDepth": True},
}

# Keep native ego resolution: a render preset must not silently change the VLA
# embodiment/input shape. Sensor cadence, lighting and observer resolution vary.
RENDER_PRESETS = {
    "performance": {"sensorPeriodS": .1, "dashboardPeriodS": .5, "observerSize": (640, 360),
                    "shadows": False, "reflections": False, "globalIllumination": False},
    "balanced": {"sensorPeriodS": .05, "dashboardPeriodS": .25, "observerSize": (960, 540),
                 "shadows": True, "reflections": False, "globalIllumination": False},
    "quality": {"sensorPeriodS": .02, "dashboardPeriodS": .1, "observerSize": (960, 540),
                "shadows": True, "reflections": True, "globalIllumination": True},
}


def merge_settings(patch, current=None):
    """Accept partial settings, but catch misspelled preferences/protocol types."""
    result = deepcopy(DEFAULT_SETTINGS if current is None else current)

    def merge(target, update, schema, prefix=""):
        if not isinstance(update, dict) or set(update) - set(schema):
            raise ValueError("unknown simulation setting: " + prefix)
        for key, value in update.items():
            expected = schema[key]
            if isinstance(expected, dict):
                merge(target[key], value, expected, prefix + key + ".")
            elif type(expected) is bool:
                if type(value) is not bool:
                    raise ValueError("boolean setting required: " + prefix + key)
                target[key] = value
            elif key == "renderQuality":
                if value not in RENDER_PRESETS:
                    raise ValueError("unknown render quality")
                target[key] = value
            elif key == "lowFrequencyIntervalS":
                if type(value) not in (int, float) or not math.isfinite(value) or not 1 <= value <= 3600:
                    raise ValueError("low-frequency image interval must be 1..3600 seconds")
                target[key] = value
    merge(result, patch, DEFAULT_SETTINGS)
    return result


def public_reflex_observation(observation, settings):
    """Robot measurements are public; composed USD/catalog truth is opt-in."""
    if settings["privilegedInfo"]:
        return deepcopy(observation)
    allowed = settings["observations"]
    value = deepcopy(observation)
    for key in ("objects", "scene", "sceneJoints", "sceneId"):
        value.pop(key, None)
    if not allowed["joints"]:
        for key in ("joints", "bodyPosture", "kinematics", "robotModel"):
            value.pop(key, None)
    elif not allowed["odometry"] and isinstance(value.get("kinematics"), dict):
        # Current measured link poses/Jacobians are world framed. Do not leak
        # world pose indirectly after the user disables odometry.
        value.pop("kinematics", None)
    if not allowed["odometry"]:
        for key in ("pose", "baseLinearVelocity", "baseAngularVelocity"):
            value.pop(key, None)
    if not allowed["contacts"]:
        value.pop("contacts", None)
    else:
        value["contacts"] = value.get("robotContacts", {"robotContacts": [], "available": False,
            "source": "robot-contact-projection-unavailable"})
    value.pop("robotContacts", None)
    # Execution receipts can contain stopped world poses/joints. The callback
    # needs status/identity, not duplicate measurement channels bypassing prefs.
    if isinstance(value.get("execution"), dict):
        value["execution"].pop("measurements", None)
    return value


def robot_contact_observation(contacts, body_names):
    """Project measured contact pairs onto own robot bodies, not scene truth.

    Existing scene fixtures attach some sensors to manipulated objects. Their
    nonrobot pairs (e.g. remote box/bin contact) and object catalog are private.
    Force on a filtered robot link is the negative of force on the sensed body.
    """
    robot_names, forces, available = set(body_names), {}, False
    for row in contacts.values():
        matrix = row.get("forceMatrixWorldN")
        if not row.get("available") or matrix is None:
            continue
        filters = [path.rsplit("/", 1)[-1] for path in row.get("filterPrimPaths", [])]
        for body_index, body_forces in enumerate(matrix):
            sensed = row.get("bodyNames", [])[body_index]
            for filter_index, force in enumerate(body_forces):
                other = filters[filter_index] if filter_index < len(filters) else None
                body = sensed if sensed in robot_names else other if other in robot_names else None
                if body is None:
                    continue
                available = True
                sign = 1 if sensed in robot_names else -1
                target = forces.setdefault(body, [0.0, 0.0, 0.0])
                for index in range(3):
                    target[index] += sign * force[index]
    return {"robotContacts": [{"body": body, "forceWorldN": force} for body, force in sorted(forces.items())],
            "available": available, "source": "measured-PhysX-normal-contact-pair-reaction-on-robot",
            "quantity": "normal force only; not friction or complete body tactile coverage"}


def background_physics_enabled(settings, status, awaiting_policy=False):
    return settings["asyncSimulation"] and (status in ("idle", "stopped", "failed", "cancelled") or awaiting_policy)


class LogSampler:
    """Monotonic wall-time sampling; live pixels remain bounded in memory.

    Tool-call evidence is archived by DSH when a model reads a frame. Never
    remove that archive when trimming the independent simulator sensor stream.
    """
    def __init__(self):
        self.last_image = self.last_audit = self.last_control = -math.inf
        self.last_audit_state = None

    def image_channels(self, settings, now):
        logging = settings["logging"]
        channels = set()
        if logging["full"]:
            if logging["rgb"]:
                channels.update(("rgb", "third_person"))
            if logging["depth"]:
                channels.add("depth")
        if logging["lowFrequencyImages"] and now - self.last_image >= logging["lowFrequencyIntervalS"]:
            channels.update(("rgb", "third_person"))
            self.last_image = now
        return channels

    def audit_due(self, settings, now, execution_id, status):
        identity = (execution_id, status)
        interval = 1.0 if status in ("active", "stopping") else 10.0
        due = settings["logging"]["full"] or identity != self.last_audit_state or now - self.last_audit >= interval
        if due:
            self.last_audit, self.last_audit_state = now, identity
        return due

    def control_due(self, settings, now):
        if settings["logging"]["full"] or now - self.last_control >= 1.0:
            self.last_control = now
            return True
        return False
