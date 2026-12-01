"""md-ak 2.3.0 execution adapter; one durable remote job per attempt.

This adapter runs the configured CLI locally (Wuying), never on a data developer
host. It accepts explicit argv, persists job identity before polling, and requires
both scheduler terminal state and the worker's structured result. CLI availability
does not claim that any GPU, dataset or simulator has been validated.
"""
from __future__ import annotations

import json
from pathlib import Path
import re
import shutil
import time
import uuid

from .worker import Execution, _read_result_file, _atomic_json, _validate_result, failure

TERMINAL = {"SUCCEEDED", "FAILED", "STOPPED", "CANCELLED"}
ACTIVE = {"PENDING", "SCHEDULED", "QUEUED", "RUNNING", "SUBMITTING", "SUBMITTED", "CREATED", "INITIALIZING", "STOPPING"}


def workload_diagnostic(text):
    """User-readable md-ak workload log carries Pod events even without admin access."""
    markers = ('FailedScheduling', 'Insufficient nvidia.com/gpu', 'ImagePullBackOff',
               'ErrImagePull', 'FailedMount', 'CreateContainerConfigError', 'CrashLoopBackOff')
    lines = [line.strip() for line in text.splitlines() if any(word in line for word in markers)]
    if not lines:return None
    message = lines[-1][-4000:]
    return {'code': 'GPU_CAPACITY_UNAVAILABLE' if 'Insufficient nvidia.com/gpu' in message else
                    'POD_SCHEDULING_FAILED' if 'FailedScheduling' in message else 'WORKLOAD_STARTUP_FAILED',
            'message': message, 'source': '.md-ak/workload.log',
            'note': 'Cluster free-GPU totals do not establish schedulability for this job; do not bypass taints or selectors.'}


def render_job(job: dict, run_id: str, timeout: float) -> dict:
    """A JSON document is valid YAML; no textual command or source replacement."""
    for key in ("cluster", "image", "cwd"):
        if not isinstance(job.get(key), str) or not job[key]:
            raise ValueError(f"job.{key} is required")
    if not Path(job["cwd"]).is_absolute():
        raise ValueError("job.cwd must be an absolute path visible on the selected NAS")
    argv = job.get("argv")
    if not isinstance(argv, list) or not argv or not all(isinstance(value, str) for value in argv):
        raise ValueError("job.argv must be a nonempty list")
    gpus = int(job.get("num_gpus", 1))
    if gpus < 1 or timeout <= 0:
        raise ValueError("job num_gpus and timeout must be positive")
    env = job.get("os_env_vars", {})
    for key, value in env.items():
        if re.search(r"TOKEN|SECRET|PASSWORD|API_KEY", key, re.I) and not key.endswith(("_FILE", "_PATH")):
            raise ValueError(f"job env {key} must use a remote credential file reference")
        if not isinstance(value, str):
            raise ValueError("job.os_env_vars values must be strings")
    return {"config_version": 1, "md_ai_kit_version": "2.3.0", "run_id": run_id,
            "cluster": job["cluster"], "image": job["image"], "cwd": job["cwd"],
            "num_gpus": gpus, "check_all_reduce": False, "os_env_vars": env,
            "tasks": [{"name": "self-evolution-batch", "type": "shell", "workload_backend": job.get("workload_backend", "k8s"),
                       "timeout": max(1, int(timeout)), "cmd": argv}]}


def submission_capacity_rejection(receipt):
    """An explicit server admission rejection is different from a lost reply."""
    process = receipt.get('process', {})
    stderr = process.get('stderr_tail', '')
    if (process.get('exitcode') not in (None, 0) and not process.get('stdout_tail')
            and 'HTTP 429' in stderr and 'Active job limit reached for ' in stderr
            and 'jobs are SUBMITTING, SUBMITTED, or RUNNING' in stderr):
        return failure('SCHEDULER_ACTIVE_JOB_LIMIT',
                       'Scheduler explicitly rejected submission at its active job limit; no job was admitted', False)
    return None


