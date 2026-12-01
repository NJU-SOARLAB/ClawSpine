"""One execution boundary for smoke, development, selection and holdout.

Execution owns a process group, not a scheduler or task database. An adapter batch
loads its expensive environment once; each episode still owns session, memory and
output directories. A successful exit never substitutes for a structured result.
Only bounded diagnostics and Codex usage/session facts are retained here.
"""
from __future__ import annotations

import argparse
import importlib
import json
import math
import os
from pathlib import Path
import re
import select
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any
import uuid

OUTCOMES = {"completed", "infra_error", "external_blocked", "task_failure"}
MODEL_ROUTES = {
    "engineering": ("gpt-6-astra", "high"),
    "statistics": ("gpt-5.6-terra", "high"),
    "coordination": ("gpt-5.6-sol", "medium"),
}
# Full fixed-cohort receipts repeat native episode and usage evidence. Keep a
# hard cap with headroom for DEV24; never trim measurements to fit a prose limit.
MAX_RESULT_BYTES = 16 * 1024 * 1024
MAX_RESPONSE_BYTES = 2 * 1024 * 1024


def _read_result_bytes(path, limit=MAX_RESULT_BYTES):
    """Bound actual reads, including a file growing between stat and read."""
    with Path(path).open('rb') as stream:
        content = stream.read(limit + 1)
    if len(content) > limit:
        raise ValueError(f'result file exceeds {limit // (1024 * 1024)} MiB')
    return content


def _read_result_file(path, limit=MAX_RESULT_BYTES):
    try:return _validate_result(json.loads(_read_result_bytes(path, limit)))
    except RecursionError:raise ValueError('result JSON nesting exceeds parser capacity') from None


def failure(code: str, message: str, retryable: bool = False) -> dict:
    return {"code": code, "message": message, "retryable": retryable}


def _atomic_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
    tmp.replace(path)


def _validate_result(value: Any) -> dict:
    if not isinstance(value, dict) or value.get("outcome") not in OUTCOMES:
        raise ValueError("result requires an explicit supported outcome")
    for name, default in (("evaluations", []), ("usage", []), ("artifacts", {}), ("release", {})):
        if not isinstance(value.get(name, default), type(default)):
            raise ValueError(f"result.{name} has an invalid type")
    if value["outcome"] != "completed":
        item = value.get("failure")
        if not isinstance(item, dict) or not item.get("code") or not item.get("message"):
            raise ValueError("non-completed result requires failure.code and failure.message")
    return value


class _Tail:
    def __init__(self, limit: int):
        self.limit = limit
        self.value = bytearray()
        self.total = 0

    def add(self, chunk: bytes) -> None:
        self.total += len(chunk)
        self.value.extend(chunk)
        if len(self.value) > self.limit:
            del self.value[:-self.limit]


