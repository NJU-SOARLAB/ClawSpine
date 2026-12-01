"""Record real RGB observations and encode them without temporal interpolation."""
from fractions import Fraction
import hashlib
import json
import math
from pathlib import Path
import shutil
import subprocess


CAMERAS = ("cam_head", "cam_left_wrist", "cam_right_wrist")


def recording_tools():
    """Fail before launching the simulator when the requested encoder is absent."""
    paths = {name: shutil.which(name) for name in ("ffmpeg", "ffprobe")}
    if not all(paths.values()):
        raise RuntimeError("--record-video requires ffmpeg and ffprobe on the host")
    encoders = subprocess.check_output([paths["ffmpeg"], "-hide_banner", "-encoders"],
                                      text=True, stderr=subprocess.STDOUT, timeout=15)
    if "libx264" not in encoders:
        raise RuntimeError("--record-video requires ffmpeg's libx264 encoder")
    subprocess.run([paths["ffprobe"], "-version"], check=True, capture_output=True, timeout=15)
    return paths


class FrameRecorder:
    """One synchronized camera triplet for each observed control timestamp."""

    def __init__(self, output, fps):
        if not math.isfinite(fps) or fps <= 0:
            raise ValueError("Recording FPS must be finite and positive")
        self.root = Path(output) / "video-frames"
        self.root.mkdir(exist_ok=False)
        for camera in CAMERAS:
            (self.root / camera).mkdir()
        self.metadata = {"requested": True, "captured": False, "frames": 0,
                         "fps": fps, "cameras": list(CAMERAS),
                         "framesPath": "video-frames", "simulationTimesSeconds": [],
                         "source": "env.get_obs RGB: initial and after each control call",
                         "interpolated": False}

    def capture(self, vision, simulated_time):
        import numpy as np
        from PIL import Image

        if set(vision) != set(CAMERAS):
            raise RuntimeError(f"Expected three official cameras; got {list(vision)}")
        times = self.metadata["simulationTimesSeconds"]
        if not math.isfinite(simulated_time) or (times and simulated_time <= times[-1]):
            raise RuntimeError("Recording timestamps must increase with simulation time")
        if times and not math.isclose(simulated_time - times[-1], 1 / self.metadata["fps"], abs_tol=0.001):
            raise RuntimeError("Camera sample interval differs from configured control frequency")
        frame = self.metadata["frames"]
        for camera in CAMERAS:
            pixels = np.asarray(vision[camera]["color"])
            if pixels.ndim != 3 or pixels.shape[2] != 3 or not pixels.size or not np.isfinite(pixels).all() or pixels.std() == 0:
                raise RuntimeError(f"Missing/invalid/constant RGB image: {camera}")
            Image.fromarray(pixels.astype(np.uint8)).save(self.root / camera / f"{frame:06d}.png")
        times.append(simulated_time)
        self.metadata["frames"] += 1
        self.metadata["simulatedSpanSeconds"] = times[-1] - times[0]
        # The final observed state occupies one frame interval in the video.
        self.metadata["durationSeconds"] = self.metadata["frames"] / self.metadata["fps"]

    def finish(self, control_calls):
        if self.metadata["frames"] != control_calls + 1:
            raise RuntimeError("Recording must include initial state and every control call")
        self.metadata["captured"] = True


def encode_recording(output, recording, control_calls, paths):
    """Encode every recorded triplet and verify the actual MP4 frame count."""
    output = Path(output)
    count = recording.get("frames", 0)
    if not recording.get("captured") or count != control_calls + 1 or count < 2:
        raise RuntimeError("Incomplete simulator recording; PNG frames are preserved")
    fps = float(recording["fps"])
    expected_names = {f"{index:06d}.png" for index in range(count)}
    command = [paths["ffmpeg"], "-hide_banner", "-nostdin", "-n"]
    for camera in CAMERAS:
        directory = output / "video-frames" / camera
        if {path.name for path in directory.glob("*.png")} != expected_names:
            raise RuntimeError(f"Incomplete recording for {camera}; PNG frames are preserved")
        command += ["-framerate", str(fps), "-start_number", "0", "-i", str(directory / "%06d.png")]
    video = output / "smoke-three-cameras.mp4"
    # Keep all samples at the simulator control rate. Scaling only changes the
    # spatial display size; it does not synthesize or repeat motion frames.
    filters = ";".join(f"[{i}:v]scale=-2:480[v{i}]" for i in range(3))
    filters += ";[v0][v1][v2]hstack=inputs=3[v]"
    command += ["-filter_complex_threads", "1", "-filter_complex", filters, "-map", "[v]",
                "-frames:v", str(count), "-c:v", "libx264", "-threads", "2", "-preset", "fast",
                "-crf", "20", "-pix_fmt", "yuv420p", "-movflags", "+faststart", str(video)]
    with (output / "video-encode.log").open("w") as log:
        subprocess.run(command, check=True, stdout=log, stderr=subprocess.STDOUT, timeout=120)
    probe = json.loads(subprocess.check_output([
        paths["ffprobe"], "-v", "error", "-count_frames", "-select_streams", "v:0",
        "-show_entries", "stream=codec_name,width,height,avg_frame_rate,nb_read_frames,duration",
        "-of", "json", str(video)], text=True, timeout=30))
    (output / "video-probe.json").write_text(json.dumps(probe, indent=2) + "\n")
    stream = probe["streams"][0]
    if (stream["codec_name"] != "h264" or int(stream["nb_read_frames"]) != count
            or not math.isclose(float(Fraction(stream["avg_frame_rate"])), fps)
            or not math.isclose(float(stream["duration"]), count / fps, abs_tol=0.001)):
        raise RuntimeError("Encoded video failed codec/frame-count/timing verification")
    return {**recording, "passed": True, "path": video.name,
            "sha256": hashlib.sha256(video.read_bytes()).hexdigest(),
            "durationSeconds": float(stream["duration"]),
            "width": stream["width"], "height": stream["height"],
            "viewOrderLeftToRight": list(CAMERAS), "encodeCommand": command}