class MdAkExecution:
    """Same start/poll interface as Execution, with asynchronous cancel.

    Spec: kind=mdak, mdak_cli (absolute local executable), job (render_job inputs),
    optional publish_argv (explicit pre-submit source/batch transfer command),
    result_path (structured result on a locally visible NAS/mirror), optional
    collect_argv (explicit transfer argv; {result_file} is the local target),
    poll_seconds (default 30), timeout_seconds, cancel_grace_seconds (default 90).
    collect_argv must transfer only this attempt's output; no remote log scraping.
    Transfer argv expands {workdir}, {job_file}, {result_file}, {job_id}; credentials
    stay in the user's configured SSH/CLI environment, never in these arguments.

    start() reattaches when scheduler.json already identifies a job. An ambiguous
    submit is never blindly retried: provide reconciled_job_id for a discovered
    matching run_id, or resolve it externally. This prevents duplicate GPU jobs.
    """

    def __init__(self, spec: dict, workdir: str | Path, deadline_epoch: float | None = None):
        self.spec = dict(spec)
        self.workdir = Path(workdir).resolve()
        self.journal = self.workdir / "scheduler.json"
        self.result: dict | None = None
        self.state: dict = {}
        self.deadline_epoch = deadline_epoch
        self.command: Execution | None = None
        self.command_kind: str | None = None
        self.next_poll = 0.0
        self.cancel_reason: str | None = None
        self.cancel_until: float | None = None
        self.first_error: dict | None = None
        self.started_at: float | None = None
        self._command_count = 0
        self._started = False

    @property
    def identity(self) -> dict:
        return {"kind": "mdak", "job_id": self.state.get("job_id"),
                "run_id": self.state.get("run_id"), "cluster": self.state.get("cluster"),
                "journal": str(self.journal)}

    def _save(self) -> None:
        self.state["updated_at"] = time.time()
        self.state["first_error"] = self.first_error
        self.state["cancel_reason"] = self.cancel_reason
        self.state["cancel_until"] = self.cancel_until
        _atomic_json(self.journal, self.state)

    def _error(self, item: dict) -> None:
        self.first_error = self.first_error or item

    def _launch(self, kind: str, argv: list[str]) -> None:
        self._command_count += 1
        self.command_kind = kind
        timeout = float(self.spec.get("cli_timeout_seconds", 30))
        self.command = Execution({"kind": "command", "argv": argv, "require_result": False,
                                  "timeout_seconds": timeout, "log_tail_bytes": 16384},
                                 self.workdir / "cli" / f"{self._command_count:04d}-{kind}").start()
        self.state["command"] = {"kind": kind, "identity": self.command.identity}
        self._save()

    def _cli(self, *args: str) -> list[str]:
        return [self.spec["mdak_cli"], *args]

    def _transfer_argv(self, key: str) -> list[str]:
        argv = self.spec[key]
        if not isinstance(argv, list) or not argv or not all(isinstance(value, str) for value in argv):
            raise ValueError(f"{key} must be an explicit argv list")
        tokens = {"workdir": self.workdir, "job_file": self.workdir / "job.yaml",
                  "result_file": self.workdir / "collected-result.json", "job_id": self.state.get("job_id")}
        result = []
        for value in argv:
            for key, replacement in tokens.items():
                value = value.replace("{" + key + "}", str(replacement))
            result.append(value)
        return result

    def _submit(self) -> None:
        self.state["state"] = "SUBMITTING"
        self._save()
        self._launch("submit", self._cli("submit", str(self.workdir / "job.yaml")))

    def start(self) -> MdAkExecution:
        if self._started:
            return self
        self._started = True
        self.started_at = time.time()
        try:
            if not Path(self.spec.get("mdak_cli", "")).is_absolute():
                raise ValueError("mdak_cli must be an explicit absolute executable path")
            for name in ("publish_argv", "collect_argv", "progress_argv"):
                if name in self.spec:
                    self._transfer_argv(name)  # Reject malformed transport before a remote side effect.
            self.workdir.mkdir(parents=True, exist_ok=True)
            if self.journal.exists():
                self.state = json.loads(self.journal.read_text())
                self.first_error = self.state.get("first_error")
                self.cancel_reason = self.state.get("cancel_reason")
                self.cancel_until = self.state.get("cancel_until")
                self.started_at = self.state.get("started_at", self.started_at)
                self.deadline_epoch = self.state.get("deadline_epoch", self.deadline_epoch)
                self._command_count = len(list((self.workdir / "cli").glob("*")))
                if self.state.get("result") and not (self.spec.get("reconciled_job_id") or self.spec.get("reconcile")):
                    self.result = self.state["result"]
                    return self
                if self.state.get("result"):
                    self.state["previous_unreleased_result"] = self.state.pop("result")
                    self.cancel_until = None
                if not self.state.get("job_id"):
                    if self.state.get("state") in {"PUBLISHING", "READY_TO_SUBMIT"}:
                        if self.state.get("published") or not self.spec.get("publish_argv"):
                            self._submit()
                        else:
                            self._launch("publish", self._transfer_argv("publish_argv"))
                        return self
                    job_id = self.spec.get("reconciled_job_id")
                    if job_id is None:
                        return self._blocked("AMBIGUOUS_SUBMISSION", "submission identity missing; reconcile exact run_id before retry")
                    self.state["job_id"] = int(job_id)
                    self.state["reconciled"] = True
                    self._save()
                self._launch("detail", self._cli("detail", "--job", str(self.state["job_id"])))
                return self
            execution_timeout = float(self.spec.get("timeout_seconds", self.spec.get("job", {}).get("timeout_seconds", 1800)))
            queue_timeout = float(self.spec.get('queue_timeout_seconds', 0))
            timeout = execution_timeout + queue_timeout
            if self.deadline_epoch is not None:
                timeout = min(timeout, self.deadline_epoch - time.time())
            if timeout <= 0:
                raise ValueError("deadline has elapsed before submission")
            self.deadline_epoch = time.time() + timeout
            run_id = self.spec.get("run_id") or "cse-" + uuid.uuid4().hex[:12]
            materialized = render_job(self.spec["job"], run_id, min(execution_timeout, timeout))
            materialized["os_env_vars"]["SELF_EVOLUTION_DEADLINE_EPOCH"] = str(self.deadline_epoch)
            materialized["os_env_vars"]["NAVIGATION_SCHEDULER_JOB_ID"] = run_id
            self.state = {"state": "PUBLISHING" if self.spec.get("publish_argv") else "READY_TO_SUBMIT", "job_id": None, "run_id": run_id,
                          "cluster": materialized["cluster"], "num_gpus": materialized["num_gpus"],
                          "started_at": self.started_at, "deadline_epoch": self.deadline_epoch}
            self._save()  # Intent precedes side effect; ambiguous retries remain visible.
            _atomic_json(self.workdir / "job.yaml", materialized)
            if self.spec.get("publish_argv"):
                self._launch("publish", self._transfer_argv("publish_argv"))
            else:
                self._submit()
        except Exception as exc:
            self._finish(failure("SCHEDULER_START_FAILED", str(exc)), "infra_error")
        return self

    def _blocked(self, code: str, message: str) -> MdAkExecution:
        self._finish(failure(code, message), "external_blocked")
        return self

    def _parse_detail(self, text: str) -> str:
        from datetime import datetime
        try:
            detail = json.loads(text)
            allocation = detail.get('allocation', {})
            begin, end = allocation.get('started_at'), allocation.get('released_at')
            if begin and end:
                seconds = (datetime.fromisoformat(end.replace('Z','+00:00')) - datetime.fromisoformat(begin.replace('Z','+00:00'))).total_seconds()
                if seconds >= 0 and allocation.get('gpus') == self.spec['gpus']:
                    self.state['allocation'] = allocation
                    self.state['measured_gpu_hours'] = seconds * self.spec['gpus'] / 3600
        except (ValueError,TypeError,KeyError,AttributeError):pass
        run_match = re.search(r"\bRun ID\s*:\s*(\S+)", text)
        if run_match and run_match[1] != self.state["run_id"]:
            raise ValueError("scheduler run_id does not match this attempt")
        if self.state.get("reconciled") and not run_match:
            raise ValueError("reconciled job requires a matching scheduler Run ID")
        match = re.search(r"\bStatus\s*:\s*([A-Za-z_]+)", text)
        if not match:
            try:
                status = str(json.loads(text)["status"]).upper()
            except (ValueError, KeyError, TypeError):
                raise ValueError("scheduler detail has no recognized status")
        else:
            status = match[1].upper()
        if status not in TERMINAL | ACTIVE:
            raise ValueError(f"unknown scheduler status {status}")
        return status

    def poll(self) -> dict | None:
        if self.result is not None or not self._started:
            return self.result
        now = time.time()
        if self.cancel_until is not None and now >= self.cancel_until:
            if self.command:
                self.command.cancel("reconciliation_grace_expired")
            return self._finish(failure("REMOTE_RELEASE_UNCONFIRMED", "remote job release not confirmed within cancellation grace"), "external_blocked")
        if self.deadline_epoch is not None and now >= self.deadline_epoch and not self.cancel_reason:
            self.cancel("timeout")
            if self.result is not None:
                return self.result
        if self.command is not None:
            receipt = self.command.poll()
            if receipt is None:
                return None
            kind = self.command_kind
            directory = self.command.workdir
            self.command = None
            # The bounded CLI directory is removed below. Retain connection
            # retry facts before removing it, including an ultimately successful
            # transfer's earlier handshake failures.
            transport = Path(receipt.get('episode_dir', directory)) / 'transport-attempts.jsonl'
            if transport.is_file() and transport.stat().st_size <= 16384:
                try:receipt['transport_attempts'] = [json.loads(line) for line in transport.read_text().splitlines() if line.strip()]
                except (OSError, ValueError):pass
            text = receipt.get("process", {}).get("stdout_tail", "") + "\n" + receipt.get("process", {}).get("stderr_tail", "")
            # Keep only one bounded diagnostic per CLI operation, rather than
            # a new permanent log tree for every unchanged status poll.
            self.state.setdefault("last_cli", {})[kind] = receipt
            self._save()
            shutil.rmtree(directory, ignore_errors=True)
            if kind == "publish":
                if receipt["outcome"] != "completed":
                    self.state["state"] = "NOT_SUBMITTED"
                    self._error(receipt.get("first_error") or receipt.get("failure"))
                    return self._finish(failure("PUBLISH_FAILED", "source/batch transfer failed before submission", True), "infra_error")
                self.state.update(published=True, state="READY_TO_SUBMIT")
                self._save()
                self._submit()
                return None
            if kind == "submit":
                match = re.search(r"\bjob_id\s*[=:]\s*(\d+)", text)
                if not match:
                    rejected = submission_capacity_rejection(receipt)
                    if rejected:
                        self.state['state'] = 'NOT_SUBMITTED'
                        return self._finish(rejected, 'infra_error')
                    if not receipt.get("process", {}).get("pid"):
                        return self._finish(receipt.get("failure") or failure("SUBMIT_NOT_STARTED", "CLI process did not start", True), "infra_error")
                    # Even a timeout/nonzero CLI may have created a job server-side.
                    return self._finish(failure("AMBIGUOUS_SUBMISSION", "submit returned no job_id; reconcile exact run_id before retry"), "external_blocked")
                self.state.update(job_id=int(match[1]), state="PENDING")
                self._save()  # Durable remote identity BEFORE any detail/stop operation.
                if self.cancel_reason:
                    self._launch("stop", self._cli("stop", "--job", match[1]))
                else:
                    self.next_poll = 0
                return None
            if receipt["outcome"] != "completed":
                if kind in {"workload", "workload-list", "progress"}:
                    # Optional diagnostics must not become the trial's first error.
                    if kind.startswith('workload'):
                        self.state.setdefault('workload_read_failures', []).append({
                            'at': now, 'kind': kind, 'failure': receipt.get('failure'), 'message': text[-3000:]})
                        self._save()
                    self.next_poll = now + float(self.spec.get("poll_seconds", 30))
                    return None
                self._error(receipt.get("first_error") or receipt.get("failure") or failure("CLI_FAILED", kind))
                if kind == "collect":
                    history = self.state.setdefault('collection_failures', [])
                    history.append({'at': now, 'failure': receipt.get('failure'),
                                    'first_error': receipt.get('first_error'),
                                    'stderr_tail': receipt.get('process', {}).get('stderr_tail', '')[-3000:]})
                    transient = ((receipt.get('failure') or {}).get('code') == 'PROCESS_TIMEOUT'
                        or any(marker in text.lower() for marker in ('kex_exchange_identification',
                            'ssh_exchange_identification', 'connection reset', 'connection closed',
                            'connection timed out', 'broken pipe')))
                    retries = self.state.get('collect_retries', 0)
                    if self.state.get('state') in TERMINAL and transient and retries < 2:
                        self.state['collect_retries'] = retries + 1
                        self._save()
                        self._launch('collect', self._transfer_argv('collect_argv'))
                        return None
                    issue = failure('RESULT_COLLECTION_FAILED', 'terminal remote job result could not be collected', False)
                    issue.update(recovery_scope='same_job_collection', job_id=self.state.get('job_id'),
                                 run_id=self.state.get('run_id'), collect_retries=retries)
                    return self._finish(issue, 'infra_error')
                self.next_poll = now + float(self.spec.get("poll_seconds", 30))
                self._save()
                return None
            if kind == "detail":
                try:
                    self.state["state"] = self._parse_detail(text)
                except ValueError as exc:
                    self._error(failure("INVALID_SCHEDULER_DETAIL", str(exc), True))
                    self.next_poll = now + float(self.spec.get("poll_seconds", 30))
                    self._save()
                    return None
                self._save()
                if self.state["state"] in TERMINAL:
                    if self.spec.get("collect_argv"):
                        self._launch("collect", self._transfer_argv("collect_argv"))
                        return None
                    return self._collect()
                if self.cancel_reason:
                    self._launch("stop", self._cli("stop", "--job", str(self.state["job_id"])))
                    return None
                if self.spec.get('progress_argv') and self.state['state'] == 'RUNNING':
                    self._launch('progress',self._transfer_argv('progress_argv'))
                    return None
            elif kind == "collect":
                return self._collect()
            elif kind == 'workload-list':
                # md-ak returns HTTP 416 when a requested range exceeds EOF,
                # sometimes with CLI exit 0. Size the range from the same job.
                match = re.search(r'^\s*FILE\s+(\d+)\s+workload\.log\s*$', text, re.M)
                if match and int(match[1]) > 0:
                    size = int(match[1]);limit = min(size, 12000)
                    self._launch('workload', self._cli('storage', '--job', str(self.state['job_id']),
                        '--offset', str(size - limit), '--limit', str(limit), 'cat', '.md-ak/workload.log'))
                    return None
                if not match:
                    self.state.setdefault('workload_read_failures', []).append({
                        'at': now, 'kind': kind, 'message': text[-3000:] or 'No workload.log size in directory listing'})
                self._save()
            elif kind == 'workload':
                if 'Error reading' in text or 'Client Error:' in text:
                    self.state.setdefault('workload_read_failures', []).append({
                        'at': now, 'kind': kind, 'message': text[-3000:]})
                else:
                    diagnostic = workload_diagnostic(text)
                    if diagnostic:self.state['workload_diagnostic'] = {**diagnostic,'observed_at':time.time()}
                self._save()
            # stop's acknowledgement is not release; next detail establishes that.
            self.next_poll = now + float(self.spec.get("poll_seconds", 30))
            if (kind == 'detail' and self.state.get('state') in {'SUBMITTED','PENDING','SCHEDULED','QUEUED','CREATED','INITIALIZING'}
                    and now - (self.started_at or now) >= 60
                    and now - self.state.get('workload_diagnostic_checked_at',0) >= 300):
                self.state['workload_diagnostic_checked_at'] = now
                self._launch('workload-list', self._cli('storage', '--job', str(self.state['job_id']),
                             'ls', '.md-ak'))
                return None
        if time.time() >= self.next_poll and self.state.get("job_id"):
            self._launch("detail", self._cli("detail", "--job", str(self.state["job_id"])))
        return None

    def cancel(self, reason: str = "cancelled") -> dict | None:
        if self.result is not None:
            return self.result
        if self.cancel_reason:
            # The controller may call cancel instead of poll on every tick.
            # Continue the existing stop/detail/grace state machine, never send
            # a fresh stop or reset its deadline merely because cancel repeats.
            return self.poll()
        self.cancel_reason = reason
        self.cancel_until = time.time() + min(90, float(self.spec.get("cancel_grace_seconds", 90)))
        self._save()
        if self.command_kind == "submit" and self.command is not None:
            # Let bounded submit finish to recover its real job ID before stop.
            return None
        if self.command:
            self.command.cancel("remote_cancellation_requested")
            self.command = None
        if self.state.get("job_id"):
            self._launch("stop", self._cli("stop", "--job", str(self.state["job_id"])))
            return None
        if self.state.get("state") in {"PUBLISHING", "READY_TO_SUBMIT", "NOT_SUBMITTED"}:
            self.state["state"] = "NOT_SUBMITTED"
            return self._finish(failure("CANCELLED_BEFORE_SUBMISSION", reason), "infra_error")
        return self._finish(failure("AMBIGUOUS_SUBMISSION", "cannot confirm remote identity for cancellation"), "external_blocked")

    def _collect(self) -> dict:
        path = self.workdir / "collected-result.json" if self.spec.get("collect_argv") else Path(self.spec.get("result_path", str(self.workdir / "result.json")))
        child = {}
        issue = None
        try:
            child = _read_result_file(path)
        except (OSError, ValueError, TypeError) as exc:
            issue = failure("MISSING_OR_INVALID_REMOTE_RESULT", str(exc), True)
        if self.cancel_reason:
            issue = failure("REMOTE_TIMEOUT" if self.cancel_reason == "timeout" else "REMOTE_CANCELLED", self.cancel_reason)
        elif self.state.get("state") != "SUCCEEDED":
            # FAILED is a scheduler terminal state, not a diagnosis. Preserve the
            # native worker's actionable failure and deterministic retry policy.
            issue = child.get('failure') or issue or failure("SCHEDULER_FAILED", f"scheduler ended {self.state.get('state')}", True)
        if child.get('first_error') or child.get('failure'):
            self._error(child.get('first_error') or child['failure'])
        return self._finish(issue, "infra_error" if issue else child.get("outcome", "infra_error"), child)

    def _finish(self, issue: dict | None, outcome: str, child: dict | None = None) -> dict:
        child = child or {}
        if issue:
            self._error(issue)
            if self.state.get('workload_diagnostic'):
                issue = {**issue, 'workload_diagnostic': self.state['workload_diagnostic']}
        released = self.state.get("state") in TERMINAL or (
            not self.state.get("job_id") and self.state.get("state") != "SUBMITTING")
        self.result = {**child, "outcome": outcome, "failure": issue or child.get("failure"),
                       "first_error": self.first_error or child.get("first_error") or child.get("failure"),
                       "evaluations": child.get("evaluations", []), "usage": child.get("usage", []),
                       "artifacts": child.get("artifacts", {}),
                       "workload_diagnostic": self.state.get("workload_diagnostic"), "scheduler": self.identity | {"state": self.state.get("state")},
                       "release": {"scheduler_released": released, "child": child.get("release", {})},
                       "process": {"elapsed_seconds": time.time() - (self.started_at or time.time())}}
        if self.state.get('measured_gpu_hours') is not None:
            self.result.update(gpu_hours=self.state['measured_gpu_hours'],allocation=self.state['allocation'])
        self.state["result"] = self.result
        self._save()
        _atomic_json(self.workdir / "execution.json", self.result)
        return self.result


