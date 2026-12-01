"""Private Codex CLI event recording and bounded, sanitized dashboard projections.

Recorder(root, review_id, meta).user_prompt(prompt); .event(cli_json_event);
.finish(meta).  .meta contains the immediately observed session_id.  event()
returns that ID for thread.started; publish(force=True) is an explicit flush.

Only CLI-visible messages are recorded; internal reasoning is omitted. No
rollout/auth store is read. CLI event contract: https://learn.chatgpt.com/docs/non-interactive-mode
"""
from __future__ import annotations

import copy
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
import time
from datetime import datetime, timezone
from typing import Any, Iterable

ID = re.compile(r"^[A-Za-z0-9_-]{1,120}$")
MESSAGE_BYTES, OUTPUT_BYTES = 20 * 1024, 8 * 1024
REDACTED = "[REDACTED]"
WITHHELD = "[Output withheld: private credentials, environment, or evaluation data]"
META_FIELDS = (
    "review_id", "session_id", "model", "reasoning_effort", "status",
    "started_at", "ended_at", "next_checkpoint_at", "execution_mode", "stage",
    "profile", "model_provider", "provider_config_source", "provider_verification", "task_kind", "routing_policy", "observed_identity",
)
USAGE_FIELDS = ("input_tokens", "output_tokens", "cached_input_tokens",
                "reasoning_output_tokens", "total_tokens")
USAGE_BASIS = "session_cumulative_checkpoint"
ACCOUNTING_VERSION = "session-checkpoints-v2"
SECRET_KEY = re.compile(
    r"(?i)(?:api[_-]?key|access[_-]?token|refresh[_-]?token|secret|password|passwd|"
    r"credential|authorization|cookie|(?:^|_)(?:token|key)$)"
)
SENSITIVE_PATH = re.compile(
    r"(?i)(?:^|[/\\\s'\"])(?:private|secrets?|credentials?)(?:[/\\\s'\"]|$)|"
    r"\.zshrc\b|\.bashrc\b|\.env(?:\b|[._])|\.codex[/\\]auth|"
    r"provider[-_](?:auth|store)|(?:actor|admin)\.token|dashboard-auth\.json|"
    r"holdout|ground[_ -]?truth|oracle[_ -]?(?:goal|path|waypoint)|private[_ -]?goal|"
    r"reference[_ -]?plan|answer[_ -]?key"
)
PRIVATE_TEXT = re.compile(
    r"(?i)(?:holdout[_ -]?(?:answer|goal|truth)|private[_ -]?goal|ground[_ -]?truth|"
    r"oracle[_ -]?(?:waypoint|position)|answer[_ -]?key)\s*[\"']?\s*[:=]"
)
KEY_VALUE = re.compile(
    r"(?i)([\"']?(?:[a-z0-9_-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|"
    r"secret|password|passwd|credential)[a-z0-9_-]*|[a-z0-9_]+_(?:token|key)|"
    r"token|authorization|cookie)[\"']?\s*[:=]\s*)"
    r"(?:\"(?:\\.|[^\"\\])*\"|'(?:\\.|[^'\\])*'|[^\s,;}]+)"
)


def utcnow() -> str:
    return datetime.now(timezone.utc).isoformat()


def _read(path: Path, default: Any = None) -> Any:
    try:
        return json.loads(path.read_text())
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def _directory(path: Path, mode: int) -> None:
    if path.is_symlink():
        raise ValueError("recording directories cannot be symlinks")
    path.mkdir(parents=True, exist_ok=True, mode=mode)
    if mode == 0o700:
        path.chmod(mode)


def _atomic(path: Path, value: Any, mode: int = 0o644) -> None:
    if path.is_symlink():
        raise ValueError("recording files cannot be symlinks")
    fd, temporary = tempfile.mkstemp(prefix=f".{path.name}.{os.getpid()}.", dir=path.parent)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2, allow_nan=False)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def _usage(value: Any) -> dict[str, int]:
    if not isinstance(value, dict):
        return {}
    result = {k: v for k, v in value.items() if k in USAGE_FIELDS
              and isinstance(v, int) and not isinstance(v, bool) and v >= 0}
    if "total_tokens" not in result and {"input_tokens", "output_tokens"} <= result.keys():
        result["total_tokens"] = result["input_tokens"] + result["output_tokens"]
    return result