class Execution:
    """Non-blocking process runner. start/poll/cancel never leak execution errors.

    Spec: argv, cwd, timeout_seconds, result_file (relative to episode), env_from
    (child variable -> existing environment variable). Literal secret env values
    are intentionally not accepted. Tokens {episode_dir}, {session_dir},
    {memory_dir}, {socket_root}, {result_file} are expanded in argv/cwd.

    kind=codex instead takes prompt and category. Every execution starts a fresh
    work-item session, with the returned real session ID available in its result.
    No stage-wide --resume or paid polling is performed.
    """

    def __init__(self, spec: dict, workdir: str | Path, deadline_epoch: float | None = None):
        self.spec = dict(spec)
        self.workdir = Path(workdir).resolve()
        self.deadline_epoch = deadline_epoch
        self.episode_dir = self.workdir / "episodes" / uuid.uuid4().hex[:12]
        self.socket_root: Path | None = None
        self.process: subprocess.Popen | None = None
        self.result: dict | None = None
        self.started_at: float | None = None
        self.started_mono: float | None = None
        self.deadline_mono: float | None = None
        self._threads: list[threading.Thread] = []
        self._first_error: dict | None = None
        self._codex_error: dict | None = None
        self._error_lock = threading.Lock()
        self._telemetry_lock = threading.Lock()
        self._session_id: str | None = None
        self._usage = {"input_tokens": 0, "cached_input_tokens": 0, "output_tokens": 0}
        self._total_snapshot: dict[str, int] = {}
        self._usage_source: str | None = None
        self._event_counts: dict[str, int] = {}
        self._result_file: Path | None = None
        self._secrets: list[str] = []
        try:
            limit = max(1024, min(int(self.spec.get("log_tail_bytes", 16384)), 65536))
        except (TypeError, ValueError):
            limit = 16384
        self._stdout, self._stderr = _Tail(limit), _Tail(limit)
        self._model = None
        self._provider = self.spec.get('provider', 'krill')
        self._credential_key_id = None
        self._reasoning_effort = None
        self._identity: dict = {}
        self._owner_pipe: int | None = None

    @property
    def identity(self) -> dict:
        """Persist with a lease; PID alone cannot safely identify a stale process."""
        return {**self._identity, **({'session_id': self._session_id, 'model': self._model,
                'provider': self._provider, 'reasoning_effort': self._reasoning_effort} if self._session_id else {}),
                **({'credential_key_id':self._credential_key_id} if self._credential_key_id else {})}

    def _redact(self, text: str) -> str:
        for secret in self._secrets:
            text = text.replace(secret, "[REDACTED]")
        text = re.sub(r"\bsk-[A-Za-z0-9_.-]{8,}", "[REDACTED]", text)
        return text

    def _record_error(self, item: dict) -> None:
        with self._error_lock:
            if self._first_error is None:
                self._first_error = {**item, "message": self._redact(str(item.get("message", "")))[:2000]}

    def _expand(self, text: str) -> str:
        values = {"episode_dir": self.episode_dir, "session_dir": self.episode_dir / "session",
                  "memory_dir": self.episode_dir / "memory", "socket_root": self.socket_root,
                  "result_file": self._result_file}
        for key, value in values.items():
            text = text.replace("{" + key + "}", str(value))
        return text

    def _command(self) -> list[str]:
        if self.spec.get("kind") == "codex":
            codex_binary = self.spec.get('codex_binary') or os.environ.get('CLAWSPINE_CODEX_BINARY') or 'codex'
            category = self.spec.get("category", "engineering")
            if category not in MODEL_ROUTES:raise ValueError('Unsupported Codex category')
            model, effort = MODEL_ROUTES[category]
            model = self.spec.get('model', model)
            if not isinstance(model, str) or not model.strip() or any(c in model for c in ('\r', '\n', '\x00')):
                raise ValueError('Configured model must be a nonempty ID')
            for field in ('provider', 'profile'):
                value = self.spec.get(field, 'krill')
                if not isinstance(value, str) or not value.strip() or any(c in value for c in ('\r', '\n', '\x00')):
                    raise ValueError('Configured provider and profile must be nonempty IDs')
            effort = self.spec.get("reasoning_effort", effort)
            if effort not in {"low", "medium", "high", "xhigh", "max", "ultra"}:
                raise ValueError("unsupported reasoning_effort")
            self._model = model
            self._reasoning_effort = effort
            prompt = self.spec.get("prompt")
            if not isinstance(prompt, str) or not prompt.strip():
                raise ValueError("Codex execution requires a nonempty prompt")
            if self.spec.get('native_research') and any(self.spec.get(k) for k in ('conversation','native_controller','read_only_side')):
                raise ValueError('Native research must be an independent structured-result worker')
            final_response_file = self.spec.get("final_response_file", bool(self.spec.get('native_research')))
            if type(final_response_file) is not bool:
                raise ValueError("final_response_file must be a boolean")
            if self.spec.get('native_research') and not final_response_file:
                raise ValueError('Native research requires a CLI final response file')
            contract = (
                ("\n\nReturn the machine-readable result as your final response, a JSON object only, "
                 "without Markdown fences. The CLI saves this response; do not use tools to write "
                 "a result file. " if final_response_file else
                 f"\n\nWrite your machine-readable result to {self._result_file}. ") +
                "Use JSON: {outcome: completed|infra_error|external_blocked|task_failure, "
                "failure: {code,message,retryable} when unsuccessful, evaluations: [], "
                "usage: [], artifacts: {}, release: {}}. Put proposal/candidate artifacts "
                "and a concrete evaluation plan in artifacts when requested; a proposal also "
                "requires top-level candidate: {artifact: absolute_source_directory, proposal: text}. "
                "Use the work item's checkout as candidate.artifact. Do not claim "
                "a candidate or evaluation exists based on prose alone. Preserve the first "
                "failure. Work only within this work item's scope."
            )
            if self.spec.get('native_research'):
                contract = (
                    '\n\nReturn the machine-readable result as your final response, a JSON object only, '
                    'without Markdown fences. The CLI saves this response; do not use tools to write a result file. '
                    'Use {outcome: completed|infra_error|external_blocked|task_failure, '
                    'failure: {code,message,retryable} when unsuccessful, evaluations: [], usage: [], artifacts: {}, release: {}} '
                    'and the top-level research_review object specified in the task prompt. '
                    'Cite actual evidence and deliver the requested plan. Preserve the first failure and stay within this research scope.'
                )
            self._prompt = prompt + contract
            if self.spec.get("conversation") or self.spec.get('native_controller'):
                self._prompt = prompt
                argv = [codex_binary, *([] if self.spec.get("read_only_side") else ["-p", self.spec.get("profile", "krill")]), "exec"]
                session = self.spec.get("resume_session_id") if not self.spec.get("read_only_side") or (self.spec.get("side_codex_home") and self.spec.get("side_thread_id")) else None
                fork = self.spec.get("fork_session_id") if self.spec.get("read_only_side") else None
                if session:
                    argv.append("resume")
                elif fork:
                    session = fork
                    argv.append("fork")
                argv.extend(["-m", model, "-c", f'model_reasoning_effort="{effort}"',
                             "-c", 'sandbox_mode="' + ('read-only' if self.spec.get('read_only_side') else self.spec.get("sandbox", "workspace-write")) + '"',
                             "-c", 'approval_policy="never"',
                             "-c", "model_auto_compact_token_limit=" + str(self.spec.get("context_compaction_threshold", 60000)),
                             "-c", "tool_output_token_limit=3000", "--json",
                             "--skip-git-repo-check", "--output-last-message", str(self._result_file)])
                if self.spec.get("read_only_side"):
                    argv.extend(["-c", 'web_search="disabled"', "-c", "features.shell_tool=false", "-c", "features.unified_exec=false"])
                elif 'web_search' in self.spec:
                    argv.extend(["-c", 'web_search="' + ('live' if self.spec['web_search'] else 'disabled') + '"'])
                if session:
                    argv.append(session)
                return [*argv, "-"]
            # These flags are verified against the installed CLI; profile preserves
            # the user's provider/auth settings, without copying secrets into a job.
            argv = [codex_binary, "exec", "-p", self.spec.get('profile','krill'), "-m", model,
                    "-c", f'model_reasoning_effort="{effort}"', "--json", "--color", "never",
                    "-c", "model_auto_compact_token_limit=60000",
                    "-c", "tool_output_token_limit=3000"]
            if 'web_search' in self.spec:
                argv.extend(['-c', 'web_search="' + ('live' if self.spec['web_search'] else 'disabled') + '"'])
            paths = self.spec.get("image_paths", [])
            if not isinstance(paths, list) or len(paths) > 4 or not all(isinstance(p, str) and p for p in paths):
                raise ValueError("image_paths must contain at most four local file paths")
            cwd = Path(self._expand(str(self.spec.get("cwd", self.episode_dir)))).resolve()
            for value in paths:
                path = Path(self._expand(value))
                path = (cwd / path).resolve() if not path.is_absolute() else path.resolve()
                if not path.is_file():
                    raise ValueError(f"image file does not exist: {path}")
                argv.extend(["--image", str(path)])
            sandbox = self.spec.get("sandbox", "workspace-write")
            argv.extend(["--skip-git-repo-check", "-s", sandbox])
            if self.spec.get('native_research') and sandbox == 'workspace-write':
                roots=self.spec.get('research_memory_write_roots', [])
                if (not isinstance(roots,list) or not all(isinstance(path,str) and path and Path(path).is_absolute() for path in roots)):
                    raise ValueError('Research memory write roots must be absolute directory paths')
                argv.extend(['-c','sandbox_workspace_write.network_access=true'])
                if roots:
                    argv.extend(['-c','sandbox_workspace_write.writable_roots='+json.dumps(roots)])
            if sandbox != "read-only":
                argv.extend(["--add-dir", str(self.workdir)])
            if final_response_file:
                argv.extend(["--output-last-message", str(self._result_file)])
            if self.spec.get("output_schema") is not None:
                path = Path(self._expand(str(self.spec["output_schema"])))
                path = (cwd / path).resolve() if not path.is_absolute() else path.resolve()
                if not path.is_file():
                    raise ValueError(f"output_schema file does not exist: {path}")
                argv.extend(["--output-schema", str(path)])
            return [*argv, "-"]
        argv = self.spec.get("argv")
        if not isinstance(argv, list) or not argv or not all(isinstance(a, str) for a in argv):
            raise ValueError("argv must be a nonempty list of strings; shell strings are unsupported")
        return [self._expand(a) for a in argv]

    def start(self) -> Execution:
        if self.started_at is not None:
            return self
        self.started_at, self.started_mono = time.time(), time.monotonic()
        try:
            timeout = self.spec.get("timeout_seconds", None if self.spec.get("kind") == "codex" else 1800)
            if timeout is None and self.spec.get("kind") != "codex":
                raise ValueError("native execution requires a positive operation timeout")
            if timeout is not None:
                timeout = float(timeout)
                if not math.isfinite(timeout) or timeout <= 0:
                    raise ValueError("timeout_seconds must be finite and positive")
                self.deadline_mono = self.started_mono + timeout
            if self.deadline_epoch is not None:
                global_deadline = self.started_mono + self.deadline_epoch - self.started_at
                self.deadline_mono = min(self.deadline_mono, global_deadline) if self.deadline_mono is not None else global_deadline
            if self.deadline_mono is not None and self.deadline_mono <= time.monotonic():
                raise TimeoutError("global deadline has already elapsed")
            if "env" in self.spec:
                raise ValueError("use env_from references instead of literal env values")
            self.episode_dir.mkdir(parents=True)
            for name in ("session", "memory", "output"):
                (self.episode_dir / name).mkdir()
            self.socket_root = Path(tempfile.mkdtemp(prefix="cse-"))
            self._result_file = self.episode_dir / self.spec.get("result_file", "result.json")
            self._result_file = self._result_file.resolve()
            if not self._result_file.is_relative_to(self.episode_dir):
                raise ValueError("result_file must be inside the private episode directory")
            self._result_file.parent.mkdir(parents=True, exist_ok=True)
            env = os.environ.copy()
            for dest, source in self.spec.get("env_from", {}).items():
                env[dest] = os.environ[source]
            self._secrets = sorted({v for k, v in env.items() if len(v) >= 8 and
                                    re.search(r"TOKEN|SECRET|PASSWORD|API_KEY|AUTHORIZATION", k, re.I)},
                                   key=len, reverse=True)
            env.update({"SELF_EVOLUTION_EPISODE_DIR": str(self.episode_dir),
                        "SELF_EVOLUTION_SESSION_DIR": str(self.episode_dir / "session"),
                        "SELF_EVOLUTION_MEMORY_DIR": str(self.episode_dir / "memory"),
                        "SELF_EVOLUTION_OUTPUT_DIR": str(self.episode_dir / "output"),
                        "SELF_EVOLUTION_SOCKET_ROOT": str(self.socket_root),
                        "SELF_EVOLUTION_RESULT_FILE": str(self._result_file)})
            if self.spec.get("native_controller"):
                env["SELF_EVOLUTION_ROOT"] = str(self.spec["run_root"])
                env["SELF_EVOLUTION_TURN_ID"] = str(self.spec["turn_task_id"])
            elif self.spec.get('native_research'):
                for name in ('SELF_EVOLUTION_ROOT','SELF_EVOLUTION_TURN_ID','CODEX_THREAD_ID'):
                    env.pop(name,None)
            # An inherited outer deadline must not silently cap an unlimited turn.
            env.pop("SELF_EVOLUTION_DEADLINE_EPOCH", None)
            if self.deadline_mono is not None:
                env["SELF_EVOLUTION_DEADLINE_EPOCH"] = str(self.started_at + self.deadline_mono - self.started_mono)
            cwd = Path(self._expand(str(self.spec.get("cwd", self.episode_dir)))).resolve()
            if self.spec.get("read_only_side"):
                from tools.self_evolution.side_conversation import prepare
                try:
                    cwd = prepare(self.spec,self.episode_dir,self.socket_root,env)
                finally:
                    # env_key names are configurable; protect the selected value
                    # even when its name has no TOKEN/API_KEY suffix.
                    selected_secret=env.get(self.spec.get('_credential_env_key'))
                    if selected_secret and selected_secret not in self._secrets:self._secrets.append(selected_secret)
                    self._secrets.sort(key=len,reverse=True)
                self._provider = self.spec['_resolved_provider']
                self._credential_key_id = self.spec.get('_credential_key_id')
                for key, value in env.items():
                    if len(value) >= 8 and re.search(r'TOKEN|SECRET|PASSWORD|API_KEY|AUTHORIZATION', key, re.I):
                        if value not in self._secrets:self._secrets.append(value)
                self._secrets.sort(key=len,reverse=True)
            argv = self._command()
            executable = str(cwd / argv[0]) if "/" in argv[0] and not Path(argv[0]).is_absolute() else argv[0]
            if shutil.which(executable, path=env.get("PATH")) is None:
                raise FileNotFoundError(f"executable not found or not executable: {argv[0]}")
            reader, self._owner_pipe = os.pipe()
            if self.spec.get('read_only_side'):
                from tools.self_evolution.side_conversation import wrap
                argv = wrap(argv,self.episode_dir,self.socket_root,cwd, self.spec.get("side_codex_home"))
            elif self.spec.get('hide_paths'):
                if not shutil.which('bwrap'):raise RuntimeError('Research evidence isolation requires bwrap')
                wrapper = ['bwrap', '--die-with-parent', '--ro-bind', '/', '/', '--dev-bind', '/dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp']
                for path in self.spec['hide_paths']:
                    wrapper.extend(['--tmpfs', str(Path(path).resolve())])
                wrapper.extend(['--bind', str(self.workdir), str(self.workdir)])
                codex_state = Path(os.environ.get('CODEX_HOME', str(Path.home()/'.codex'))).resolve()
                wrapper.extend(['--bind',str(codex_state),str(codex_state),'--chdir',str(cwd),'--'])
                argv = wrapper + argv
            try:
                # The pipe is inherited by this wrapper only. If the owning
                # controller/batch dies (even SIGKILL), EOF reaps this whole group.
                self.process = subprocess.Popen([sys.executable, str(Path(__file__).resolve()),
                                                  "_owned-exec", str(reader),
                                                  str(min(10, float(self.spec.get("cleanup_grace_seconds", 2)))), *argv],
                                                cwd=cwd, env=env, stdin=subprocess.PIPE,
                                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                                start_new_session=True, pass_fds=(reader,))
            finally:
                os.close(reader)
            self._identity = {"pid": self.process.pid, "pgid": self.process.pid,
                              "hostname": socket.gethostname(), "start_ticks": None}
            try:
                # comm can contain spaces and parentheses; split after the final ')'.
                fields = Path(f"/proc/{self.process.pid}/stat").read_text().rsplit(")", 1)[1].split()
                self._identity["start_ticks"] = int(fields[19])
            except (OSError, ValueError, IndexError):
                pass
            for stream, tail, name in ((self.process.stdout, self._stdout, "stdout"),
                                       (self.process.stderr, self._stderr, "stderr")):
                thread = threading.Thread(target=self._read_stream, args=(stream, tail, name), daemon=True)
                thread.start()
                self._threads.append(thread)
            if self.spec.get("kind") == "codex":
                # Keep prompt delivery off the controller thread: a stuck child
                # must remain cancellable even when its stdin pipe is full.
                thread = threading.Thread(target=self._write_prompt, daemon=True)
                thread.start()
                self._threads.append(thread)
            else:
                self.process.stdin.close()
        except Exception as exc:
            code = "DEADLINE_EXCEEDED" if isinstance(exc, TimeoutError) else "PROCESS_START_FAILED"
            self._record_error(failure(code, str(exc), retryable=False))
            self._finish(forced_failure=self._first_error)
        return self

    def _write_prompt(self) -> None:
        try:
            self.process.stdin.write(self._prompt.encode())
            self.process.stdin.close()
        except (BrokenPipeError, OSError, ValueError):
            pass  # The process outcome and stderr remain the authoritative error.

    def _read_stream(self, stream, tail: _Tail, name: str) -> None:
        pending = bytearray()
        dropping_line = False
        codex = self.spec.get("kind") == "codex"
        try:
            while True:
                chunk = os.read(stream.fileno(), 4096)
                if not chunk:
                    break
                # Codex stdout contains reasoning/tool content: parse facts only.
                if not (codex and name == "stdout"):
                    tail.add(chunk)
                else:
                    tail.total += len(chunk)
                pending.extend(chunk)
                while b"\n" in pending:
                    line, _, rest = pending.partition(b"\n")
                    pending = bytearray(rest)
                    if not dropping_line:
                        self._line(line.decode(errors="replace"), name, codex)
                    dropping_line = False
                if len(pending) > 65536:
                    if not dropping_line:
                        self._line(pending[:2048].decode(errors="replace"), name, False)
                    pending.clear()
                    dropping_line = True
            if pending and not dropping_line:
                self._line(pending.decode(errors="replace"), name, codex)
        finally:
            stream.close()

    def _line(self, line: str, name: str, codex: bool) -> None:
        if codex and name == "stdout":
            try:
                event = json.loads(line)
            except (ValueError, TypeError):
                return
            if not isinstance(event, dict):
                return
            kind = str(event.get("type", "unknown"))
            if self.spec.get('read_only_side') and kind in {'item.completed','item.updated'}:
                item=event.get('item') or {}
                if item.get('type')=='agent_message' and isinstance(item.get('text'),str):
                    _atomic_json(self.workdir/'side-progress.json',{'text':self._redact(item['text'])[:20000], 'at':time.time()})
            with self._telemetry_lock:
                if kind in self._event_counts or len(self._event_counts) < 32:
                    self._event_counts[kind] = self._event_counts.get(kind, 0) + 1
                if kind == "thread.started":
                    self._session_id = event.get("thread_id") or event.get("session_id")
                if kind == "turn.completed" and isinstance(event.get("usage"), dict):
                    try:
                        counts = {key: max(0, int(event["usage"].get(key, 0))) for key in self._usage}
                    except (TypeError, ValueError):
                        counts = None
                    if counts is not None and self._usage_source != "total":
                        self._usage_source = "side_delta" if '_side_usage_baseline' in self.spec else "turn"
                        for key in self._usage:
                            if self._usage_source == 'side_delta':
                                self._usage[key] = max(self._usage[key], counts[key] - self.spec['_side_usage_baseline'].get(key,0))
                            else:self._usage[key] += counts[key]
                # Some CLI versions expose cumulative totals. Convert snapshots
                # into deltas, never sum totals or mix them with turn usage.
                total = event.get("total_token_usage")
                if total is None and isinstance(event.get("info"), dict):
                    total = event["info"].get("total_token_usage")
                if isinstance(total, dict):
                    try:
                        counts = {key: max(0, int(total.get(key, 0))) for key in self._usage}
                    except (TypeError, ValueError):
                        counts = None
                    if counts is not None and self._usage_source != "total":
                        self._usage = dict.fromkeys(self._usage, 0)
                        self._usage_source = "total"
                    if counts is not None:
                        for key, current in counts.items():
                            previous = self._total_snapshot.get(key, 0)
                            self._usage[key] += max(0, current - previous)
                            self._total_snapshot[key] = current
            if kind in {"error", "turn.failed"}:
                err = event.get("error", event.get("message", "Codex execution failed"))
                message = err.get("message", str(err)) if isinstance(err, dict) else str(err)
                codes = [event.get(key) for key in ('code', 'codex_error_info')]
                if isinstance(err, dict):codes.extend(err.get(key) for key in ('code', 'codex_error_info'))
                policy = 'cyber_policy' in codes or 'flagged for possible cybersecurity risk' in message.lower()
                issue = failure("CODEX_POLICY_BLOCK" if policy else "CODEX_ERROR",
                                self._redact(message)[:2000], retryable=not policy)
                issue['event_type'] = kind
                if policy:
                    issue.update(provider_code='cyber_policy', requires_external_resolution=True,
                        action='Preserve the refusal and request the authorized recovery diagnostic. A diagnostic may identify a permitted scoped continuation; it cannot lift provider restrictions. Do not blindly retry, change routes to evade a refusal, or disable checks. Unresolved access restrictions require official support.')
                # Some CLIs follow a detailed error with a generic turn.failed.
                # Keep the explicit provider refusal until a completed turn.
                if not (self._codex_error or {}).get('requires_external_resolution') or policy:
                    self._codex_error = issue
                self._record_error(issue)
            elif kind == 'turn.completed':
                self._codex_error = None  # A recovered stream error is not a failed turn.
            if kind == 'thread.started' or self._usage_source and (kind == 'turn.completed' or isinstance(total, dict)):
                _atomic_json(self.workdir / 'usage-checkpoint.json', {'session_id': self._session_id,
                    'provider': self._provider, 'model': self._model, 'usage': dict(self._usage),
                    **({'credential_key_id':self._credential_key_id} if self._credential_key_id else {}),
                    'source': self._usage_source, 'at': time.time()})
        elif name == "stderr" and re.search(r"error|exception|traceback|fatal", line, re.I):
            self._record_error(failure("STDERR_ERROR", line.strip(), retryable=True))

    def poll(self) -> dict | None:
        if self.result is not None:
            return self.result
        if self.started_at is None:
            return None
        if self.process and self.process.poll() is not None:
            return self._finish()
        if self.deadline_mono is not None and time.monotonic() >= self.deadline_mono:
            return self.cancel("timeout")
        return None

    def cancel(self, reason: str = "cancelled") -> dict:
        if self.result is not None:
            return self.result
        code = {"timeout": "PROCESS_TIMEOUT"}.get(reason, "PROCESS_CANCELLED")
        item = failure(code, reason, retryable=reason == "timeout")
        self._record_error(item)
        return self._finish(forced_failure=item)

    def _stop_group(self) -> dict:
        if self.process is None:
            return {"process_group_released": True, "process_started": False}
        signal_sent = None
        try:
            os.killpg(self.process.pid, signal.SIGTERM)
            signal_sent = "SIGTERM"
        except ProcessLookupError:
            pass
        # Even a terminated leader may leave a descendant holding stdout open.
        try:
            self.process.wait(timeout=min(10, float(self.spec.get("cleanup_grace_seconds", 2))))
        except subprocess.TimeoutExpired:
            pass
        try:
            os.killpg(self.process.pid, signal.SIGKILL)
            signal_sent = "SIGKILL"
        except ProcessLookupError:
            pass
        try:
            self.process.wait(timeout=1)
        except subprocess.TimeoutExpired:
            return {"process_group_released": False, "cleanup_signal": signal_sent}
        return {"process_group_released": True, "cleanup_signal": signal_sent,
                "scope": "local_process_group_only; remote resources require child receipt"}

    def _finish(self, forced_failure: dict | None = None) -> dict:
        release = self._stop_group()
        if self._owner_pipe is not None:
            os.close(self._owner_pipe)
            self._owner_pipe = None
        for thread in self._threads:
            thread.join(timeout=1)
        child: dict = {}
        result_error = None
        if self._result_file and self._result_file.exists():
            try:
                if self.spec.get("conversation") or self.spec.get("native_controller"):
                    response = _read_result_bytes(self._result_file, MAX_RESPONSE_BYTES).decode('utf-8').strip()
                    if not response:
                        raise ValueError("conversation returned no response")
                    child = {"outcome": "completed", "response": response}
                else:
                    child = _read_result_file(self._result_file, MAX_RESPONSE_BYTES if self.spec.get('kind') == 'codex' else MAX_RESULT_BYTES)
            except (OSError, ValueError, TypeError) as exc:
                result_error = failure("INVALID_RESULT", str(exc))
        elif self.spec.get("kind") in {"codex", "evaluate"} or self.spec.get("require_result", True):
            result_error = failure("MISSING_RESULT", "process did not write a structured result")
        if child.get("first_error") or child.get("failure"):
            self._record_error(child.get("first_error") or child["failure"])
        exitcode = self.process.returncode if self.process else None
        process_error = None
        if exitcode not in (0, None):
            process_error = failure("PROCESS_EXIT", f"process exited with code {exitcode}", retryable=True)
        # Native drivers return nonzero for a structured startup failure. Keep
        # that diagnosis and its retry policy instead of a generic PROCESS_EXIT.
        issue = forced_failure or (child.get("failure") if process_error else None) or self._codex_error or process_error or result_error
        if issue:
            self._record_error(issue)
        outcome = "infra_error" if issue else child.get("outcome", "completed")
        if issue and issue.get('requires_external_resolution'):
            outcome = 'external_blocked'
        if self.socket_root:
            try:
                shutil.rmtree(self.socket_root)
                release["socket_directory_removed"] = True
            except OSError as exc:
                release["socket_directory_removed"] = False
                release["cleanup_error"] = self._redact(str(exc))
        usage = child.get("usage", [])
        if self._usage_source:
            usage = [{"provider": self._provider, "model": self._model, **self._usage,
                      "source": f"codex_json_{self._usage_source}", "session_id": self._session_id}]
        elif self.spec.get("kind") == "codex":
            usage = [{"provider": self._provider, "model": self._model, "input_tokens": None,
                      "cached_input_tokens": None, "output_tokens": None,
                      "source": "not_observed", "session_id": self._session_id}]
        if self._credential_key_id:
            usage=[{**item,'credential_key_id':self._credential_key_id} for item in usage]
        release["child"] = child.get("release", {})
        self.result = {
            **child, "outcome": outcome, "failure": issue or child.get("failure"),
            "first_error": self._first_error,
            "terminal_error": self._codex_error,
            "evaluations": child.get("evaluations", []), "usage": usage,
            "artifacts": child.get("artifacts", {}), "release": release,
            "episode_dir": str(self.episode_dir), "session_id": self._session_id,
            "process": {**self.identity, "exitcode": exitcode,
                        "signal": -exitcode if exitcode and exitcode < 0 else None,
                        "elapsed_seconds": round(time.monotonic() - (self.started_mono or time.monotonic()), 6),
                        "stdout_bytes": self._stdout.total, "stderr_bytes": self._stderr.total,
                        "stdout_tail": self._redact(self._stdout.value.decode(errors="replace")),
                        "stderr_tail": self._redact(self._stderr.value.decode(errors="replace")),
                        "events": self._event_counts},
        }
        if self.spec.get("kind") == "codex":
            self.result["execution_model"] = {
                "provider": self._provider, "model": self._model,
                "reasoning_effort": self._reasoning_effort,
                "binding_source": "launch_configuration",
                "session_id": self._session_id,
                "session_id_source": "codex_thread_started" if self._session_id else "not_observed",
                **({'credential_key_id':self._credential_key_id} if self._credential_key_id else {}),
            }
        self.result = json.loads(self._redact(json.dumps(self.result, ensure_ascii=False)))
        # This compact fact record is safe to project; raw Codex JSON is never saved.
        try:
            _atomic_json(self.workdir / "execution.json", self.result)
        except OSError as exc:
            self.result["record_write_error"] = self._redact(str(exc))
        return self.result