class MdAkReconciliation:
    """One bounded read-only detail request. Never start/restart an MdAkExecution."""
    def __init__(self, spec, identity, workdir):
        self.parser = MdAkExecution(spec, workdir)
        self.parser.state = dict(identity)
        self.workdir = Path(workdir)
        self.command = None

    def start(self):
        job_id = self.parser.state.get('job_id')
        if type(job_id) is not int or job_id <= 0:
            raise ValueError('Reconciliation needs the original concrete job ID')
        self.command = Execution({'kind': 'command',
            'argv': [self.parser.spec['mdak_cli'], 'detail', '--job', str(job_id)],
            'require_result': False, 'timeout_seconds': min(30, self.parser.spec.get('cli_timeout_seconds', 30)),
            'log_tail_bytes': 16384}, self.workdir).start()
        return self

    def poll(self):
        result = self.command.poll()
        if result is None:return None
        receipt = {'job_id': self.parser.state['job_id'], 'run_id': self.parser.state.get('run_id'),
                   'observed_at': time.time(), 'state': None, 'evidence': str(self.workdir / 'execution.json')}
        if result.get('outcome') == 'completed':
            try:
                output = result.get('process', {}).get('stdout_tail', '')
                try:detail = json.loads(output)
                except ValueError:detail = {}
                for key in ('job_id', 'run_id'):
                    if isinstance(detail, dict) and key in detail and str(detail[key]) != str(receipt[key]):
                        raise ValueError('scheduler ' + key + ' does not match this attempt')
                receipt['state'] = self.parser._parse_detail(output)
            except ValueError as error:receipt['error'] = str(error)
        else:receipt['error'] = result.get('failure')
        return receipt
