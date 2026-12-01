"""Bounded provider concurrency example; live mode sends billed API requests.

CPU-only configuration/payload check (no credentials read, network or GPU):
  python3 tools/rsi_infra/examples/provider_probe.py \
    --routes tools/rsi_infra/examples/provider_routes.example.json --dry-run

Live bursts, with credentials supplied through referenced environment variables:
  python3 tools/rsi_infra/examples/provider_probe.py \
    --routes /path/to/routes.json --out /path/to/new-result-dir \
    --mode burst --fixture both --levels 1 4 8

Live continuous replenishment for a 60-second admission window:
  python3 tools/rsi_infra/examples/provider_probe.py \
    --routes /path/to/routes.json --out /path/to/another-new-dir \
    --mode sustained --fixture short --concurrency 4 --duration 60

Optional dependency: httpx, required only for live calls. The route JSON contains
an array named "routes"; each item has id/model/base_url/credential_env, optional
credential_file (relative to that JSON file), and optional request_options for
the provider's thinking configuration. Copy the example and set the correct
account/workspace endpoint. Credential values never belong in route JSON or CLI.

This parameterized successor was CPU-checked, not remeasured against providers.
The external 2026-09-29 frozen probe and its result hashes remain unchanged.
Compared with that source, this file combines burst/sustained entry points,
supports explicit routes and dry-run, records source hashes before execution,
uses a stdlib PNG fixture, and stops all new admissions on a failed fixture.
Idle keepalive defaults to 32, separately configurable from the active connection
limit, following the isolated client keepalive experiment.
It retains the observed request-ledger schema and does not claim its own new
cloud measurements. Approximate 50k context is synthetic history, not navigation
quality evidence or real multi-image benchmark traffic.
"""
from __future__ import annotations

import argparse
import asyncio
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import statistics
import sys
import time
from uuid import uuid4

if __package__:
    from .provider_transport import AsyncProvider, credential, fixture_image, history, load_routes, make_payload
else:
    from provider_transport import AsyncProvider, credential, fixture_image, history, load_routes, make_payload


def positive_int(value: str) -> int:
    result = int(value)
    if result <= 0:
        raise argparse.ArgumentTypeError("must be a positive integer")
    return result


def nonnegative_int(value: str) -> int:
    result = int(value)
    if result < 0:
        raise argparse.ArgumentTypeError("must be a nonnegative integer")
    return result


def positive_float(value: str) -> float:
    result = float(value)
    if not (0 < result < float("inf")):
        raise argparse.ArgumentTypeError("must be a finite positive number")
    return result


def nonnegative_float(value: str) -> float:
    result = float(value)
    if not (0 <= result < float("inf")):
        raise argparse.ArgumentTypeError("must be a finite nonnegative number")
    return result


def quantile(values, probability):
    if not values:
        return None
    ordered = sorted(values)
    point = (len(ordered) - 1) * probability
    first = int(point)
    last = min(first + 1, len(ordered) - 1)
    return ordered[first] + (ordered[last] - ordered[first]) * (point - first)


def succeeded(row):
    return row["status"] == 200 and row["tool_arguments_valid"] and row["marker_correct"]


def summarize(rows, route, fixture, level, mode, wall, peak, stopped):
    count = len(rows)
    prompt = sum(row.get("usage", {}).get("prompt_tokens", 0) for row in rows)
    completion = sum(row.get("usage", {}).get("completion_tokens", 0) for row in rows)
    correct = sum(succeeded(row) for row in rows)
    return {
        "route": route, "mode": fixture, "load_mode": mode, "level": level,
        "requests": count, "http200": sum(row["status"] == 200 for row in rows),
        "valid_tools": sum(row["tool_arguments_valid"] for row in rows),
        "marker_correct": sum(row["marker_correct"] for row in rows),
        "429": sum(row["status"] == 429 for row in rows), "wall_s": wall,
        "submit_window_s": max((row["started_at_unix"] for row in rows), default=0) - min((row["started_at_unix"] for row in rows), default=0),
        "actual_peak_inflight": peak,
        "request_latency_p50_s": quantile([row["latency_s"] for row in rows], 0.5),
        "request_latency_p95_s": quantile([row["latency_s"] for row in rows], 0.95),
        "ttft_p50_s": quantile([row["first_content_s"] for row in rows if row["first_content_s"] is not None], 0.5),
        "completed_rps": correct / wall if wall else 0,
        "prompt_tokens": prompt, "completion_tokens": completion,
        "prompt_cache_hit_tokens": sum(row.get("usage", {}).get("prompt_cache_hit_tokens", row.get("usage", {}).get("prompt_tokens_details", {}).get("cached_tokens", 0)) for row in rows),
        "measured_total_tpm": (prompt + completion) / wall * 60 if wall else 0,
        "mean_payload_bytes": statistics.mean(row["payload_bytes"] for row in rows) if rows else 0,
        "stopped_admission_on_failure": stopped,
        "tpm_interpretation": "wall-time conversion; only this sampled load and duration, not a provider quota",
    }


