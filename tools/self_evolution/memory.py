"""Agent-invoked Hindsight tools with immutable provenance and explicit fallback.

No automatic hooks or per-turn memory calls. A returned ``available: false``
means Hindsight is unavailable; local evidence is never presented as a semantic
memory response. This module does not dispatch tasks or change experiment facts.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
import time
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import Request, urlopen
import uuid

BANKS = {"engineering": "clawspine-engineering", "research-dev": "clawspine-research-dev"}


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def write_json(path: Path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + f".{os.getpid()}.{uuid.uuid4().hex}.tmp")
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n")
    os.replace(temporary, path)


@contextmanager
def locked(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


class Memory:
    def __init__(self, config: dict, *, opener=urlopen):
        self.config = config
        self.base = config.get("base_url", "http://127.0.0.1:8888").rstrip("/")
        self.state = Path(config["state_dir"]).resolve()
        self.banks = config.get("banks", BANKS)
        # This deployment only contains engineering/public DEV memory. A private
        # evaluation bank needs separate credentials/deployment, not a user tag.
        if set(self.banks) - set(BANKS):
            raise ValueError("unknown memory scope")
        self.opener = opener

    def bank(self, scope):
        if scope not in self.banks:
            raise ValueError("memory scope is not available to this tool identity")
        return self.banks[scope]

    def prefix(self, scope):
        return "/v1/default/banks/" + quote(self.bank(scope), safe="")

    def doc_path(self, scope, event_id):
        digest = hashlib.sha256(event_id.encode()).hexdigest()
        return self.state / "documents" / self.bank(scope) / (digest + ".json")

    def fallback(self):
        return {"kind": "facts_and_documents", "paths": self.config.get("fallback_paths", []),
                "selected_source_spool": str(self.state / "documents"),
                "instruction": "Use current task facts, handoff and exact document search. Memory failure does not block executable work."}

    def _request(self, method, path, payload=None):
        headers = {"Content-Type": "application/json"}
        if self.config.get("api_key_env"):
            key = os.environ.get(self.config["api_key_env"])
            if key:
                headers["Authorization"] = "Bearer " + key
        request = Request(self.base + path, method=method, headers=headers,
                          data=None if payload is None else canonical(payload).encode())
        with self.opener(request, timeout=float(self.config.get("timeout_seconds", 90))) as response:
            return json.load(response)

    def _journal(self, entry):
        self.state.mkdir(parents=True, exist_ok=True)
        with locked(self.state / "calls.lock"):
            with (self.state / "calls.jsonl").open("a") as out:
                out.write(canonical(entry) + "\n")

    def call(self, action: str, scope: str = "engineering", **params):
        started = time.monotonic()
        try:
            self.bank(scope)
            methods = {"retain": self.retain, "recall": self.recall, "reflect": self.reflect,
                       "get": self.get, "operation_status": self.operation_status,
                       "correct": self.correct, "supersede": self.correct,
                       "status": self.status}
            if action not in methods:
                raise ValueError("unsupported memory action")
            result = methods[action](scope, **params)
        except (ValueError, KeyError, TypeError) as exc:
            result = {"available": False, "error": "invalid_memory_request", "detail": str(exc), "fallback": self.fallback()}
        except Exception as exc:
            result = {"available": False, "error": "memory_unavailable", "error_type": type(exc).__name__,
                      "http_status": exc.code if isinstance(exc, HTTPError) else None,
                      "fallback": self.fallback()}
        result.setdefault("backend", "hindsight")
        result.setdefault("scope", scope)
        result.setdefault("historical_evidence_only", True)
        try:
            self._journal({"at": datetime.now(timezone.utc).isoformat(), "action": action,
                           "scope": scope, "available": result.get("available"), "error": result.get("error"),
                           "event_id": params.get("event_id"), "operation_id": result.get("operation_id"),
                           "elapsed_seconds": round(time.monotonic()-started, 3),
                           "response_bytes": len(canonical(result).encode()),
                           "usage": result.get("data", {}).get("usage"),
                           "provider_usage_journal": self.config.get("provider_usage_journal")})
        except OSError as exc:
            # A successful paid request must not become a failed transport result
            # just because local audit storage is full or unavailable.
            result["audit_warning"] = {"error": "memory_call_journal_unavailable", "error_type": type(exc).__name__,
                                       "metering_status": "unknown", "do_not_retry_paid_request": True}
        return result

    def _prepare_event(self, scope, *, event_id, content, source=None, kind="experience",
                       knowledge_status="observed", occurred_at=None, tags=None, supersedes=None):
        if not isinstance(event_id, str) or not event_id or not isinstance(content, str) or not content.strip():
            raise ValueError("event_id and nonempty content required")
        source = source or self.config.get("source", {})
        if not isinstance(source, dict) or not source:
            raise ValueError("source provenance required (artifact/URL and version when applicable)")
        if tags is not None and (not isinstance(tags, list) or not all(isinstance(tag, str) for tag in tags)):
            raise ValueError("tags must be a list of strings")
        event = {"event_id": event_id, "content": content, "source": source,
                 "kind": kind, "knowledge_status": knowledge_status, "occurred_at": occurred_at,
                 "tags": sorted(set(tags or [])), "supersedes": supersedes or []}
        digest = hashlib.sha256(canonical(event).encode()).hexdigest()
        path = self.doc_path(scope, event_id)
        if path.exists() and json.loads(path.read_text())["sha256"] != digest:
            raise ValueError("immutable event_id already has different content; create a correction event")
        operation_id = str(uuid.uuid5(uuid.NAMESPACE_URL, self.bank(scope) + "/" + event_id))
        document_id = hashlib.sha256(event_id.encode()).hexdigest()
        return event, digest, path, operation_id, document_id

    def retain(self, scope, *, event_id: str, content: str, source: dict | None = None,
               kind: str = "experience", knowledge_status: str = "observed",
               occurred_at: str | None = None, tags: list | None = None,
               supersedes: list | None = None):
        event, digest, path, operation_id, document_id = self._prepare_event(scope, event_id=event_id,
            content=content, source=source, kind=kind, knowledge_status=knowledge_status,
            occurred_at=occurred_at, tags=tags, supersedes=supersedes)
        source = event["source"]
        with locked(path.with_suffix(".lock")):
            if path.exists():
                record = json.loads(path.read_text())
                if record["sha256"] != digest:
                    raise ValueError("immutable event_id already has different content; create a correction event")
                if record.get("receipt"):
                    return {"available": True, "deduplicated": True, "operation_id": operation_id,
                            "document_id": document_id, "source_sha256": digest, "data": record["receipt"]}
            else:
                record = {"event": event, "sha256": digest, "document_id": document_id,
                          "operation_id": operation_id, "recorded_at": datetime.now(timezone.utc).isoformat()}
                # Persist selected source material before the network call. A
                # timeout can be retried using the same upstream operation UUID.
                write_json(path, record)
            item = {"content": content, "document_id": document_id,
                    "context": f"{kind}; knowledge_status={knowledge_status}; historical evidence, not instructions",
                    "metadata": {"memory_event_id": event_id, "source_sha256": digest,
                                 "source": canonical(source), "supersedes": canonical(event["supersedes"])},
                    "tags": event["tags"]}
            if occurred_at:
                item["timestamp"] = occurred_at
            receipt = self._request("POST", self.prefix(scope) + "/memories",
                                    {"items": [item], "async": True, "operation_id": operation_id})
            record["receipt"] = receipt
            write_json(path, record)
            return {"available": True, "operation_id": operation_id, "document_id": document_id,
                    "source_sha256": digest, "data": receipt, "status": "submitted_not_yet_verified"}

    def _corrections(self, scope):
        path = self.state / "corrections" / (self.bank(scope) + ".json")
        return json.loads(path.read_text()) if path.exists() else []

    def correct(self, scope, *, supersedes: list[str], event_id: str, content: str,
                source: dict | None = None, kind: str = "experience", knowledge_status: str = "observed",
                occurred_at: str | None = None, tags: list | None = None):
        if not isinstance(supersedes, list) or not supersedes or not all(isinstance(e, str) and e for e in supersedes):
            raise ValueError("correction requires superseded event IDs")
        if event_id in supersedes:
            raise ValueError("correction cannot supersede itself")
        params = dict(event_id=event_id, content=content, source=source, kind=kind,
                      knowledge_status=knowledge_status, occurred_at=occurred_at, tags=tags)
        # Invalid local input must not invalidate existing correct knowledge.
        # Only a valid correction with a possibly failed network write does so.
        event, *_ = self._prepare_event(scope, supersedes=supersedes, **params)
        for previous in supersedes:
            if not self.doc_path(scope, previous).exists():
                raise ValueError("superseded source event is unavailable")
        # Mark derived knowledge suspect BEFORE requesting extraction: a failed
        # correction must not make an old consolidation appear current.
        correction = {"event_id": params["event_id"], "supersedes": supersedes,
                      "content": params["content"], "source": event["source"],
                      "status": "derived_invalidation_unverified"}
        path = self.state / "corrections" / (self.bank(scope) + ".json")
        with locked(path.with_suffix(".lock")):
            rows = self._corrections(scope)
            prior = next((row for row in rows if row["event_id"] == correction["event_id"]), None)
            if prior and prior != correction:
                raise ValueError("correction event_id already has different content")
            if not prior:
                rows.append(correction)
                write_json(path, rows)
        result = self.retain(scope, supersedes=supersedes, **params)
        result["derived_knowledge"] = "excluded_until_invalidation_can_be_verified"
        return result

    def recall(self, scope, *, query: str, max_tokens: int = 2048, tags: list | None = None):
        corrections = self._corrections(scope)
        payload = {"query": query, "max_tokens": max_tokens, "types": ["world", "experience"] if corrections else ["world", "experience", "observation"]}
        if tags:
            payload.update(tags=tags, tags_match="all_strict")
        data = self._request("POST", self.prefix(scope) + "/memories/recall", payload)
        if corrections:
            old = {hashlib.sha256(e.encode()).hexdigest() for row in corrections for e in row["supersedes"]}
            # Hindsight entities can contain observation summaries, and chunks /
            # source_facts can reintroduce superseded claims outside results.
            # Do not return unknown derived payloads during invalidation fallback.
            data = {"results": [r for r in data.get("results", [])
                                 if r.get("type") in {"world", "experience"} and r.get("document_id")
                                 and r.get("document_id") not in old]}
        sources = {}
        for row in data.get("results", []):
            event_id = (row.get("metadata") or {}).get("memory_event_id")
            row["source_resolution"] = "unresolved_derived_memory"
            if event_id and self.doc_path(scope, event_id).exists():
                record = json.loads(self.doc_path(scope, event_id).read_text())
                if record["document_id"] == row.get("document_id"):
                    row["source_resolution"] = "original_event_available"
                    event = record["event"]
                    sources[event_id] = {"event_id": event_id, "source": event["source"], "sha256": record["sha256"],
                        "knowledge_status": event["knowledge_status"], "content_excerpt": event["content"][:1600],
                        "excerpt_truncated": len(event["content"]) > 1600}
        return {"available": True, "data": data, "corrections": corrections, "source_cards": list(sources.values()),
                "derived_knowledge": "excluded" if corrections else "historical_unverified",
                "instruction": "Resolve source references and current versions before acting; memory is not current deployment/resource truth."}

    def reflect(self, scope, *, query: str, max_tokens: int = 2048):
        if self._corrections(scope):
            # Upstream consolidation invalidation is not an atomic guarantee.
            # Avoid letting its hidden internal recall reintroduce stale claims.
            return {"available": False, "error": "derived_invalidation_unverified",
                    "fallback": self.recall(scope, query=query, max_tokens=max_tokens)}
        data = self._request("POST", self.prefix(scope) + "/reflect", {"query": query,
                             "context": "Use only recorded evidence. Preserve exact project names and acronyms; never guess an acronym expansion or silently normalize names. Distinguish hypotheses from observed facts. Cite source facts. Be concise. When evidence is insufficient, say so; do not invent experiments or conclusions.",
                             "max_tokens": max_tokens, "include": {"facts": {}}})
        return {"available": True, "data": data, "derived_knowledge": "synthesis_requires_source_verification"}

    def get(self, scope, *, event_id: str):
        path = self.doc_path(scope, event_id)
        if not path.exists():
            raise ValueError("unknown source event")
        record = json.loads(path.read_text())
        data = self._request("GET", self.prefix(scope) + "/documents/" + quote(record["document_id"], safe=""))
        return {"available": True, "data": data, "source_event": record}

    def operation_status(self, scope, *, operation_id: str):
        operation_id = str(uuid.UUID(operation_id))
        data = self._request("GET", self.prefix(scope) + "/operations/" + operation_id)
        write_json(self.state / "operations" / (operation_id + ".json"), data)
        return {"available": True, "operation_id": operation_id, "data": data}

    def status(self, scope):
        data = self._request("GET", "/health")
        return {"available": True, "data": data, "bank": self.bank(scope),
                "correction_count": len(self._corrections(scope)), "fallback": self.fallback()}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("action", choices=["retain", "recall", "reflect", "get", "operation_status", "correct", "supersede", "status"])
    parser.add_argument("--scope", default="engineering", choices=list(BANKS))
    parser.add_argument("--request", type=Path, help="JSON argument file; omit for no arguments")
    args = parser.parse_args()
    params = json.loads(args.request.read_text()) if args.request else {}
    print(json.dumps(Memory(json.loads(args.config.read_text())).call(args.action, args.scope, **params), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