def _bounded(text: str, limit: int) -> tuple[str, bool]:
    raw = text.encode("utf-8")
    if len(raw) <= limit:
        return text, False
    suffix = "\n[Truncated; full CLI event retained privately]"
    return raw[:limit - len(suffix.encode())].decode("utf-8", errors="ignore") + suffix, True


class Sanitizer:
    """Allowlisted extraction still precedes these defense-in-depth filters."""
    def __init__(self, root: Path, values: Iterable[str] = (), files: Iterable[Path] = ()):
        known = {v for v in values if isinstance(v, str) and len(v) >= 6}
        known.update(v for k, v in os.environ.items() if SECRET_KEY.search(k) and len(v) >= 6)
        # Explicit run-owned paths only; no shell startup files or home scan.
        candidates = [root / "private" / n for n in (
            "embedding-api-key", "bailian-token-key", "dashboard-auth.json",
        )] + [Path(p) for p in files]
        for path in candidates:
            try:
                if path.is_symlink() or not path.is_file() or path.stat().st_size > 65536:
                    continue
                content = path.read_text().strip()
                if path.suffix == ".json":
                    self._collect(json.loads(content), known)
                elif len(content) >= 6:
                    known.add(content)
            except (OSError, UnicodeError, json.JSONDecodeError):
                continue
        self.known = sorted(known, key=len, reverse=True)

    @classmethod
    def _collect(cls, obj: Any, known: set[str]) -> None:
        if isinstance(obj, dict):
            for key, value in obj.items():
                if SECRET_KEY.search(key) and isinstance(value, str) and len(value) >= 6:
                    known.add(value)
                elif isinstance(value, (dict, list)):
                    cls._collect(value, known)
        elif isinstance(obj, list):
            for value in obj:
                cls._collect(value, known)

    def text(self, value: Any) -> str:
        text = value if isinstance(value, str) else ""
        text = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", text)
        text = "".join(c for c in text if c in "\n\r\t" or ord(c) >= 32)
        for value in self.known:
            text = text.replace(value, REDACTED)
        text = re.sub(r"-----BEGIN [^-]*PRIVATE KEY-----.*?-----END [^-]*PRIVATE KEY-----",
                      REDACTED, text, flags=re.S)
        text = re.sub(r"(?i)\bBearer\s+[^\s\"'<>;,]+", "Bearer " + REDACTED, text)
        text = re.sub(r"\bsk-[A-Za-z0-9_.-]{8,}", REDACTED, text)
        text = re.sub(r"\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|"
                      r"AKIA[A-Z0-9]{16}|LTAI[A-Za-z0-9]{12,})\b", REDACTED, text)
        text = re.sub(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", REDACTED, text)
        text = re.sub(r"(https?://)[^\s/@:]+:[^\s/@]+@", r"\1[REDACTED]@", text)
        return KEY_VALUE.sub(lambda m: m[1] + REDACTED, text)

    def content(self, value: Any, limit: int = MESSAGE_BYTES) -> tuple[str, bool]:
        if isinstance(value, str) and PRIVATE_TEXT.search(value):
            return "[Private evaluation content withheld]", False
        return _bounded(self.text(value), limit)


def _is_reasoning(event: dict[str, Any]) -> bool:
    item = event.get("item") if isinstance(event.get("item"), dict) else {}
    return any("reasoning" in str(v).lower() or str(v).lower() in {"analysis", "hidden_analysis"}
               for v in (event.get("type", ""), event.get("channel", ""),
                         item.get("type", ""), item.get("channel", "")))


def _held(stage: Any) -> bool:
    return bool(re.search(r"(?i)holdout|held[_ -]?out|sealed[_ -]?eval", str(stage or "")))


def _withhold_output(command: str) -> bool:
    return bool(SENSITIVE_PATH.search(command) or
                re.search(r"\bprintenv\b|(?:^|[\s'\";&|])(?:env|set)\s*(?:$|['\";&|])|"
                          r"os\.environ|process\.env|/proc/[^\s]*/environ", command))


class Recorder:
    def __init__(self, root: str | Path, review_id: str, meta: dict[str, Any], *,
                 secret_values: Iterable[str] = (), secret_files: Iterable[Path] = (),
                 publish_interval: float = 2.0):
        if not ID.fullmatch(review_id):
            raise ValueError("invalid review_id")
        self.root, self.review_id = Path(root).resolve(), review_id
        self.work = self.root / "control" / "reviews" / review_id
        self.public = self.root / "reports" / "codex"
        _directory(self.work, 0o700)
        _directory(self.public, 0o755)
        self.sanitizer = Sanitizer(self.root, secret_values, secret_files)
        state = _read(self.work / "recording-state.json", {})
        self.meta = {"review_id": review_id, "session_id": None, "model": None,
                     "reasoning_effort": None, "status": "running", "started_at": utcnow(),
                     "ended_at": None, "next_checkpoint_at": None, "execution_mode": None,
                     "stage": None, "usage": None, **state.get("meta", {}), **meta}
        self.meta["review_id"] = review_id
        if "next_review_at" in meta:
            self.meta["next_checkpoint_at"] = meta["next_review_at"]
        self.messages = {m["id"]: m for m in state.get("messages", [])}
        self.limitations = state.get("limitations", [
            "Internal reasoning is omitted; this is the available CLI-visible transcript.",
            "Command outputs and messages are bounded; private inputs and credentials are withheld.",
        ])
        self._usage_turns = state.get("usage_turns", {})
        self._turn = state.get("turn", 0)
        self._user_count = state.get("user_count", 0)
        self._last_publish, self._dirty = 0.0, True
        self.publish_interval = max(0.0, float(publish_interval))
        self._closed = False
        flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(self.work / "events.full.jsonl", flags, 0o600)
        os.fchmod(fd, 0o600)
        self._events = os.fdopen(fd, "a", encoding="utf-8", buffering=1)
        self.publish(force=True)

    def _raw(self, event: dict[str, Any]) -> None:
        if self._closed:
            raise RuntimeError("recorder is closed")
        self._events.write(json.dumps(event, ensure_ascii=False, allow_nan=False) + "\n")
        self._events.flush()

    def _put(self, message: dict[str, Any]) -> None:
        before = self.messages.get(message["id"], {})
        # An item updates in place; no duplicate start/completion/status rows.
        merged = {**before, **message}
        if before.get("at"):
            merged["at"] = before["at"]
        if merged != before:
            self.messages[message["id"]] = merged
            self._dirty = True

    def user_prompt(self, prompt: str) -> None:
        self._user_count += 1
        at = utcnow()
        self._raw({"type": "user.dispatch", "at": at, "text": prompt})
        text, truncated = self.sanitizer.content(prompt)
        self._put({"id": f"user-{self._user_count}", "at": at, "role": "user",
                   "type": "user_message", "text": text, "status": "dispatched",
                   "truncated": truncated, "_holdout": _held(self.meta.get("stage"))})
        self.publish(force=True)

    def event(self, event: dict[str, Any]) -> str | None:
        if not isinstance(event, dict):
            raise TypeError("CLI event must be an object")
        if _is_reasoning(event):
            return None
        self._raw(event)
        kind, at = event.get("type", ""), event.get("timestamp") or event.get("at") or utcnow()
        session_id = None
        if kind == "thread.started":
            value = event.get("thread_id") or event.get("session_id")
            if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,200}", value):
                session_id = self.meta["session_id"] = value
                self._dirty = True
        elif kind == "turn.started":
            self._turn += 1
            self.meta["status"] = "running"
            self._dirty = True
        elif kind == "turn.completed":
            usage = _usage(event.get("usage"))
            if not usage:
                self._limitation("A CLI turn completed without reported usage; displayed totals cover only reported usage.")
            key = str(event.get("turn_id") or self._turn)
            if usage and self._usage_turns.get(key) != usage:
                self._usage_turns[key] = usage
                previous = _usage(self.meta.get("usage"))
                if usage.get("total_tokens", 0) < previous.get("total_tokens", 0):
                    self._limitation("A nonmonotone cumulative usage checkpoint was retained privately; the public high watermark was preserved. A lower value alone does not establish a counter reset.")
                else:
                    self.meta["usage"] = {k: max(previous.get(k, 0), usage.get(k, 0))
                                          for k in USAGE_FIELDS if k in previous or k in usage}
                self._dirty = True
        elif kind in {"error", "turn.failed"}:
            self.meta["status"] = "failed"
            error = event.get("error", event.get("message", "CLI execution failed"))
            value = error.get("message", "CLI execution failed") if isinstance(error, dict) else error
            text, cut = self.sanitizer.content(value)
            self._put({"id": "error-" + str(self._turn), "at": at, "role": "system",
                       "type": "error", "text": text, "status": "failed", "truncated": cut,
                       "_holdout": _held(self.meta.get("stage"))})
        elif kind in {"item.started", "item.updated", "item.completed"}:
            item = event.get("item")
            if isinstance(item, dict):
                self._item(item, event, at)
            elif event.get("item_type"):
                self._limitation("Legacy item metadata has no message or command content; transcript unavailable for those items.")
        self.publish(force=kind in {"thread.started", "turn.started", "turn.completed", "error", "turn.failed"})
        return session_id

    def _limitation(self, text: str) -> None:
        if text not in self.limitations:
            self.limitations.append(text)
            self._dirty = True

    def _item(self, item: dict[str, Any], event: dict[str, Any], at: str) -> None:
        if item.get("private") or event.get("private") or item.get("visibility") == "private":
            self._limitation("Explicitly private CLI items are withheld.")
            return
        typ = item.get("type", "")
        ident = item.get("id")
        if not isinstance(ident, str):
            self._limitation("A CLI item without an ID was omitted; history was not inferred.")
            return
        if not re.fullmatch(r"[A-Za-z0-9_.:-]{1,200}", ident):
            self._limitation("A CLI item with an invalid ID was omitted.")
            return
        mid = f"turn-{self._turn}:{ident}"
        status = item.get("status", "completed" if event["type"] == "item.completed" else "in_progress")
        m = {"id": mid, "at": self.sanitizer.text(at)[:80], "role": "assistant", "type": typ,
             "status": self.sanitizer.text(status)[:80],
             "_holdout": _held(self.meta.get("stage")) or _held(event.get("split")) or _held(item.get("split"))}
        truncated = False
        if typ in {"agent_message", "assistant_message"}:
            m["text"], truncated = self.sanitizer.content(item.get("text", ""))
        elif typ == "command_execution":
            m["role"], m["tool_name"] = "tool", "shell"
            command = item.get("command", self.messages.get(mid, {}).get("command", ""))
            if not isinstance(command, str):
                command = "[Unsupported command encoding]"
            m["command"], cut = self.sanitizer.content(command, OUTPUT_BYTES)
            previous = self.messages.get(mid, {})
            sensitive = previous.get("_sensitive", False) or _withhold_output(command)
            m["_sensitive"] = sensitive
            if sensitive:
                m["command"] = "[Private command withheld]"
                m["output"] = WITHHELD
            elif "aggregated_output" in item or "output" in item:
                m["output"], truncated = self.sanitizer.content(item.get("aggregated_output", item.get("output", "")), OUTPUT_BYTES)
            truncated = truncated or cut
        elif typ == "file_change":
            m["role"], m["tool_name"] = "tool", "file_change"
            lines = []
            for change in item.get("changes", [])[:200]:
                if not isinstance(change, dict):
                    continue
                path = str(change.get("path", ""))
                path = "[Private path withheld]" if SENSITIVE_PATH.search(path) else path
                lines.append(f"{change.get('kind', 'changed')}: {path}")
            m["text"], truncated = self.sanitizer.content("\n".join(lines))
        elif typ in {"mcp_tool_call", "tool_call", "web_search"}:
            m["role"] = "tool"
            name = item.get("tool") or item.get("tool_name") or typ
            server = item.get("server")
            m["tool_name"] = self.sanitizer.text((str(server) + "/" if server else "") + str(name))[:240]
            # Tool argument/result objects may contain credentials or private
            # ground truth. Publish tool identity/status only, never raw blobs.
            m["text"] = self.sanitizer.text(item.get("query", "")) if typ == "web_search" else ""
        elif typ in {"todo_list", "plan"}:
            lines = [str(x.get("text", "")) for x in item.get("items", []) if isinstance(x, dict)]
            m["text"], truncated = self.sanitizer.content("\n".join(lines) or item.get("text", ""))
        else:
            self._limitation("Unsupported CLI item types are retained privately and omitted from the public transcript.")
            return
        if truncated:
            m["truncated"] = True
        self._put(m)

    def _projection(self) -> dict[str, Any]:
        revealed = _read(self.root / "run.json", {}).get("holdout_revealed") is True
        held = _held(self.meta.get("stage")) and not revealed
        metadata = {k: self.sanitizer.text(self.meta[k])[:240] if isinstance(self.meta.get(k), str)
                    else None for k in META_FIELDS}
        metadata["usage"] = _usage(self.meta.get("usage")) or None
        metadata["usage_basis"] = USAGE_BASIS
        metadata["accounting_version"] = ACCOUNTING_VERSION
        messages = []
        if not held:
            for row in self.messages.values():
                if row.get("_holdout") and not revealed:
                    continue
                safe = {k: copy.deepcopy(v) for k, v in row.items() if not k.startswith("_")}
                # Reapply filtering in case a known secret appeared after the
                # partial event or was split across updates.
                for k in ("text", "command", "output", "tool_name"):
                    if k in safe:
                        safe[k], cut = self.sanitizer.content(safe[k], OUTPUT_BYTES if k in {"command", "output"} else MESSAGE_BYTES)
                        if cut:
                            safe["truncated"] = True
                messages.append(safe)
        limitations = list(self.limitations)
        if held:
            limitations.append("Holdout-stage transcript is withheld before the explicit reveal; health and usage remain visible.")
        metadata.update(schema_version=1, transcript_available=bool(messages), messages=messages,
                        limitations=limitations, holdout_withheld=held)
        return metadata

    def publish(self, force: bool = False) -> bool:
        if not force and (not self._dirty or time.monotonic() - self._last_publish < self.publish_interval):
            return False
        state = {"meta": self.meta, "messages": list(self.messages.values()),
                 "limitations": self.limitations, "usage_turns": self._usage_turns,
                 "turn": self._turn, "user_count": self._user_count}
        _atomic(self.work / "recording-state.json", state, 0o600)
        projection = self._projection()
        _publish(self.public, self.review_id, projection)
        self._last_publish, self._dirty = time.monotonic(), False
        return True

    def finish(self, meta: dict[str, Any] | None = None) -> None:
        if self._closed:
            return
        if meta:
            # Missing final usage must not erase already observed CLI usage.
            final_usage = _usage(meta.get("usage"))
            previous_usage = _usage(self.meta.get("usage"))
            self.meta.update({k: v for k, v in meta.items() if k != "usage"})
            if final_usage.get("total_tokens", 0) >= previous_usage.get("total_tokens", 0) and final_usage:
                self.meta["usage"] = {k: max(previous_usage.get(k, 0), final_usage.get(k, 0))
                                      for k in USAGE_FIELDS if k in previous_usage or k in final_usage}
            if "next_review_at" in meta:
                self.meta["next_checkpoint_at"] = meta["next_review_at"]
        self.meta.setdefault("ended_at", utcnow())
        if self.meta.get("ended_at") is None:
            self.meta["ended_at"] = utcnow()
        if self.meta.get("status") == "running":
            self.meta["status"] = "completed"
        self._raw({"type": "recording.finished", "at": utcnow(), "metadata": meta or {}})
        self.publish(force=True)
        self._events.close()
        self._closed = True


