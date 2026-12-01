"""Capture a fallback UVC frame for the selected D435 via the OS host adapter."""
import fcntl
import os
from pathlib import Path
import sys

from host_platform.host import capture_uvc_frame as capture


if __name__ == '__main__':
    serial = os.environ['REALSENSE_SERIAL']
    folder = Path.home() / '.local/share/clawspine/piper/realsense' / serial
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (folder / 'capture.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        sys.stdout.buffer.write(capture(serial))
