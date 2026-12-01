"""Idempotently publish provider-ledger usage into the dashboard event contract."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path

from providers import EMBED_MODEL, MODELS


def usage_payload(row):
    usage = row.get("usage") or {}
    inputs = usage.get("input_tokens", usage.get("prompt_tokens"))
    outputs = usage.get("output_tokens", usage.get("completion_tokens"))
    total = usage.get("total_tokens")
    if total is None and isinstance(inputs, int) and isinstance(outputs, int):
        total = inputs + outputs
    input_details = usage.get("input_tokens_details", usage.get("prompt_tokens_details", {})) or {}
    output_details = usage.get("output_tokens_details", usage.get("completion_tokens_details", {})) or {}
    embedding = row.get("configured_model", row.get("model")) == EMBED_MODEL
    return {"role": "embedding" if embedding else row.get("role", "memory"),
            "input_tokens": inputs, "output_tokens": outputs, "total_tokens": total,
            "cached_tokens": input_details.get("cached_tokens"),
            "reasoning_tokens": output_details.get("reasoning_tokens"),
            "billing_account": "bailian_embedding_workspace" if embedding else "bailian_token_plan",
            "provider_model": row.get("configured_model", row.get("model")),
            "cost_cny": None}


def publish(root, ledgers, phase="capability_admission"):
    run = json.loads((root / "run.json").read_text())
    output = root / "results/events/memory-provider.jsonl"
    output.parent.mkdir(parents=True, exist_ok=True)
    seen = {json.loads(line)["event_id"] for line in output.read_text().splitlines()} if output.exists() else set()
    emitted = []
    for ledger in sorted(ledgers):
        relative = str(ledger.resolve().relative_to(root.resolve()))
        source = "memory-provider-" + hashlib.sha256(relative.encode()).hexdigest()[:12]
        for sequence, line in enumerate(ledger.read_text().splitlines(), 1):
            row = json.loads(line)
            identity = f"{source}:{sequence}"
            if identity in seen:
                continue
            instance_model = row.get("instance_model") or (ledger.parent.name if ledger.parent.name in MODELS else row.get("configured_model", row.get("model")))
            at = datetime.fromtimestamp(row["started_at_unix"], timezone.utc).isoformat() if row.get("started_at_unix") else datetime.now(timezone.utc).isoformat()
            payload = {"request_id": identity, "phase": phase, **usage_payload(row),
                       "source_ledger": relative, "source_line": sequence,
                       "request_status": row.get("status", row.get("http_status")),
                       "timestamp_kind": "request_start" if row.get("started_at_unix") else "ingestion"}
            emitted.append({"event_id": identity, "source_id": source, "source_seq": sequence,
                            "run_id": run["run_id"], "type": "usage", "occurred_at": at,
                            "model": instance_model, "payload": payload})
    with output.open("a") as stream:
        for event in emitted:
            stream.write(json.dumps(event, separators=(",", ":")) + "\n")
    return {"emitted": len(emitted), "output": str(output),
            "known_total_tokens_emitted": sum(e["payload"]["total_tokens"] or 0 for e in emitted),
            "unknown_usage_requests_emitted": sum(e["payload"]["total_tokens"] is None for e in emitted)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--run-root", type=Path, required=True)
    parser.add_argument("--ledger", type=Path, action="append")
    parser.add_argument("--phase", default="capability_admission")
    args = parser.parse_args()
    ledgers = args.ledger or list((args.run_root / "reports/memory-provider-probe").glob("*/provider_usage.jsonl"))
    print(json.dumps(publish(args.run_root, ledgers, args.phase)))
