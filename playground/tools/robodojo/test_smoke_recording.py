"""Recording plumbing tests using explicitly synthetic RGB fixtures, no simulator."""
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

import numpy as np

from smoke_recording import CAMERAS, FrameRecorder, encode_recording, recording_tools


def synthetic_vision(index=0):
    pixels = (np.arange(32 * 48 * 3).reshape(32, 48, 3) + index).astype(np.uint8)
    return {camera: {"color": pixels} for camera in CAMERAS}


class RecordingTests(unittest.TestCase):
    def test_missing_encoder_rejected_before_simulator(self):
        with patch("smoke_recording.shutil.which", return_value=None):
            with self.assertRaisesRegex(RuntimeError, "requires ffmpeg and ffprobe"):
                recording_tools()

    def test_initial_and_every_control_frame_preserve_timing(self):
        with tempfile.TemporaryDirectory() as directory:
            recorder = FrameRecorder(directory, 25)
            for index in range(101):
                recorder.capture(synthetic_vision(index), 10 + index / 25)
            recorder.finish(100)
            self.assertEqual(recorder.metadata["frames"], 101)
            self.assertAlmostEqual(recorder.metadata["simulatedSpanSeconds"], 4)
            self.assertAlmostEqual(recorder.metadata["durationSeconds"], 4.04)
            for camera in CAMERAS:
                self.assertEqual(len(list((recorder.root / camera).glob("*.png"))), 101)

    def test_missing_camera_and_incorrect_time_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            recorder = FrameRecorder(directory, 25)
            with self.assertRaisesRegex(RuntimeError, "three official cameras"):
                recorder.capture({"cam_head": synthetic_vision()["cam_head"]}, 0)
            self.assertEqual(recorder.metadata["frames"], 0)
            recorder.capture(synthetic_vision(), 0)
            with self.assertRaisesRegex(RuntimeError, "sample interval"):
                recorder.capture(synthetic_vision(), 0.08)
            with self.assertRaisesRegex(RuntimeError, "initial state and every control"):
                recorder.finish(1)
            self.assertFalse(recorder.metadata["captured"])

    def test_missing_frame_rejected_and_evidence_preserved(self):
        with tempfile.TemporaryDirectory() as directory:
            recorder = FrameRecorder(directory, 25)
            recorder.capture(synthetic_vision(), 0)
            recorder.capture(synthetic_vision(1), 0.04)
            recorder.finish(1)
            (recorder.root / "cam_left_wrist/000001.png").unlink()
            with self.assertRaisesRegex(RuntimeError, "Incomplete recording for cam_left_wrist"):
                encode_recording(directory, recorder.metadata, 1, {"ffmpeg": "unused"})
            self.assertTrue((recorder.root / "cam_head/000001.png").exists())
            self.assertFalse((Path(directory) / "smoke-three-cameras.mp4").exists())

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "requires real ffmpeg/ffprobe")
    def test_real_encoding_preserves_frame_count_and_rate(self):
        with tempfile.TemporaryDirectory() as directory:
            recorder = FrameRecorder(directory, 25)
            for index in range(3):
                recorder.capture(synthetic_vision(index), index / 25)
            recorder.finish(2)
            result = encode_recording(directory, recorder.metadata, 2, recording_tools())
            self.assertTrue(result["passed"])
            self.assertEqual(result["frames"], 3)
            self.assertEqual(result["fps"], 25)
            self.assertEqual(result["durationSeconds"], 0.12)
            self.assertEqual(result["simulatedSpanSeconds"], 0.08)
            self.assertEqual(result["viewOrderLeftToRight"], list(CAMERAS))
            self.assertGreater((Path(directory) / result["path"]).stat().st_size, 0)


if __name__ == "__main__":
    unittest.main()
