"""Metric calculation utilities for ClawSpine benchmarks."""

from __future__ import annotations

import math
import time
from dataclasses import dataclass, field
from typing import Any


@dataclass
class MetricResult:
    name: str
    value: Any
    passed: bool
    expected: Any = None
    tolerance: Any = None
    unit: str = ""
    details: str = ""


def euclidean_distance(actual: dict, expected: dict) -> float:
    """Calculate 2D Euclidean distance between actual and expected positions."""
    dx = actual.get("x", 0) - expected.get("x", 0)
    dy = actual.get("y", 0) - expected.get("y", 0)
    return math.sqrt(dx * dx + dy * dy)


def evaluate_metric(metric_def: dict, actual_value: Any, duration_s: float = 0) -> MetricResult:
    """Evaluate a single metric against its definition."""
    metric_type = metric_def["type"]
    name = metric_def["name"]

    if metric_type == "euclidean_distance":
        expected = metric_def.get("expected", {})
        tolerance = metric_def.get("tolerance", 0.2)
        dist = euclidean_distance(actual_value, expected)
        return MetricResult(
            name=name, value=dist, passed=dist <= tolerance,
            expected=f"<= {tolerance}", tolerance=tolerance,
            unit=metric_def.get("unit", "meters"),
        )

    elif metric_type == "duration":
        max_s = metric_def.get("max_acceptable_s", float("inf"))
        return MetricResult(
            name=name, value=duration_s, passed=duration_s <= max_s,
            expected=f"<= {max_s}s", unit=metric_def.get("unit", "seconds"),
        )

    elif metric_type == "latency":
        max_s = metric_def.get("max_acceptable_s", float("inf"))
        return MetricResult(
            name=name, value=actual_value, passed=actual_value <= max_s,
            expected=f"<= {max_s}s", unit=metric_def.get("unit", "seconds"),
        )

    elif metric_type == "boolean":
        expected = metric_def.get("expected", True)
        return MetricResult(
            name=name, value=actual_value, passed=actual_value == expected,
            expected=expected,
        )

    elif metric_type == "value_match":
        expected = metric_def.get("expected")
        return MetricResult(
            name=name, value=actual_value, passed=actual_value == expected,
            expected=expected,
        )

    elif metric_type == "count":
        expected = metric_def.get("expected", 0)
        tolerance = metric_def.get("tolerance", 0)
        return MetricResult(
            name=name, value=actual_value,
            passed=abs(actual_value - expected) <= tolerance,
            expected=expected, tolerance=tolerance,
        )

    else:
        return MetricResult(
            name=name, value=actual_value, passed=False,
            details=f"Unknown metric type: {metric_type}",
        )


@dataclass
class BenchmarkResult:
    """Result of running a single benchmark test case."""
    name: str
    category: str
    passed: bool
    metrics: list[MetricResult] = field(default_factory=list)
    duration_s: float = 0
    error: str | None = None
    repeat_index: int = 0

    def summary(self) -> str:
        status = "PASS" if self.passed else "FAIL"
        lines = [f"[{status}] {self.name} (run #{self.repeat_index + 1}, {self.duration_s:.3f}s)"]
        for m in self.metrics:
            mstatus = "OK" if m.passed else "FAIL"
            lines.append(f"  {mstatus}: {m.name} = {m.value} (expected: {m.expected})")
        if self.error:
            lines.append(f"  ERROR: {self.error}")
        return "\n".join(lines)
