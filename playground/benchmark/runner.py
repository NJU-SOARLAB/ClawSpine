"""Benchmark runner: connects to ClawSpine and executes benchmark test cases."""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
from pathlib import Path
from typing import Any

import yaml

try:
    import websockets
except ImportError:
    print("Error: websockets package required. Install with: pip install websockets")
    sys.exit(1)

from metrics import BenchmarkResult, MetricResult, evaluate_metric


class BenchmarkRunner:
    """Executes benchmark test cases against a running ClawSpine server."""

    def __init__(self, server_url: str = "ws://127.0.0.1:9090"):
        self.server_url = server_url
        self._ws = None
        self._warmup_payload: dict = {}
        self._results: list[BenchmarkResult] = []

    async def connect(self):
        """Connect to ClawSpine and complete warmup handshake."""
        self._ws = await websockets.connect(self.server_url)
        # Receive warmup
        raw = await self._ws.recv()
        msg = json.loads(raw)
        assert msg["type"] == "warmup", f"Expected warmup, got {msg['type']}"
        self._warmup_payload = msg.get("payload", {})

        # Send warmup_sync
        await self._ws.send(json.dumps({
            "type": "warmup_sync",
            "agent_id": "task",
            "timestamp_ms": int(time.time() * 1000),
            "payload": {"protocol_version": "1.0"},
        }))

        # Send warmup_ready
        await self._ws.send(json.dumps({
            "type": "warmup_ready",
            "agent_id": "task",
            "timestamp_ms": int(time.time() * 1000),
            "payload": {},
        }))
        print(f"Connected to {self.server_url}")

    async def disconnect(self):
        if self._ws:
            await self._ws.close()

    async def send_tool_call(self, tool: str, args: dict, agent_id: str = "task",
                              priority: int = 1, timeout_s: float = 30) -> dict:
        """Send a tool_call and wait for tool_result."""
        request_id = f"bench_{tool}_{int(time.time()*1000)}"
        await self._ws.send(json.dumps({
            "type": "tool_call",
            "agent_id": agent_id,
            "priority": priority,
            "request_id": request_id,
            "timestamp_ms": int(time.time() * 1000),
            "payload": {"tool_name": tool, "args": args},
        }))

        # Wait for matching tool_result
        deadline = time.time() + timeout_s
        while time.time() < deadline:
            try:
                raw = await asyncio.wait_for(self._ws.recv(), timeout=1.0)
                msg = json.loads(raw)
                if msg["type"] == "tool_result" and msg.get("request_id") == request_id:
                    return msg.get("payload", {})
            except asyncio.TimeoutError:
                continue
        return {"status": "timeout", "error": f"No response within {timeout_s}s"}

    async def run_case(self, case: dict) -> list[BenchmarkResult]:
        """Run a single benchmark case (with repeats)."""
        name = case["name"]
        category = case.get("category", "unknown")
        repeat = case.get("repeat", 1)
        results = []

        for i in range(repeat):
            start = time.time()
            try:
                collected = await self._execute_steps(case.get("steps", []))
                duration = time.time() - start

                metrics = []
                for mdef in case.get("metrics", []):
                    actual = collected.get(mdef["name"])
                    result = evaluate_metric(mdef, actual, duration)
                    metrics.append(result)

                all_passed = all(m.passed for m in metrics)
                br = BenchmarkResult(
                    name=name, category=category, passed=all_passed,
                    metrics=metrics, duration_s=duration, repeat_index=i,
                )
            except Exception as e:
                duration = time.time() - start
                br = BenchmarkResult(
                    name=name, category=category, passed=False,
                    duration_s=duration, error=str(e), repeat_index=i,
                )

            results.append(br)
            print(br.summary())

        return results

    async def _execute_steps(self, steps: list[dict]) -> dict:
        """Execute benchmark steps and collect data for metric evaluation."""
        collected: dict[str, Any] = {}

        for step in steps:
            action = step.get("action", "")

            if action == "tool_call":
                result = await self.send_tool_call(
                    tool=step["tool"],
                    args=step.get("args", {}),
                    agent_id=step.get("agent_id", "task"),
                    priority=step.get("priority", 1),
                    timeout_s=step.get("timeout_s", 30),
                )
                # Store result for metric evaluation
                collected[f"tool_result_{step['tool']}"] = result

            elif action == "wait":
                await asyncio.sleep(step.get("delay_s", 1.0))

            elif action == "assert_blackboard":
                # Query blackboard
                request_id = f"bench_bq_{int(time.time()*1000)}"
                field_path = step.get("field", "")
                await self._ws.send(json.dumps({
                    "type": "blackboard_query",
                    "agent_id": "task",
                    "request_id": request_id,
                    "timestamp_ms": int(time.time() * 1000),
                    "payload": {"fields": [field_path]},
                }))

                timeout = step.get("timeout_s", 5)
                deadline = time.time() + timeout
                while time.time() < deadline:
                    try:
                        raw = await asyncio.wait_for(self._ws.recv(), timeout=1.0)
                        msg = json.loads(raw)
                        if msg["type"] == "blackboard_query_result":
                            actual = msg.get("payload", {}).get("fields", {}).get(field_path)
                            collected[field_path] = actual
                            break
                    except asyncio.TimeoutError:
                        continue

        return collected

    async def run_suite(self, case_dir: Path, category: str | None = None) -> list[BenchmarkResult]:
        """Run all benchmark cases from a directory."""
        all_results = []
        for yaml_file in sorted(case_dir.glob("*.yaml")):
            with open(yaml_file) as f:
                case = yaml.safe_load(f)
            if category and case.get("category") != category:
                continue
            print(f"\n--- Running: {case['name']} ---")
            results = await self.run_case(case)
            all_results.extend(results)
        return all_results


