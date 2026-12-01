"""Small trusted-workspace controller loader, not a Python security sandbox.

Versions capture source bytes. Re-registering/unregistering a name does not
replace a callable already bound to an admitted execution. Code executes only
through the normal robot action loop; the observation contains no simulator.
"""
from copy import deepcopy
import hashlib
from pathlib import Path
import re
import sys

from .whole_body import CONTROL_STEP_MS, validate_measured_targets, posture_targets


def validate_reflex_request(request):
    if not isinstance(request, dict) or set(request) != {"reflex", "durationMs"}:
        raise ValueError("registered reflex requires reflex and durationMs")
    ref = request["reflex"]
    if not isinstance(ref, dict) or set(ref) - {"name", "version", "parameters"} or not isinstance(ref.get("name"), str):
        raise ValueError("reflex requires name, optional version and parameters")
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_.-]{0,127}", ref["name"]):
        raise ValueError("invalid reflex name")
    if "version" in ref and (not isinstance(ref["version"], str) or not ref["version"]):
        raise ValueError("reflex version must be a string")
    if not isinstance(ref.get("parameters", {}), dict):
        raise ValueError("reflex parameters must be an object")
    if type(request["durationMs"]) is not int or request["durationMs"] <= 0 or request["durationMs"] % CONTROL_STEP_MS:
        raise ValueError("reflex durationMs must be a positive multiple of 20 ms")
    return deepcopy(request)


class ReflexRegistry:
    def __init__(self, workspace, event=lambda *a, **kw: None):
        self.workspace = Path(workspace).resolve()
        if not self.workspace.is_dir():
            raise ValueError("robot workspace directory missing")
        self.modules = {}
        self.event = event
        if str(self.workspace) not in sys.path:
            sys.path.insert(0, str(self.workspace))

    def register(self, request):
        if not isinstance(request, dict) or set(request) - {"name", "sourcePath", "description"}:
            raise ValueError("register accepts name, sourcePath and description")
        name = request.get("name")
        validate_reflex_request({"reflex": {"name": name}, "durationMs": 20})
        if not isinstance(request.get("sourcePath"), str):
            raise ValueError("sourcePath must be a Python file in robot workspace")
        path = (self.workspace / request["sourcePath"]).resolve()
        if not path.is_relative_to(self.workspace) or not path.is_file() or path.suffix != ".py":
            raise ValueError("sourcePath must resolve to a workspace .py file")
        source = path.read_bytes()
        digest = hashlib.sha256(source).hexdigest()
        namespace = {"__name__": "clawspine_reflex_" + digest, "__file__": str(path)}
        try:
            exec(compile(source, str(path), "exec"), namespace)
        except Exception as error:
            raise ValueError("low-reflex load failed: " + type(error).__name__ + ": " + str(error)) from error
        if not callable(namespace.get("step")):
            raise ValueError("low reflex must define step(observation, elapsed_s, parameters)")
        metadata = {"name": name, "version": digest, "sourcePath": str(path.relative_to(self.workspace)),
            "sourceSha256": digest, "description": str(request.get("description", "")),
            "entrypoint": "step(observation, elapsed_s, parameters)", "runtime": "local-50Hz-control-loop",
            "isolation": "trusted-workspace-code; not a security sandbox"}
        self.modules[name] = {"metadata": metadata, "step": namespace["step"], "source": source}
        self.event("low-reflex-registered", module=metadata)
        return deepcopy(metadata)

    def list(self):
        return {"modules": [deepcopy(self.modules[name]["metadata"]) for name in sorted(self.modules)]}

    def resolve(self, reference):
        module = self.modules.get(reference["name"])
        if module is None or reference.get("version", module["metadata"]["version"]) != module["metadata"]["version"]:
            raise ValueError("registered low reflex name/version unavailable")
        return module

    def unregister(self, request):
        if not isinstance(request, dict) or set(request) - {"name", "version"}:
            raise ValueError("unregister accepts name and optional version")
        module = self.resolve(request)
        del self.modules[request["name"]]
        self.event("low-reflex-unregistered", module=module["metadata"])
        return {"unregistered": deepcopy(module["metadata"]), "activeExecutionsUnchanged": True}


class RegisteredReflexSegment:
    def __init__(self, request, module, joint_names, initial_action, description):
        self.request = validate_reflex_request(request)
        self.module, self.names, self.description = module, list(joint_names), description
        maximum = description["experimentLimits"]["maxDurationMs"]
        if maximum is not None and request["durationMs"] > maximum:
            raise ValueError("reflex duration exceeds configured experiment limit")
        self.steps, self.completed_steps = request["durationMs"] // CONTROL_STEP_MS, 0
        self.action = list(initial_action)
        self.action[43:46] = [0., 0., 0.]

    @property
    def complete(self):
        return self.completed_steps >= self.steps

    def next_action(self, observation):
        if self.complete:
            raise RuntimeError("registered reflex exhausted")
        output = self.module["step"](deepcopy(observation), self.completed_steps * CONTROL_STEP_MS / 1000,
            deepcopy(self.request["reflex"].get("parameters", {})))
        if not isinstance(output, dict) or not {"upperJointPositions", "velocity"}.issubset(output) or set(output) - {"upperJointPositions", "velocity", "bodyPosture"}:
            raise ValueError("reflex step must return upperJointPositions, velocity and optional bodyPosture")
        # Module outputs are setpoints. The same controller-owned optional slew
        # limit is applied locally; requested setpoints are never actuator writes.
        local_description = deepcopy(self.description)
        local_description["experimentLimits"]["maxJointSpeedRadps"] = None
        measured = observation["joints"]
        value = validate_measured_targets({**output, "durationMs": CONTROL_STEP_MS}, measured, local_description)
        speed = self.description["experimentLimits"]["maxJointSpeedRadps"]
        for name, target in value["upperJointPositions"].items():
            index = self.names.index(name)
            current = self.action[index]
            delta = target - current
            if speed is not None:
                bound = speed * CONTROL_STEP_MS / 1000
                delta = min(bound, max(-bound, delta))
            self.action[index] = current + delta
        velocity = value["velocity"]
        self.action[43:46] = [velocity["vx"], velocity["vy"], velocity["wz"]]
        for index, target in posture_targets(value.get("bodyPosture", {})).items():
            speed = self.description["experimentLimits"]["maxPelvisSpeedMps" if index == 46 else "maxTorsoSpeedRadps"]
            delta = target - self.action[index]
            if speed is not None:
                bound = speed * CONTROL_STEP_MS / 1000
                delta = min(bound, max(-bound, delta))
            self.action[index] += delta
        self.completed_steps += 1
        return self.action.copy()
