"""Deterministic, explicitly bound memory usage import and read-only status.

An accounting binding owns a closed byte range in a verified journal prefix.
It never means "import all past/future activity from this shared service".
No model calls, experiment dispatch, prices, or synthetic zero-cost records.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import time
from urllib.request import urlopen

from .memory import locked, write_json


def digest(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def make_binding(*, journal: Path, journal_id: str, owner_run_root: Path,
                 start_offset: int, end_offset: int, ownership: dict) -> dict:
    if not journal_id or not ownership.get("reason"):
        raise ValueError("journal identity and ownership reason are required")
    if ownership.get("kind") == "exclusive_service":
        if not ownership.get("service_id"):
            raise ValueError("exclusive service identity is required")
    elif ownership.get("kind") == "request_ids":
        if not ownership.get("request_ids"):
            raise ValueError("shared service requires an explicit request ID allowlist")
    else:
        raise ValueError("explicit exclusive-service or request-IDs ownership required")
    raw = journal.read_bytes()
    if not 0 <= start_offset <= end_offset <= len(raw):
        raise ValueError("invalid journal range")
    if (start_offset and raw[start_offset - 1:start_offset] != b"\n") or (end_offset and raw[end_offset - 1:end_offset] != b"\n"):
        raise ValueError("journal range must contain complete lines")
    return {"version": 1, "journal": str(journal.resolve()), "journal_id": journal_id,
            "owner_run_root": str(owner_run_root.resolve()), "start_offset": start_offset,
            "end_offset": end_offset, "prefix_sha256": digest(raw[:end_offset]), "ownership": ownership}


def bound_records(binding: dict) -> list[tuple[int, bytes, dict]]:
    checked = make_binding(journal=Path(binding["journal"]), journal_id=binding["journal_id"],
                           owner_run_root=Path(binding["owner_run_root"]), start_offset=binding["start_offset"],
                           end_offset=binding["end_offset"], ownership=binding["ownership"])
    if checked["prefix_sha256"] != binding.get("prefix_sha256"):
        raise ValueError("journal prefix changed: do not import shifted/truncated/replaced history")
    raw = Path(binding["journal"]).read_bytes()[binding["start_offset"]:binding["end_offset"]]
    offset = binding["start_offset"]
    result = []
    for line in raw.splitlines(keepends=True):
        row = json.loads(line)
        if row.get("component") != "long_term_memory":
            raise ValueError("bound journal contains a non-memory record")
        if binding["ownership"]["kind"] == "exclusive_service" or row.get("request_id") in binding["ownership"]["request_ids"]:
            result.append((offset, line, row))
        offset += len(line)
    return result


def token(value):
    return value if type(value) is int and value >= 0 else None


def normalize(row: dict) -> dict:
    raw = row.get("usage") if isinstance(row.get("usage"), dict) else {}
    inputs = token(raw.get("prompt_tokens", raw.get("input_tokens")))
    outputs = token(raw.get("completion_tokens", raw.get("output_tokens")))
    detail = raw.get("prompt_tokens_details", raw.get("input_tokens_details")) or {}
    cached = token(detail.get("cached_tokens")) if isinstance(detail, dict) else None
    if cached is not None and (inputs is None or cached > inputs):
        cached = None
    started = row.get("timestamp")
    ended = started + row.get("elapsed_seconds", 0) if isinstance(started, (int, float)) else None
    iso = lambda value: datetime.fromtimestamp(value, timezone.utc).isoformat() if isinstance(value, (int, float)) else None
    return {"provider": row.get("provider", "unknown"),
            "model": row.get("response_model") or row.get("requested_model") or "unknown",
            "input_tokens": inputs, "output_tokens": outputs, "cached_input_tokens": cached,
            "cost_cny": None, "request_id": row.get("request_id"),
            "started_at": iso(started), "ended_at": iso(ended),
            "purpose": "long_term_memory:" + row.get("operation", "unspecified"),
            "http_status": row.get("http_status"), "usage_known": inputs is not None and outputs is not None}


def identity(binding, offset, line, row):
    # A provider request is one billable fact, independent of imported ranges,
    # task attempts, or duplicated journal lines.
    key = [row.get("provider", "unknown"), row["request_id"]] if row.get("request_id") else [binding["journal_id"], offset, digest(line)]
    return "memory:" + digest(json.dumps(key, separators=(",", ":")).encode())


def ingest(store, binding: dict, *, task_id: str, attempt_id: str) -> dict:
    if Path(binding["owner_run_root"]).resolve() != store.root:
        raise ValueError("memory accounting binding belongs to a different run")
    records = bound_records(binding)
    added = skipped = 0
    with store.transaction():
        attempt = store.db.execute("SELECT task_id FROM attempts WHERE id=?", (attempt_id,)).fetchone()
        if not attempt or attempt["task_id"] != task_id:
            raise ValueError("usage must reference an existing task attempt")
        for offset, line, row in records:
            usage = normalize(row)
            uid = identity(binding, offset, line, row)
            values = [usage[k] for k in ("provider", "model", "input_tokens", "output_tokens", "cached_input_tokens", "cost_cny")]
            existing = store.db.execute("SELECT provider,model,input_tokens,output_tokens,cached_input_tokens,cost_cny FROM usage WHERE id=?", (uid,)).fetchone()
            if existing:
                if list(existing) != values:
                    raise ValueError("same provider request has conflicting metering; append an explicit correction instead")
                skipped += 1
                continue
            store.db.execute("INSERT INTO usage VALUES(?,?,?,?,?,?,?,?)", (uid, attempt_id, *values))
            metadata = {key: usage[key] for key in ("request_id", "started_at", "ended_at", "purpose", "http_status", "usage_known")}
            metadata["source"] = {"kind": "hindsight_provider_journal", "journal_id": binding["journal_id"],
                "journal": binding["journal"], "offset": offset, "line_sha256": digest(line),
                "requested_model": row.get("requested_model"), "response_model": row.get("response_model"),
                "raw_usage": row.get("usage"), "ownership": binding["ownership"],
                "binding_prefix_sha256": binding["prefix_sha256"]}
            store.db.execute("INSERT INTO usage_metadata VALUES(?,?)", (uid, json.dumps(metadata, ensure_ascii=False)))
            added += 1
        receipt = {"imported_requests": added, "deduplicated_requests": skipped, "bound_requests": len(records),
                   "task_id": task_id, "attempt_id": attempt_id, "journal_id": binding["journal_id"],
                   "range": [binding["start_offset"], binding["end_offset"]], "prefix_sha256": binding["prefix_sha256"]}
        if added:
            store.event("memory_usage_imported", task_id, **{k: v for k, v in receipt.items() if k != "task_id"})
    return receipt


def sync_current(root: Path, config: dict) -> dict:
    """Import only newly completed lines for one explicitly exclusive owner.

    The controller creates the CPU accounting attempt and an ownership receipt.
    A changed receipt revokes an old watch process immediately; this helper never
    acquires ownership, creates tasks, or silently follows the new owner.
    """
    root = root.resolve()
    if Path(config["owner_run_root"]).resolve() != root:
        raise ValueError("accounting config belongs to a different run")
    if not (root / "state.sqlite").exists():
        raise ValueError("accounting requires an existing run database")
    expected = {"mode": "exclusive_service", "owner_run_root": str(root),
                "journal_id": config["journal_id"], "generation": config["ownership_generation"],
                "service_id": config["service_id"]}
    if not expected["generation"] or not config.get("reason"):
        raise ValueError("ownership generation and reason required")
    owner_path = Path(config["active_ownership_file"])
    # Serialize the ownership check with other sync processes. The owner must
    # quiesce old callers/async operations before atomically switching this file.
    with locked(owner_path.with_suffix(owner_path.suffix + ".lock")):
        owner = json.loads(owner_path.read_text())
        if any(owner.get(key) != value for key, value in expected.items()):
            raise ValueError("memory service is no longer exclusively bound to this run/generation")
        journal = Path(config["journal"]).resolve()
        key = digest((config["journal_id"] + ":" + config["ownership_generation"]).encode())
        state_path = root / "memory-accounting" / (key + ".json")
        identity_fields = {**expected, "journal": str(journal), "start_offset": config["start_offset"],
                           "start_prefix_sha256": config["start_prefix_sha256"],
                           "accounting_task": config["accounting_task"], "accounting_attempt": config["accounting_attempt"]}
        checkpoint = json.loads(state_path.read_text()) if state_path.exists() else None
        if checkpoint and checkpoint.get("identity") != identity_fields:
            raise ValueError("accounting checkpoint/config mismatch; do not reset attribution history")
        stat = journal.stat()
        if checkpoint and checkpoint["file_identity"] != [stat.st_dev, stat.st_ino]:
            raise ValueError("memory journal rotated/replaced; close old binding and create a new explicit journal identity")
        raw = journal.read_bytes()
        start = config["start_offset"]
        offset = checkpoint["offset"] if checkpoint else start
        expected_prefix = checkpoint["prefix_sha256"] if checkpoint else config["start_prefix_sha256"]
        if not isinstance(start, int) or start < 0 or offset > len(raw) or digest(raw[:offset]) != expected_prefix:
            raise ValueError("journal prefix/highwater no longer matches; history cannot be silently replayed")
        if offset and raw[offset - 1:offset] != b"\n":
            raise ValueError("accounting highwater must be a complete-line boundary")
        end = raw.rfind(b"\n") + 1
        if end < offset:
            raise ValueError("journal lost previously completed lines")
        current_binding_path = root / "memory-accounting" / "current-binding.json"
        ownership = {"kind": "exclusive_service", "service_id": config["service_id"],
                     "generation": config["ownership_generation"], "reason": config["reason"]}

        def publish_current_binding():
            cumulative = make_binding(journal=journal, journal_id=config["journal_id"], owner_run_root=root,
                                      start_offset=start, end_offset=end, ownership=ownership)
            if not current_binding_path.exists() or json.loads(current_binding_path.read_text()) != cumulative:
                write_json(current_binding_path, cumulative)

        from .store import Store
        store = Store(root)
        try:
            task = store.task(config["accounting_task"])
            attempt = store.db.execute("SELECT task_id FROM attempts WHERE id=?", (config["accounting_attempt"],)).fetchone()
            if (not task or task["spec"].get("kind") != "command" or task["spec"].get("gpus", 0) != 0
                    or not attempt or attempt["task_id"] != task["id"]):
                raise ValueError("accounting binding requires an existing ordinary CPU command task/attempt")
            if end == offset:
                # A new run with no memory calls still has an explicit, empty
                # attributed range. Repair a missing projection after a crash.
                publish_current_binding()
                return {"status": "unchanged", "imported_requests": 0, "offset": offset,
                        "incomplete_tail_bytes": len(raw) - end, "current_binding": str(current_binding_path)}
            binding = make_binding(journal=journal, journal_id=config["journal_id"], owner_run_root=root,
                start_offset=offset, end_offset=end, ownership=ownership)
            receipt = ingest(store, binding, task_id=task["id"], attempt_id=config["accounting_attempt"])
        finally:
            store.close()
        # If interrupted after ingest, replay is request-id/offset idempotent.
        write_json(state_path, {"identity": identity_fields, "offset": end,
            "prefix_sha256": binding["prefix_sha256"], "file_identity": [stat.st_dev, stat.st_ino],
            "updated_at": datetime.now(timezone.utc).isoformat(), "last_receipt": receipt})
        publish_current_binding()
        return {"status": "updated", **receipt, "offset": end, "incomplete_tail_bytes": len(raw) - end,
                "checkpoint": str(state_path), "current_binding": str(current_binding_path)}


def aggregate(rows):
    groups = {}
    for raw in rows:
        row = normalize(raw)
        key = (row["provider"], row["model"], row["purpose"])
        group = groups.setdefault(key, {"provider": key[0], "model": key[1], "purpose": key[2],
            "requests": 0, "unknown_requests": 0, "unpriced_requests": 0,
            "known_input_tokens": 0, "known_output_tokens": 0, "known_cached_input_tokens": 0,
            "missing_input": 0, "missing_output": 0, "missing_cached_input": 0})
        group["requests"] += 1
        group["unpriced_requests"] += 1
        group["unknown_requests"] += int(not row["usage_known"])
        for stem in ("input", "output", "cached_input"):
            value = row[stem + "_tokens"]
            if value is None:
                group["missing_" + stem] += 1
            else:
                group["known_" + stem + "_tokens"] += value
    for group in groups.values():
        for stem in ("input", "output", "cached_input"):
            group[stem + "_tokens"] = None if group["missing_" + stem] else group["known_" + stem + "_tokens"]
        group["cost_cny"] = None
    return list(groups.values())


def status_snapshot(config: dict, *, binding: dict | None = None, opener=urlopen) -> dict:
    """Read files + free /health only; never writes, starts work, or calls models."""
    state = Path(config["state_dir"])
    result = {"backend": "hindsight", "base_url": config.get("base_url", "http://127.0.0.1:8888"),
              "banks": [], "generated_at": datetime.now(timezone.utc).isoformat(),
              "limitations": ["Operation counts are local cached receipts, not a live upstream queue inventory.",
                              "Semantic extraction/reflect quality is unverified; use original source evidence."]}
    try:
        with opener(result["base_url"].rstrip("/") + "/health", timeout=2) as response:
            result["service"] = {"available": response.status == 200, "data": json.load(response)}
    except Exception as exc:
        result["service"] = {"available": False, "error_type": type(exc).__name__}
    def read(path, default):
        try:
            return json.loads(path.read_text())
        except (OSError, ValueError):
            return default
    operations = {}
    newest = None
    operation_statuses = {}
    for path in (state / "operations").glob("*.json"):
        row = read(path, {})
        status = row.get("status", "unknown")
        operations[status] = operations.get(status, 0) + 1
        operation_statuses[path.stem] = status
        updated = row.get("updated_at")
        if updated and (not newest or updated > newest):
            newest = updated
    no_receipt = 0
    for scope, bank in config.get("banks", {}).items():
        events = [read(p, {}) for p in (state / "documents" / bank).glob("*.json")]
        corrections = read(state / "corrections" / (bank + ".json"), [])
        no_receipt += sum(e.get("operation_id") not in operation_statuses for e in events)
        result["banks"].append({"scope": scope, "bank_id": bank, "selected_events": len(events),
            "submitted_events": sum(bool(e.get("receipt")) for e in events), "correction_count": len(corrections),
            "last_recorded_at": max((e.get("recorded_at", "") for e in events), default=None),
            "derived_knowledge": "excluded_after_correction" if corrections else "unverified_synthesis"})
    result["operations"] = {"cached_status_counts": operations, "last_updated": newest, "unqueried_operations": no_receipt}
    calls = []
    try:
        for line in (state / "calls.jsonl").read_text().splitlines():
            try:
                calls.append(json.loads(line))
            except ValueError:
                pass
    except OSError:
        pass
    last = calls[-1] if calls else {}
    result["calls"] = {"count": len(calls), "last_at": last.get("at"), "last_action": last.get("action"),
                       "last_available": last.get("available"), "errors": sum(bool(c.get("error")) for c in calls)}
    result["usage"] = {"source_journal": config.get("provider_usage_journal"), "scope": "unbound_not_attributed", "groups": [], "requests": None}
    if binding:
        try:
            seen, rows = set(), []
            for offset, line, row in bound_records(binding):
                uid = identity(binding, offset, line, row)
                if uid not in seen:
                    rows.append(row)
                    seen.add(uid)
            result["usage"].update(scope="explicit_bound_range", requests=len(rows), groups=aggregate(rows),
                                   range=[binding["start_offset"], binding["end_offset"]])
        except (OSError, ValueError, KeyError) as exc:
            result["usage"].update(scope="binding_invalid", error_type=type(exc).__name__)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="action", required=True)
    sub = subs.add_parser("ingest")
    sub.add_argument("--root", type=Path, required=True)
    sub.add_argument("--binding", type=Path, required=True)
    sub.add_argument("--task", required=True)
    sub.add_argument("--attempt", required=True)
    status = subs.add_parser("status")
    status.add_argument("--config", type=Path, required=True)
    status.add_argument("--binding", type=Path)
    sync = subs.add_parser("sync-current", help="deterministic ongoing usage collection, no model calls or new tasks")
    sync.add_argument("--root", type=Path, required=True)
    sync.add_argument("--config", type=Path, required=True)
    sync.add_argument("--watch", action="store_true")
    sync.add_argument("--interval", type=float, default=60)
    args = parser.parse_args()
    if args.action == "sync-current":
        if args.interval < 1:
            parser.error("interval must be at least one second")
        previous_error = None
        while True:
            try:
                result = sync_current(args.root, json.loads(args.config.read_text()))
                previous_error = None
                if not args.watch or result["status"] != "unchanged":
                    print(json.dumps(result, ensure_ascii=False), flush=True)
            except (OSError, ValueError, KeyError) as exc:
                error = {"status": "accounting_unavailable", "error_type": type(exc).__name__, "detail": str(exc)}
                if error != previous_error:
                    print(json.dumps(error, ensure_ascii=False), flush=True)
                    previous_error = error
                if not args.watch:
                    raise SystemExit(1)
            if not args.watch:
                return
            time.sleep(args.interval)
    if args.action == "ingest":
        from .store import Store
        store = Store(args.root)
        try:
            result = ingest(store, json.loads(args.binding.read_text()), task_id=args.task, attempt_id=args.attempt)
        finally:
            store.close()
    else:
        result = status_snapshot(json.loads(args.config.read_text()), binding=json.loads(args.binding.read_text()) if args.binding else None)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
