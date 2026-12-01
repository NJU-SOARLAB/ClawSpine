"""CPU-only clock provenance/transport tests; run in the pinned container."""
from copy import deepcopy
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener
from uuid import UUID

from vla_isaac.clock_metadata import MAX_SAFE_INTEGER, stream_health, validate_capture_clock
from vla_isaac.live_transport import LiveState, start_http


CLOCK_ID = "10000000-0000-4000-8000-000000000001"
OTHER_CLOCK_ID = "10000000-0000-4000-8000-000000000002"


def capture(value=1000, clock_id=CLOCK_ID):
    return {"kind": "linux-monotonic", "clockId": clock_id, "capturedMonotonicMs": value}


def current(value=1100, clock_id=CLOCK_ID):
    return {"kind": "linux-monotonic", "clockId": clock_id, "nowMonotonicMs": value}


class CaptureClockTests(unittest.TestCase):
    def test_valid_capture_is_normalized_copy(self):
        original = capture(1234.0)
        normalized = validate_capture_clock(original, CLOCK_ID)
        self.assertEqual(normalized, capture(1234))
        self.assertIs(type(normalized["capturedMonotonicMs"]), int)
        self.assertIsNot(normalized, original)
        self.assertEqual(validate_capture_clock(capture(0)), capture(0))
        self.assertEqual(validate_capture_clock(capture(MAX_SAFE_INTEGER)), capture(MAX_SAFE_INTEGER))

    def test_invalid_timestamp_values_fail_closed(self):
        for value in (None, True, False, "1000", -1, 0.1, float("nan"), float("inf"),
                      float("-inf"), MAX_SAFE_INTEGER + 1, 10 ** 1000, {}, []):
            with self.subTest(value=repr(value)[:50]):
                with self.assertRaises(ValueError):
                    validate_capture_clock(capture(value))
                health = stream_health({"clock": capture(value)}, current())
                self.assertFalse(health["healthy"])
                self.assertEqual(health["ageMs"], 0)

    def test_invalid_kind_identity_shape_and_foreign_expected_id(self):
        invalid = [None, [], {}, {**capture(), "kind": "wall-clock"},
            {**capture(), "clockId": "host-boot-id"}, {**capture(), "clockId": 1},
            {**capture(), "clockId": CLOCK_ID.replace("4000", "1000")},
            {**capture(), "clockId": CLOCK_ID.upper().replace("10000000", "ABCDEF00")},
            {**capture(), "nowMonotonicMs": 1000},
            {key: value for key, value in capture().items() if key != "clockId"}]
        for value in invalid:
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    validate_capture_clock(value)
                self.assertFalse(stream_health({"clock": value}, current())["healthy"])
        with self.assertRaises(ValueError):
            validate_capture_clock(capture(), OTHER_CLOCK_ID)

    def test_health_uses_actual_capture_not_utc_or_fetch_time(self):
        frame = {"clock": capture(), "capturedAtMs": 2000000}
        self.assertEqual(stream_health(frame, current()), {"ageMs": 100, "maxAgeMs": 2000, "healthy": True})
        # UTC may jump backward or forward; neither should alter frame age.
        with patch("time.time", return_value=-12345):
            self.assertTrue(stream_health(frame, current(2999))["healthy"])
        frame["capturedAtMs"] = -999999
        self.assertEqual(stream_health(frame, current(3000)),
            {"ageMs": 2000, "maxAgeMs": 2000, "healthy": False, "reason": "stale-monotonic-capture"})
        self.assertEqual(stream_health(frame, current(999999))["ageMs"], 998999)
        self.assertEqual(frame["clock"], capture())

    def test_future_foreign_or_missing_capture_is_not_fresh(self):
        future = stream_health({"clock": capture(1101)}, current())
        self.assertFalse(future["healthy"])
        self.assertEqual(future["reason"], "future-monotonic-capture")
        self.assertEqual(future["ageMs"], 0)
        self.assertEqual(future["deltaMs"], -1)
        self.assertEqual(stream_health({"clock": capture()}, current(clock_id=OTHER_CLOCK_ID))["reason"],
                         "foreign-monotonic-clock")
        for frame in (None, [], {}, {"capturedAtMs": 1100}):
            self.assertFalse(stream_health(frame, current())["healthy"])

    def test_invalid_now_and_threshold_cannot_be_healthy(self):
        for now in (None, {}, capture(), current(-1), current(float("nan")),
                    current(MAX_SAFE_INTEGER + 1), {**current(), "capturedMonotonicMs": 1000}):
            self.assertFalse(stream_health({"clock": capture()}, now)["healthy"])
        for limit in (0, -1, True, "2000", float("nan"), 1.5, 10 ** 1000):
            self.assertFalse(stream_health({"clock": capture()}, current(), limit)["healthy"])


class LiveClockTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.now = 100.1259
        self.policy = SimpleNamespace(embodiment="g1-test", to_wire=lambda: {"executionMode": "test"})
        self.state = LiveState("g1-arena", self.policy,
            [{"taskId": "arena-task-01"}, {"taskId": "arena-task-02"}],
            Path(self.directory.name) / "output", clock=lambda: self.now)
        self.state.joint_names = ["test-joint"]
        self.state.prepared_index = 0
        self.state.prepare_requested = False
        self.server = None

    def tearDown(self):
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
        self.state.close()
        self.directory.cleanup()

    def test_description_samples_current_clock_and_preserves_lifetime(self):
        clock_id = self.state.clock_id
        self.assertEqual(UUID(clock_id).version, 4)
        self.assertEqual(self.state.clock_metadata(), capture(100125, clock_id))
        self.assertEqual(self.state.capture_clock(), capture(100125, clock_id))
        first = self.state.describe()["clock"]
        self.now += 2
        with patch("time.time", return_value=-99999):
            second = self.state.describe()["clock"]
        self.assertEqual(first, current(100125, clock_id))
        self.assertEqual(second, current(102125, clock_id))
        self.state.skip_unadmitted({"taskId": "arena-task-01", "reason": "synthetic failure",
                                   "submissionRequestId": "synthetic-request"})
        self.state.prepare_next({"taskId": "arena-task-02"})
        self.state.prepared_index = 1
        self.assertEqual(self.state.describe()["clock"]["clockId"], clock_id)

    def test_restarted_state_has_distinct_clock_id_even_on_same_os(self):
        other = LiveState("g1-arena", self.policy, [{"taskId": "arena-task-01"}],
            Path(self.directory.name) / "other", clock=lambda: self.now)
        try:
            self.assertNotEqual(other.clock_id, self.state.clock_id)
            self.assertFalse(stream_health({"clock": self.state.capture_clock()}, other.current_clock())["healthy"])
        finally:
            other.close()

    def test_invalid_injected_clock_fails_closed(self):
        for value in (-1, True, None, "10", float("nan"), float("inf"), 10 ** 1000):
            self.now = value
            with self.subTest(value=repr(value)[:50]):
                with self.assertRaises(ValueError):
                    self.state.clock_metadata()
                with self.assertRaises(ValueError):
                    self.state.describe()

    def start_server(self):
        token_file = Path(self.directory.name) / "token"
        token_file.write_text("unit-test-token-" * 4)
        token_file.chmod(0o600)
        self.server = start_http(self.state, token_file, 0)
        self.url = f"http://127.0.0.1:{self.server.server_port}/v1/frame?kind=rgb"
        self.opener = build_opener(ProxyHandler({}))

    def frame(self):
        return {"encoding": "png", "sequence": 5, "capturedAtMs": 999999,
                "width": 1, "height": 1, "frame": "camera", "simTimeS": 2.5,
                "episodeId": "episode", "clock": self.state.capture_clock()}

    def fetch(self):
        return self.opener.open(Request(self.url,
            headers={"Authorization": "Bearer " + "unit-test-token-" * 4}), timeout=2)

    def test_http_preserves_original_capture_when_stale_or_wall_time_regresses(self):
        original = self.frame()
        self.state.frames["rgb"] = (deepcopy(original), b"actual-test-bytes")
        self.start_server()
        self.now += 10
        with patch("time.time", return_value=-200000):
            for _ in range(2):
                with self.fetch() as response:
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.read(), b"actual-test-bytes")
                    self.assertEqual(response.headers["X-Frame-Clock-Kind"], "linux-monotonic")
                    self.assertEqual(response.headers["X-Frame-Clock-Id"], self.state.clock_id)
                    self.assertEqual(response.headers["X-Frame-Captured-Monotonic-Ms"], "100125")
                    self.assertEqual(json.loads(response.headers["X-Frame-Metadata"]), original)
        self.assertFalse(stream_health(original, self.state.current_clock())["healthy"])
        self.assertEqual(self.state.frames["rgb"][0], original)

    def test_http_rejects_missing_malformed_foreign_and_future_clock(self):
        original = self.frame()
        self.start_server()
        invalid = [None, {}, capture(clock_id=OTHER_CLOCK_ID), capture(100126, self.state.clock_id),
                   capture(float("nan"), self.state.clock_id)]
        for clock in invalid:
            with self.subTest(clock=clock):
                self.state.frames["rgb"] = ({**original, "clock": clock}, b"must-not-be-served")
                with self.assertRaises(HTTPError) as caught:
                    self.fetch()
                self.assertEqual(caught.exception.code, 400)
                self.assertNotIn(b"must-not-be-served", caught.exception.read())
                self.assertIsNone(caught.exception.headers.get("X-Frame-Captured-Monotonic-Ms"))


if __name__ == "__main__":
    unittest.main()