def run_batch(spec: dict, workdir: str | Path, deadline_epoch: float | None = None) -> dict:
    """Run a reusable adapter in this process (normally owned by Execution).

    adapter='package.module:factory'; factory(config)->object with prepare(),
    run(task, episode_dir: Path)->structured result, close(). prepare runs once,
    close always runs. A native crash/timeout is handled by the outer Execution
    process group. Per-episode records are persisted immediately for partial loss.
    This API demonstrates reuse; it does not assert a simulator has been validated.
    """
    workdir = Path(workdir).resolve()
    workdir.mkdir(parents=True, exist_ok=True)
    rows, adapter = [], None
    first_error = None
    batch_error = None
    release: dict = {}
    try:
        module, factory_name = spec["adapter"].rsplit(":", 1)
        config = dict(spec.get("config", {}))
        config.setdefault("workdir", str(workdir))
        deadlines = [float(value) for value in (deadline_epoch, config.get("deadline_epoch"),
                    os.environ.get("SELF_EVOLUTION_DEADLINE_EPOCH")) if value is not None]
        if deadlines:
            deadline_epoch = min(deadlines)
            config["deadline_epoch"] = deadline_epoch
        adapter = getattr(importlib.import_module(module), factory_name)(config)
        adapter.prepare()
        for task in spec.get("tasks", []):
            if deadline_epoch is not None and time.time() >= deadline_epoch:
                batch_error = failure("DEADLINE_EXCEEDED", "batch deadline elapsed")
                first_error = first_error or batch_error
                break
            episode = workdir / "episodes" / uuid.uuid4().hex[:12]
            for name in ("session", "memory", "output"):
                (episode / name).mkdir(parents=True, exist_ok=True)
            started = time.monotonic()
            try:
                row = _validate_result(adapter.run(task, episode))
            except Exception as exc:
                row = {"outcome": "infra_error", "failure": failure("ADAPTER_RUN", str(exc), True)}
            row = {**row, "task_id": task.get("id"), "episode_dir": str(episode),
                   "elapsed_seconds": round(time.monotonic() - started, 6)}
            rows.append(row)
            if row.get("failure") and first_error is None:
                first_error = row["failure"]
            _atomic_json(episode / "result.json", row)
            # A later native crash must not erase earlier, fully recorded episodes.
            # The enclosing attempt remains incomplete; only explicit per-row valid
            # evidence may be scored by the controller.
            progress = {"outcome": "infra_error", "failure": failure("BATCH_IN_PROGRESS", "batch not finished"),
                        "evaluations": [value for saved in rows for value in saved.get("evaluations", [])],
                        "usage": [value for saved in rows for value in saved.get("usage", [])],
                        "artifacts": {"episodes": [saved["episode_dir"] for saved in rows]},
                        "release": {"adapter_closed": False}, "episodes": rows}
            if any("smoke_evidence" in saved for saved in rows):
                progress["smoke_evidence"] = [saved["smoke_evidence"] for saved in rows if "smoke_evidence" in saved]
            _atomic_json(workdir / "batch-result.json", progress)
            if os.environ.get("SELF_EVOLUTION_RESULT_FILE"):
                _atomic_json(Path(os.environ["SELF_EVOLUTION_RESULT_FILE"]), progress)
    except (Exception, KeyboardInterrupt) as exc:
        code = "BATCH_CANCELLED" if isinstance(exc, KeyboardInterrupt) else "ADAPTER_PREPARE"
        batch_error = failure(code, str(exc), True)
        first_error = first_error or batch_error
    finally:
        if adapter is not None:
            try:
                receipt = adapter.close()
                release = {"adapter_closed": True, "adapter_receipt": receipt}
            except Exception as exc:
                release = {"adapter_closed": False, "error": str(exc)}
                first_error = first_error or failure("ADAPTER_CLOSE", str(exc), True)
        else:
            release = {"adapter_closed": False, "adapter_created": False}
    outcomes = {row["outcome"] for row in rows}
    if batch_error or not release.get("adapter_closed") or "infra_error" in outcomes or (
            first_error and (not rows or first_error["code"] in {"DEADLINE_EXCEEDED", "BATCH_CANCELLED"})):
        outcome = "infra_error"
    elif "external_blocked" in outcomes:
        outcome = "external_blocked"
    elif "task_failure" in outcomes or first_error:
        outcome = "task_failure"
    else:
        outcome = "completed"
    result = {"outcome": outcome, "failure": batch_error or first_error, "first_error": first_error,
              "evaluations": [value for row in rows for value in row.get("evaluations", [])],
              "usage": [value for row in rows for value in row.get("usage", [])],
              "artifacts": {"episodes": [row["episode_dir"] for row in rows]},
              "release": release, "episodes": rows}
    if any("smoke_evidence" in row for row in rows):
        result["smoke_evidence"] = [row["smoke_evidence"] for row in rows if "smoke_evidence" in row]
    _atomic_json(workdir / "batch-result.json", result)
    if os.environ.get("SELF_EVOLUTION_RESULT_FILE"):
        _atomic_json(Path(os.environ["SELF_EVOLUTION_RESULT_FILE"]), result)
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=["run", "batch"])
    parser.add_argument("spec", type=Path)
    parser.add_argument("--workdir", type=Path, required=True)
    parser.add_argument("--deadline-epoch", type=float)
    args = parser.parse_args(argv)
    spec = json.loads(args.spec.read_text())
    if args.mode == "batch":
        def interrupt(_signum, _frame):
            raise KeyboardInterrupt("batch cancelled")
        previous = {sig: signal.signal(sig, interrupt) for sig in (signal.SIGTERM, signal.SIGINT)}
        try:
            result = run_batch(spec, args.workdir, args.deadline_epoch)
        finally:
            for sig, handler in previous.items():
                signal.signal(sig, handler)
    else:
        execution = Execution(spec, args.workdir, args.deadline_epoch).start()
        previous = {}
        def stop(signum, _frame):
            execution.cancel(f"signal:{signum}")
        for sig in (signal.SIGTERM, signal.SIGINT):
            previous[sig] = signal.signal(sig, stop)
        try:
            while (result := execution.poll()) is None:
                time.sleep(0.05)
        finally:
            for sig, handler in previous.items():
                signal.signal(sig, handler)
    output = os.environ.get("SELF_EVOLUTION_RESULT_FILE")
    if output:
        _atomic_json(Path(output), result)
    print(json.dumps(result, ensure_ascii=False))
    # A structured dependency block is a successfully delivered carrier result.
    # Returning 1 would replace its actionable cause with SCHEDULER_FAILED.
    return 0 if result["outcome"] in {"completed", "external_blocked"} else 1


