"""Reusable native-session transport for ``worker.run_batch``.

Commands are configured argv arrays, never a new robot/agent loop. serve_argv
owns one live service, or prepare_argv connects to an independent service once;
run_argv dispatches one
public goal through its actual native DSH driver; evaluate_argv independently
measures that episode. close_argv releases the prepared service once. All four
commands use the existing Execution timeout, result, log and release contract.
"""
from __future__ import annotations

import json
import math
from pathlib import Path
import time

from .worker import Execution, _atomic_json, failure


class NativeAdapter:
    def __init__(self, config):
        self.config = dict(config)
        self.root = Path(config["workdir"]).resolve()
        self.artifact = Path(config["artifact"]).resolve()
        if not self.artifact.is_dir():
            raise ValueError("artifact must be an existing candidate source directory")
        for key in ("candidate_id", "model", "split"):
            if not isinstance(config.get(key), str) or not config[key]:
                raise ValueError(f"{key} must be a nonempty string")
        if config["split"] not in {"smoke", "dev", "selection", "holdout"}:
            raise ValueError("split must be smoke, dev, selection or holdout")
        self.smoke = config["split"] == "smoke"
        self.smoke_limits = None
        if self.smoke:
            smoke = config.get("integration_smoke", {})
            if not isinstance(smoke, dict) or smoke.get("enabled") is not True:
                raise ValueError("split=smoke requires integration_smoke.enabled=true")
            self.smoke_limits = {"enabled": True, "max_actions": smoke.get("max_actions", 2),
                                 "max_model_calls": smoke.get("max_model_calls", 4),
                                 "require_memory": smoke.get("require_memory", True)}
            for name in ("max_actions", "max_model_calls"):
                if type(self.smoke_limits[name]) is not int or self.smoke_limits[name] < 1:
                    raise ValueError(f"integration_smoke.{name} must be a positive integer")
            if type(self.smoke_limits["require_memory"]) is not bool:
                raise ValueError("integration_smoke.require_memory must be boolean")
        for key in ("run_argv", "evaluate_argv"):
            self._argv(config.get(key), key)
        for key in ("prepare_argv", "close_argv", "serve_argv"):
            if config.get(key) is not None:
                self._argv(config[key], key)
        if config.get("serve_argv") and config.get("prepare_argv"):
            raise ValueError("serve_argv and prepare_argv are alternative service lifecycles")
        if not config.get("serve_argv") and bool(config.get("prepare_argv")) != bool(config.get("close_argv")):
            raise ValueError("prepare_argv and close_argv must be configured together")
        self.prepared = False
        self.closed = False
        self.prepare_result = None
        self.close_result = None
        self.close_receipt = None
        self.active_execution = None
        self.service_execution = None
        self.endpoint = str(config.get("endpoint", ""))

    @staticmethod
    def _argv(value, name):
        if not isinstance(value, list) or not value or not all(isinstance(x, str) for x in value):
            raise ValueError(f"{name} must be a nonempty argv list")

    def _start(self, stage, directory, values):
        replacements = {
            "artifact": str(self.artifact), "candidate_id": self.config["candidate_id"],
            "model": self.config["model"], "split": self.config["split"],
            "endpoint": self.endpoint, "batch_dir": str(self.root), **values,
        }
        def expand(text):
            for key, value in replacements.items():
                text = text.replace("{" + key + "}", str(value))
            return text
        timeout = self.config.get(stage + "_timeout_seconds", self.config.get("timeout_seconds", 600))
        if stage == "close":
            timeout = self.config.get("close_timeout_seconds", 5)
        if not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0:
            raise ValueError(f"{stage} timeout must be finite and positive")
        spec = {
            "argv": [expand(x) for x in self.config[stage + "_argv"]],
            "cwd": str(self.artifact), "require_result": stage != "serve",
            "timeout_seconds": timeout,
            "env_from": self.config.get("env_from", {}),
            "log_tail_bytes": self.config.get("log_tail_bytes", 8192),
        }
        # Cleanup is bounded independently: an elapsed experiment deadline is a
        # reason to release the service, never a reason to skip release.
        deadline = time.time() + timeout if stage == "close" else self.config.get("deadline_epoch")
        return Execution(spec, directory, deadline).start()

    def _command(self, stage, directory, values):
        execution = self._start(stage, directory, values)
        self.active_execution = execution
        _atomic_json(self.root / "native-execution.json", {"stage": stage, "directory": str(directory),
                     "process": execution.identity, "active": True})
        try:
            while (result := execution.poll()) is None:
                if stage != "close" and self.service_execution is not None:
                    service_end = self.service_execution.poll()
                    if service_end is not None:
                        result = execution.cancel("native service exited")
                        result.update(outcome="infra_error", evaluations=[], failure=failure(
                            "NATIVE_SERVICE_EXIT", "Reusable native service exited during the episode"))
                        break
                time.sleep(0.02)
        except BaseException:
            execution.cancel("adapter interrupted")
            raise
        finally:
            self.active_execution = None
            _atomic_json(self.root / "native-execution.json", {"stage": stage, "directory": str(directory),
                         "process": execution.identity, "active": False})
        return result

    def prepare(self):
        if self.prepared:
            return self.prepare_result
        if self.closed:
            raise RuntimeError("adapter is closed")
        self.root.mkdir(parents=True, exist_ok=True)
        self.prepared = True  # A partially prepared service still needs close().
        if self.config.get("serve_argv"):
            self._serve()
        if self.config.get("prepare_argv"):
            self.prepare_result = self._command("prepare", self.root / "prepare", {})
            if self.prepare_result["outcome"] != "completed":
                raise RuntimeError("Native prepare failed: " + json.dumps(
                    self.prepare_result.get("first_error") or self.prepare_result.get("failure")))
            endpoint = self.prepare_result.get("artifacts", {}).get("endpoint")
            if endpoint is not None:
                if not isinstance(endpoint, str):
                    raise ValueError("prepared endpoint must be a string")
                self.endpoint = endpoint
        return self.prepare_result

    def _serve(self):
        ready_file = (self.root / self.config.get("ready_file", "service-ready.json")).resolve()
        if not ready_file.is_relative_to(self.root):
            raise ValueError("ready_file must stay inside the private batch directory")
        ready_file.parent.mkdir(parents=True, exist_ok=True)
        ready_file.unlink(missing_ok=True)
        self.service_execution = self._start("serve", self.root / "serve", {"ready_file": str(ready_file)})
        _atomic_json(self.root / "service-execution.json", {"process": self.service_execution.identity,
                     "ready_file": str(ready_file), "active": True})
        timeout = self.config.get("ready_timeout_seconds", 30)
        if not isinstance(timeout, (int, float)) or not math.isfinite(timeout) or timeout <= 0:
            raise ValueError("ready_timeout_seconds must be finite and positive")
        until = time.monotonic() + timeout
        while True:
            ended = self.service_execution.poll()
            if ended is not None:
                raise RuntimeError("Native service exited before readiness: " + json.dumps(ended.get("failure")))
            if ready_file.exists():
                if ready_file.stat().st_size > 65536:
                    raise ValueError("service readiness record exceeds 64 KiB")
                try:
                    ready = json.loads(ready_file.read_text())
                except json.JSONDecodeError:
                    ready = None  # Allow a producer finishing its first write.
                if isinstance(ready, dict) and isinstance(ready.get("endpoint"), str) and ready["endpoint"]:
                    if self.service_execution.poll() is not None:
                        raise RuntimeError("Native service exited while publishing readiness")
                    self.endpoint = ready["endpoint"]
                    self.prepare_result = {"outcome": "completed", "artifacts": {"endpoint": self.endpoint},
                                           "process": self.service_execution.identity}
                    return
            if time.monotonic() >= until:
                raise TimeoutError("Native service readiness timed out")
            time.sleep(0.02)

    def run(self, unit, episode_dir):
        if not self.prepared or self.closed:
            raise RuntimeError("native adapter must be prepared and open")
        if self.service_execution is not None and self.service_execution.poll() is not None:
            return {"outcome": "infra_error", "evaluations": [], "failure": failure(
                "NATIVE_SERVICE_EXIT", "Reusable native service is no longer running")}
        episode = Path(episode_dir).resolve()
        episode.mkdir(parents=True, exist_ok=True)
        episode_id = unit.get("episode_id", unit.get("id"))
        instruction = unit.get("instruction", unit.get("instructions"))
        if not isinstance(episode_id, str) or not episode_id or not isinstance(instruction, str) or not instruction.strip():
            raise ValueError("native unit requires episode_id and natural-language instruction")
        # Whitelist the public transport envelope. Never forward arbitrary unit
        # data: private goal predicates/reference routes belong to the evaluator.
        binding = {"candidate_id": self.config["candidate_id"], "artifact": str(self.artifact),
                   "model": self.config["model"], "split": self.config["split"], "episode_id": episode_id}
        directories = {name: str(episode / name) for name in ("session", "memory", "output")}
        for directory in directories.values():
            Path(directory).mkdir(exist_ok=True)
        public = {**binding, "instruction": instruction, "endpoint": self.endpoint, "directories": directories}
        if self.smoke:
            public["integration_smoke"] = self.smoke_limits
        unit_file = episode / "unit.json"
        native_file = episode / "native-result.json"
        _atomic_json(unit_file, public)
        values = {"unit_file": str(unit_file), "native_result_file": str(native_file),
                  "episode_dir": str(episode), **{name + "_dir": path for name, path in directories.items()}}
        native = self._command("run", episode / "native", values)
        _atomic_json(native_file, native)
        if native["outcome"] not in {"completed", "task_failure"}:
            row = {**native, "evaluations": []}
            return self._with_smoke_evidence(row, binding, episode, native, None) if self.smoke else row
        if native.get("binding") != binding:
            row = {**native, "outcome": "infra_error", "evaluations": [],
                    "failure": failure("NATIVE_BINDING_MISMATCH", "Native driver did not confirm the dispatched source/model/episode binding")}
            return self._with_smoke_evidence(row, binding, episode, native, None) if self.smoke else row
        measured = self._command("evaluate", episode / "evaluate", values)
        if self.smoke:
            # A smoke tests the deployed interfaces; its independent evaluator
            # may return a receipt instead of a benchmark success score. The
            # outer Codex observer decides usability after batch close, using
            # actual observations and receipts, never the actor's self-report.
            row = self._combined_result(native, measured, unit_file, native_file)
            row["evaluations"] = []
            return self._with_smoke_evidence(row, binding, episode, native, measured)
        rows = measured.get("evaluations", [])
        valid_rows = len(rows) == 1 and isinstance(rows[0], dict) and all(
            rows[0].get(key) == binding[key] for key in ("episode_id", "model", "split"))
        valid_rows = valid_rows and type(rows[0].get("valid")) is bool and (
            type(rows[0].get("success")) is bool if rows[0]["valid"] else rows[0].get("success") is None)
        if measured["outcome"] in {"completed", "task_failure"} and not valid_rows:
            measured.update(outcome="infra_error", evaluations=[], failure=failure(
                "INVALID_NATIVE_EVALUATION", "Outer evaluator must return exactly one correctly bound, explicit evaluation"))
        elif measured["outcome"] not in {"completed", "task_failure"}:
            measured["evaluations"] = []
        return self._combined_result(native, measured, unit_file, native_file)

    @staticmethod
    def _combined_result(native, measured, unit_file, native_file):
        return {
            **measured,
            "usage": native.get("usage", []) + measured.get("usage", []),
            "first_error": native.get("first_error") or measured.get("first_error") or measured.get("failure"),
            "artifacts": {"unit_file": str(unit_file), "native_result": str(native_file),
                          "native": native.get("artifacts", {}), "evaluation": measured.get("artifacts", {})},
            "release": {"native": native.get("release", {}), "evaluator": measured.get("release", {})},
        }

    def _with_smoke_evidence(self, row, binding, episode, native, measured):
        """Prepare a small public observation bundle, not an admission verdict.

        Driver fields are evidence claims for the outer observer to compare to
        real files and independent receipts. Missing or malformed sections stay
        missing; no boolean or status string here can approve the benchmark.
        Private predicates, reference plans, arbitrary driver artifacts and
        command environments are deliberately absent from this bundle.
        """
        from .smoke_provenance import clip_fields, bounded_provenance
        pick = clip_fields

        def image_ref(value):
            ref = pick(value, ("id", "path", "timestamp", "frame_id"))
            path = ref.get("path")
            if isinstance(path, str) and path:
                resolved = (episode / path).resolve() if not Path(path).is_absolute() else Path(path).resolve()
                # A native driver must export the observed frame to its episode,
                # not point the outer observer at credentials/private evaluator
                # data or an unrelated image elsewhere on the host.
                ref["available"] = resolved.is_relative_to(episode) and resolved.is_file()
                if ref["available"]:
                    ref["path"] = str(resolved)
                else:
                    ref["issue"] = "observation file missing or outside this episode"
            else:
                ref["available"] = False
            return ref

        raw = native.get("integration_evidence", {})
        raw = raw if isinstance(raw, dict) else {}
        observation = raw.get("observation", {})
        observation = observation if isinstance(observation, dict) else {}
        tools = raw.get("tools", {})
        tools = tools if isinstance(tools, dict) else {}
        calls = tools.get("calls", [])
        calls = calls if isinstance(calls, list) else []
        evaluator = (measured or {}).get("integration_evidence", {})
        evaluator = evaluator if isinstance(evaluator, dict) else {}
        evidence = {
            "binding": binding,
            "native_binding": pick(native.get("binding"), tuple(binding)),
            "limits": self.smoke_limits,
            "observation": {name: image_ref(observation.get(name)) for name in ("before", "after")},
            "model": pick(raw.get("model"), ("id", "session_id", "request_id", "observed_image_ids", "description", "calls")),
            "tools": {"calls": [pick(call, ("id", "name", "status", "request_id", "observation_ids", "receipt_id",
                                          "arguments", "arguments_truncated", "result_text", "result_text_truncated",
                                          "result_receipt_id")) for call in calls[:32]]},
            "action": pick(raw.get("action"), ("count", "receipt_id", "status", "before_observation_id", "after_observation_id", "description")),
            "memory": pick(raw.get("memory"), ("status", "receipt_id", "stored_observation_ids", "retrieved_observation_ids", "model", "description")),
            # Never fall back to the actor's own evaluation assertion.
            "evaluation": pick(evaluator.get("evaluation"), ("status", "receipt_id", "episode_id", "model", "split", "valid", "success", "description")),
            "stop": pick(raw.get("stop"), ("status", "receipt_id", "request_id", "description")),
            "commands": {
                "native": {"outcome": native.get("outcome"), "failure": pick(native.get("failure"), ("code", "message")),
                           "exitcode": native.get("process", {}).get("exitcode")},
                "evaluate": {"outcome": (measured or {}).get("outcome"),
                             "failure": pick((measured or {}).get("failure"), ("code", "message")),
                             "exitcode": (measured or {}).get("process", {}).get("exitcode")},
            },
        }
        runtime = raw.get('runtime')
        if isinstance(runtime, dict):
            evidence['runtime'] = pick(runtime, ('schema', 'receipt_id', 'candidate_id', 'model', 'session_id',
                'status', 'admitted', 'released', 'inputs_unchanged', 'model_binding_verified', 'prompt_wire_verified',
                'artifact_sha256', 'model_response_count', 'actor_stop_calls'))
            for key in ('candidate_modules', 'module_loads'):
                if isinstance(runtime.get(key), list):
                    evidence['runtime'][key] = [pick(row, ('id', 'sha256', 'event')) for row in runtime[key]]
        provenance = bounded_provenance((raw.get('memory') or {}).get('provenance'))
        if provenance is not None: evidence['memory']['provenance'] = provenance
        bundle_file = episode / "smoke-evidence.json"
        _atomic_json(bundle_file, evidence)
        return {**row, "smoke_evidence": evidence, "smoke_bundle_file": str(bundle_file)}

    def close(self):
        if self.closed:
            return self.close_receipt
        self.closed = True
        if self.active_execution is not None:
            self.active_execution.cancel("adapter closed")
            self.active_execution = None
        service_release = None
        try:
            if self.prepared and self.config.get("close_argv"):
                self.close_result = self._command("close", self.root / "close", {})
                if self.close_result["outcome"] != "completed":
                    raise RuntimeError("Native close failed: " + json.dumps(
                        self.close_result.get("first_error") or self.close_result.get("failure")))
        finally:
            if self.service_execution is not None:
                service_release = self.service_execution.cancel("batch service closed")
                _atomic_json(self.root / "service-execution.json", {"process": self.service_execution.identity,
                             "active": False, "release": service_release.get("release", {})})
                if not service_release.get("release", {}).get("process_group_released"):
                    raise RuntimeError("Native service process group release was not confirmed")
        self.close_receipt = {"service_close_configured": bool(self.config.get("close_argv")),
                              "result": self.close_result, "endpoint": self.endpoint,
                              "owned_service": service_release}
        return self.close_receipt


def factory(config):
    return NativeAdapter(config)
