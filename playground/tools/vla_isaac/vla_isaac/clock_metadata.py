"""State-lifetime monotonic capture clocks; UTC is display metadata only.

Clocks from different simulator lifetimes are incomparable even on the same
machine. Never substitute receipt time for capture time or infer freshness from
wall time, which may be corrected backwards by the host.
"""
from math import isfinite
from uuid import UUID


CLOCK_KIND = "linux-monotonic"
MAX_SAFE_INTEGER = (1 << 53) - 1


def _safe_integer(value, label):
    if (type(value) not in (int, float) or value < 0 or value > MAX_SAFE_INTEGER
            or not isfinite(value) or int(value) != value):
        raise ValueError(f"{label} must be a finite nonnegative safe integer")
    return int(value)


def _clock_id(value):
    if not isinstance(value, str):
        raise ValueError("clockId must be a canonical UUIDv4")
    try:
        parsed = UUID(value)
    except (ValueError, AttributeError) as error:
        raise ValueError("clockId must be a canonical UUIDv4") from error
    if str(parsed) != value or parsed.version != 4:
        raise ValueError("clockId must be a canonical UUIDv4")
    return value


def _validate_clock(clock, timestamp_key, expected_clock_id=None):
    if not isinstance(clock, dict) or set(clock) != {"kind", "clockId", timestamp_key}:
        raise ValueError("clock must contain exactly its kind, clockId, and monotonic timestamp")
    if clock["kind"] != CLOCK_KIND:
        raise ValueError("clock kind must be linux-monotonic")
    clock_id = _clock_id(clock["clockId"])
    if expected_clock_id is not None and clock_id != _clock_id(expected_clock_id):
        raise ValueError("foreign monotonic clock lifetime")
    return {"kind": CLOCK_KIND, "clockId": clock_id,
            timestamp_key: _safe_integer(clock[timestamp_key], timestamp_key)}


def validate_capture_clock(clock, expected_clock_id=None):
    """Return a fresh normalized capture dictionary or raise ``ValueError``.

    This validates provenance/shape, not age: comparing with a fresh same-clock
    observation is required to detect future or stale captures.
    """
    return _validate_clock(clock, "capturedMonotonicMs", expected_clock_id)


def stream_health(frame_metadata, now_clock, max_age_ms=2000):
    """Return finite display age and fail-closed freshness for one stored frame.

    ``frame_metadata.clock`` is a capture clock, while ``now_clock`` has the
    description form ``{kind, clockId, nowMonotonicMs}``. Invalid inputs never
    fall back to UTC. A valid old capture remains measurable but is unhealthy.
    Future capture timestamps report age zero *and* unhealthy, not freshness.
    """
    result = {"ageMs": 0, "maxAgeMs": 0, "healthy": False}
    try:
        max_age = _safe_integer(max_age_ms, "maxAgeMs")
        if max_age == 0:
            raise ValueError("maxAgeMs must be positive")
        result["maxAgeMs"] = max_age
        now = _validate_clock(now_clock, "nowMonotonicMs")
        if not isinstance(frame_metadata, dict):
            raise ValueError("frame metadata must be a dictionary")
        capture = validate_capture_clock(frame_metadata.get("clock"))
    except (ValueError, OverflowError):
        return {**result, "reason": "invalid-monotonic-clock"}
    if capture["clockId"] != now["clockId"]:
        return {**result, "reason": "foreign-monotonic-clock"}
    delta = now["nowMonotonicMs"] - capture["capturedMonotonicMs"]
    if delta < 0:
        return {**result, "reason": "future-monotonic-capture", "deltaMs": delta}
    return {**result, "ageMs": delta, "healthy": delta < max_age,
            **({"reason": "stale-monotonic-capture"} if delta >= max_age else {})}
