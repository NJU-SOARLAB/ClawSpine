"""Bounded developer capability checks; synthetic input, never navigation scores."""
import argparse
import json
import os
from pathlib import Path
import time

from PIL import Image
from providers import CloudBindings, MODELS, EMBED_MODEL, image_data, LANGUAGE_BASE


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    root = args.output_dir
    root.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("CLAWSPINE_EMBEDDING_API_KEY_FILE", "/home/user/develop/ClawSpineVLN72h/private/embedding-api-key")
    sample = root / "synthetic-red.png"
    Image.new("RGB", (224, 224), (255, 0, 0)).save(sample)
    results = {"purpose": "developer capability probe, not navigation evaluation", "started_at_unix": time.time(),
               "calls": [], "embedding": None}
    for model in MODELS:
        provider = CloudBindings(model, root / model, timeout_seconds=45)
        schema = {"type": "object", "properties": {"color": {"type": "string"}}, "required": ["color"], "additionalProperties": False}
        row = {"model": model, "probe": "vision_json", "status": "pending"}
        started = time.monotonic()
        try:
            value = provider.generate("What single color fills this synthetic image?", images=[sample], schema=schema, max_tokens=128, role="capability.vision_json")
            row.update(status="ok", actual_model=value.model, usage=value.usage, color=json.loads(value.text)["color"])
        except Exception as exc:
            row.update(status="failed", error=type(exc).__name__ + ":" + str(exc)[:200])
        row["elapsed_seconds"] = time.monotonic() - started
        results["calls"].append(row)
        payload = {"model": model, "messages": [{"role": "user", "content": "Call report with value=ready."}], "temperature": 0, "max_tokens": 96,
                   "tools": [{"type": "function", "function": {"name": "report", "description": "Report the readiness label.",
                   "parameters": {"type": "object", "properties": {"value": {"type": "string"}}, "required": ["value"], "additionalProperties": False}}}],
                   "tool_choice": {"type": "function", "function": {"name": "report"}}}
        row = {"model": model, "probe": "tool", "status": "pending"}
        try:
            response = provider.request(payload, role="capability.tool")
            calls = response["choices"][0]["message"].get("tool_calls", [])
            row.update(status="ok" if calls and calls[0]["function"]["name"] == "report" else "missing_tool_call",
                       actual_model=response.get("model"), usage=response.get("usage"))
        except Exception as exc:
            row.update(status="failed", error=type(exc).__name__ + ":" + str(exc)[:200])
        results["calls"].append(row)
        for cancel in (False, True):
            row = {"model": model, "probe": "stream_cancel" if cancel else "stream_usage", "status": "pending", "usage": None}
            payload = {"model": model, "messages": [{"role": "user", "content": "Count from one to ten." if cancel else "Reply with READY only."}],
                       "temperature": 0, "max_tokens": 64, "stream": True, "stream_options": {"include_usage": True}}
            started = time.monotonic()
            try:
                saw_delta = False
                with provider.client.stream("POST", LANGUAGE_BASE + "/chat/completions", json=payload,
                        headers={"Authorization": "Bearer " + provider._key(False)}, timeout=45) as stream:
                    row["http_status"] = stream.status_code
                    stream.raise_for_status()
                    for line in stream.iter_lines():
                        if not line.startswith("data: ") or line == "data: [DONE]":
                            continue
                        event = json.loads(line[6:])
                        if event.get("model"):
                            row["actual_model"] = event["model"]
                        if event.get("usage"):
                            row["usage"] = event["usage"]
                        if any(choice.get("delta", {}).get("content") for choice in event.get("choices", [])):
                            saw_delta = True
                            if cancel:
                                row["client_transport_closed_after_first_content"] = True
                                break
                row["status"] = "ok" if saw_delta and row.get("actual_model") == model else "no_content_or_model_mismatch"
                if cancel:
                    row["remote_compute_cancel_confirmed"] = False
                    row["usage_coverage"] = "unknown_after_client_close" if row["usage"] is None else "provider_reported"
            except Exception as exc:
                row.update(status="failed", error=type(exc).__name__)
            row["elapsed_seconds"] = time.monotonic() - started
            results["calls"].append(row)
            with provider.ledger.open("a") as stream:
                stream.write(json.dumps({"role": "capability." + row["probe"], "configured_model": model, **row}) + "\n")
        if results["embedding"] is None:
            row = {"model": EMBED_MODEL, "status": "pending"}
            started = time.monotonic()
            try:
                vectors = provider.encode(["a red square", {"image": sample}])
                row.update(status="ok", shape=list(vectors.shape), cosine=float(vectors[0] @ vectors[1]))
            except Exception as exc:
                row.update(status="failed", error=type(exc).__name__ + ":" + str(exc)[:200])
            row["elapsed_seconds"] = time.monotonic() - started
            results["embedding"] = row
        provider.close()
        (root / "results.json").write_text(json.dumps(results, indent=2) + "\n")
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()