async def run_group(provider, route, image, context, fixture, level, args, ledger, nonce):
    """Keep at most level live calls; never create one asyncio task per request."""
    rows = []
    next_index = 0
    active = 0
    peak = 0
    stopped = False
    start = time.perf_counter()
    total = level * args.repeat if args.mode == "burst" else args.max_requests

    async def lane():
        nonlocal next_index, active, peak, stopped
        while not stopped and next_index < total:
            if args.mode == "sustained" and time.perf_counter() - start >= args.duration:
                break
            index = next_index
            next_index += 1
            payload = make_payload(route, image, context, f"{nonce}-{route['id']}-{fixture}-{level}-{index}", args.max_output_tokens)
            active += 1
            peak = max(peak, active)
            try:
                row = await provider.call(payload)
            finally:
                active -= 1
            row.update({"mode": fixture, "load_mode": args.mode, "level": level, "index": index, "repeat": args.repeat})
            rows.append(row)
            ledger.write(json.dumps(row) + "\n")
            ledger.flush()
            if not succeeded(row):
                stopped = True

    await asyncio.gather(*(lane() for _ in range(min(level, total))))
    return summarize(rows, route["id"], fixture, level, args.mode, time.perf_counter() - start, peak, stopped)


async def execute(args):
    routes = load_routes(args.routes)
    if args.route_id:
        unknown = set(args.route_id) - set(routes)
        if unknown:
            raise ValueError("unknown route IDs: " + ", ".join(sorted(unknown)))
        routes = {name: routes[name] for name in dict.fromkeys(args.route_id)}
    fixtures = ["short", "long"] if args.fixture == "both" else [args.fixture]
    levels = args.levels if args.mode == "burst" else [args.concurrency]
    if args.mode == "burst" and sum(level * args.repeat for level in levels) * len(fixtures) > args.max_requests:
        raise ValueError("burst request count per route exceeds --max-requests; choose the desired explicit request count")
    image = fixture_image()
    contexts = {name: history(args.history_lines) if name == "long" else "" for name in fixtures}
    if args.dry_run:
        checks = []
        for route in routes.values():
            for fixture in fixtures:
                payload = make_payload(route, image, contexts[fixture], "cpu-dry-run", args.max_output_tokens)
                wire = json.dumps(payload, separators=(",", ":")).encode()
                checks.append({"route": route["id"], "model": route["model"], "fixture": fixture, "payload_bytes": len(wire), "payload_sha256": hashlib.sha256(wire).hexdigest(), "tool": payload["tools"][0]["function"]["name"]})
        print(json.dumps({"dry_run": True, "network_calls": 0, "credentials_read": False, "image_size": [224, 224], "max_connections": max(levels) + 4, "max_keepalive_connections": min(max(levels) + 4, args.max_keepalive_connections), "checks": checks}, indent=2))
        return
    if not args.out:
        raise ValueError("live probing requires --out pointing to a new directory")
    # Validate every credential source before launching any route. Values stay in memory.
    for route in routes.values():
        credential(route)
    output = Path(args.out)
    output.mkdir(parents=True, exist_ok=False)
    nonce = uuid4().hex
    here = Path(__file__).resolve().parent
    manifest = {
        "created_at_utc": datetime.now(timezone.utc).isoformat(),
        "routes": routes, "load_mode": args.mode, "fixtures": fixtures, "levels": levels,
        "history_lines": args.history_lines, "repeat": args.repeat,
        "duration_s": args.duration if args.mode == "sustained" else None,
        "max_requests_per_route": args.max_requests * len(fixtures) if args.mode == "sustained" else args.max_requests,
        "max_requests_per_fixture": args.max_requests if args.mode == "sustained" else None,
        "max_output_tokens": args.max_output_tokens, "burst_cooldown_s": args.cooldown,
        "max_connections": max(levels) + 4,
        "requested_max_keepalive_connections": args.max_keepalive_connections,
        "max_keepalive_connections": min(max(levels) + 4, args.max_keepalive_connections),
        "timeout_s": args.timeout, "nonce": nonce, "retry_count": 0,
        "input_image_sha256": hashlib.sha256(image).hexdigest(), "input_image_size": [224, 224],
        "source_sha256": {name: hashlib.sha256((here / name).read_bytes()).hexdigest() for name in ("provider_transport.py", "provider_probe.py")},
        "routes_sha256": hashlib.sha256(Path(args.routes).read_bytes()).hexdigest(),
        "provenance": "parameterized successor example; distinct from the external frozen 2026-09-29 measured script",
        "notes": [
            "Public synthetic marker and optional history; no private benchmark goals.",
            "Observed time to first content counts the first tool delta; request latency excludes JSON encoding.",
            "Peak inflight counts client calls, not verified parallel server execution.",
            "Routes run sequentially; other account consumers can still share quota.",
            "Burst TPM is a wall-time conversion, not sustained capacity or a discovered quota.",
        ],
    }
    (output / "manifest.json").write_text(json.dumps(manifest, indent=2))
    (output / "public-fixture.png").write_bytes(image)
    summaries = []
    with (output / "requests.jsonl").open("w") as ledger:
        for route in routes.values():
            async with AsyncProvider(route, timeout=args.timeout, connections=max(levels) + 4, max_keepalive_connections=args.max_keepalive_connections) as provider:
                route_failed = False
                for fixture in fixtures:
                    for level in levels:
                        summary = await run_group(provider, route, image, contexts[fixture], fixture, level, args, ledger, nonce)
                        summaries.append(summary)
                        (output / "summary.json").write_text(json.dumps(summaries, indent=2))
                        print(json.dumps(summary), flush=True)
                        if summary["stopped_admission_on_failure"]:
                            route_failed = True
                            break
                        if args.mode == "burst" and args.cooldown:
                            await asyncio.sleep(args.cooldown)
                    if route_failed:
                        break
    (output / "completed.json").write_text(json.dumps({"completed_at_unix": time.time(), "requests": sum(row["requests"] for row in summaries)}, indent=2))