def _owned_exec(reader: int, grace: float, argv: list[str]) -> int:
    """Small parent-death watchdog; no models, threads, shell or extra state."""
    stopping = False
    def stop(_signum, _frame):
        nonlocal stopping
        stopping = True
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        command = subprocess.Popen(argv, close_fds=True)
    except Exception as exc:
        print(f"ERROR PROCESS_START_FAILED: {exc}", file=sys.stderr)
        return 127
    while command.poll() is None and not stopping:
        ready, _, _ = select.select([reader], [], [], 0.1)
        if ready and not os.read(reader, 1):
            stopping = True
    if stopping:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        os.killpg(os.getpgrp(), signal.SIGTERM)
        try:
            command.wait(timeout=max(0.1, grace - 0.1))
        except subprocess.TimeoutExpired:
            pass
        # Kill any remaining descendants, including a stubborn command; this
        # intentionally ends the wrapper too, leaving no unowned process group.
        os.killpg(os.getpgrp(), signal.SIGKILL)
    code = command.returncode
    if code < 0:
        signal.signal(-code, signal.SIG_DFL)
        os.kill(os.getpid(), -code)
    return code


if __name__ == "__main__" and len(sys.argv) > 1 and sys.argv[1] == "_owned-exec":
    raise SystemExit(_owned_exec(int(sys.argv[2]), float(sys.argv[3]), sys.argv[4:]))
elif __name__ == "__main__":
    raise SystemExit(main())