def _publish(public: Path, review_id: str, projection: dict[str, Any]) -> None:
    lock_path = public / ".index.lock"
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
    with os.fdopen(fd, "r+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        _atomic(public / (review_id + ".json"), projection)
        current = _read(public / "index.json", {"sessions": []})
        sessions = {r["review_id"]: r for r in current.get("sessions", []) if isinstance(r, dict) and ID.fullmatch(str(r.get("review_id", "")))}
        sessions[review_id] = {k: v for k, v in projection.items() if k in META_FIELDS or k in {"usage", "usage_basis", "accounting_version", "transcript_available", "holdout_withheld"}}
        _atomic(public / "index.json", {"schema_version": 1, "sessions": sorted(sessions.values(), key=lambda r: (r.get("started_at") or "", r["review_id"]), reverse=True)})


def import_legacy(root: str | Path, *, defaults: dict[str, Any] | None = None) -> int:
    """Publish metadata-only legacy reviews, never synthesize lost dialogue.

    defaults are explicit caller-provided provenance (e.g. the verified old
    CLI config). Unknown model/session/time fields remain null without it.
    """
    root = Path(root).resolve()
    public = root / "reports" / "codex"
    _directory(public, 0o755)
    stamps: dict[str, dict[str, Any]] = {}
    try:
        lines = (root / "control" / "supervisor-events.jsonl").read_text().splitlines()
    except FileNotFoundError:
        lines = []
    for line in lines:
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        rid = event.get("review_id")
        if not isinstance(rid, str) or not ID.fullmatch(rid):
            continue
        row = stamps.setdefault(rid, {})
        if event.get("type") == "review_started":
            row.update(started_at=event.get("at"), status="running")
        elif event.get("type") == "review_completed":
            row.update(ended_at=event.get("at"), status=event.get("status"), next_checkpoint_at=event.get("next_review_at"))
    active = _read(root / "control" / "active-review.json", {})
    sanitizer = Sanitizer(root)
    count = 0
    review_root = root / "control" / "reviews"
    if not review_root.exists():
        return 0
    for work in sorted(review_root.iterdir()):
        if work.is_symlink() or not work.is_dir() or not ID.fullmatch(work.name):
            continue
        if (work / "events.full.jsonl").exists():
            continue
        previous = _read(public / (work.name + ".json"), {})
        metadata = {k: previous.get(k) for k in META_FIELDS}
        metadata.update(defaults or {})
        metadata.update(review_id=work.name, status="unknown")
        metadata.update(stamps.get(work.name, {}))
        if active.get("review_id") == work.name:
            metadata.update({k: active[k] for k in META_FIELDS if k in active})
            metadata["next_checkpoint_at"] = active.get("next_checkpoint_at", active.get("next_review_at"))
        metadata = {k: sanitizer.text(v)[:240] if isinstance(v, str) else None for k, v in metadata.items() if k in META_FIELDS}
        metadata.update(schema_version=1, usage=_usage(previous.get("usage")) or None, transcript_available=False, messages=[], limitations=[
            "Legacy review retained only compact item metadata: session ID and actual message/command transcript were not captured.",
            "Historical dialogue cannot be reconstructed from metadata; no history was invented.",
        ])
        try:
            for line in (work / "events.jsonl").read_text().splitlines():
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if event.get("type") == "turn.completed":
                    metadata["usage"] = _usage(event.get("usage")) or metadata["usage"]
        except FileNotFoundError:
            pass
        if active.get("review_id") == work.name:
            metadata["usage"] = _usage(active.get("usage")) or metadata["usage"]
        _publish(public, work.name, metadata)
        count += 1
    return count