def parser():
    result = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    result.add_argument("--routes", required=True, help="JSON route configuration; never contains key values")
    result.add_argument("--route-id", nargs="+", help="optional subset of configured IDs")
    result.add_argument("--out", help="new output directory; existing evidence is never overwritten")
    result.add_argument("--dry-run", action="store_true", help="stdlib-only payload validation; no credentials, network or GPU")
    result.add_argument("--mode", choices=["burst", "sustained"], default="burst")
    result.add_argument("--fixture", choices=["short", "long", "both"], default="short")
    result.add_argument("--levels", nargs="+", type=positive_int, default=[1, 4, 8, 16, 32])
    result.add_argument("--repeat", type=positive_int, default=1, help="finite closed-loop waves per burst level")
    result.add_argument("--cooldown", type=nonnegative_float, default=2, help="seconds between successful burst groups")
    result.add_argument("--concurrency", type=positive_int, default=4, help="active lanes for sustained mode")
    result.add_argument("--duration", type=positive_float, default=60, help="sustained admission window seconds, followed by drain")
    result.add_argument("--max-requests", type=positive_int, default=400, help="maximum requests per route (per fixture in sustained mode)")
    result.add_argument("--history-lines", type=positive_int, default=1000)
    result.add_argument("--max-output-tokens", type=positive_int, default=128)
    result.add_argument("--timeout", type=positive_float, default=120)
    result.add_argument("--max-keepalive-connections", type=nonnegative_int, default=32, help="idle keepalive pool limit; independent of active connections (0 disables idle reuse)")
    return result


def main():
    args = parser().parse_args()
    try:
        asyncio.run(execute(args))
    except (ValueError, OSError, RuntimeError) as exc:
        print(f"provider probe: {exc}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