def print_summary(results: list[BenchmarkResult]):
    """Print overall benchmark summary."""
    total = len(results)
    passed = sum(1 for r in results if r.passed)
    failed = total - passed
    print(f"\n{'='*60}")
    print(f"Benchmark Summary: {passed}/{total} passed, {failed} failed")
    print(f"{'='*60}")
    for r in results:
        status = "PASS" if r.passed else "FAIL"
        print(f"  [{status}] {r.name} (#{r.repeat_index + 1}) — {r.duration_s:.3f}s")


async def main():
    parser = argparse.ArgumentParser(description="ClawSpine Benchmark Runner")
    parser.add_argument("--url", default="ws://127.0.0.1:9090", help="ClawSpine WebSocket URL")
    parser.add_argument("--suite", default="all", help="Run all test cases")
    parser.add_argument("--category", default=None, help="Filter by category")
    parser.add_argument("--file", default=None, help="Run a specific YAML file")
    parser.add_argument("--output", default=None, help="Output results as JSON")
    args = parser.parse_args()

    runner = BenchmarkRunner(server_url=args.url)
    await runner.connect()

    try:
        case_dir = Path(__file__).parent / "test_cases"

        if args.file:
            with open(args.file) as f:
                case = yaml.safe_load(f)
            results = await runner.run_case(case)
        else:
            results = await runner.run_suite(case_dir, category=args.category)

        print_summary(results)

        if args.output:
            output = []
            for r in results:
                output.append({
                    "name": r.name, "category": r.category, "passed": r.passed,
                    "duration_s": r.duration_s, "repeat_index": r.repeat_index,
                    "error": r.error,
                    "metrics": [
                        {"name": m.name, "value": m.value, "passed": m.passed,
                         "expected": str(m.expected), "unit": m.unit}
                        for m in r.metrics
                    ],
                })
            with open(args.output, "w") as f:
                json.dump(output, f, indent=2)
            print(f"\nResults written to {args.output}")

    finally:
        await runner.disconnect()


if __name__ == "__main__":
    asyncio.run(main())
