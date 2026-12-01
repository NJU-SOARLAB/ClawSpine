"""Platform-specific host adapters (macOS vs Linux) for CAN, RealSense, and UVC fallback."""
import json
import os
from pathlib import Path
import plistlib
import subprocess
import sys


def default_can_interface(platform_name=None):
    """Return the default python-can backend for the host OS."""
    plat = platform_name or sys.platform
    return 'candle' if plat == 'darwin' else 'socketcan'


def realsense_capture_command(binary, sdk_serial, platform_name=None, env=None):
    """Build the subprocess argv for the RealSense C++ capture helper.

    macOS requires elevated libusb access to claim RealSense USB interfaces;
    Linux uses standard udev permissions and runs the helper directly.
    """
    plat = platform_name or sys.platform
    environ = os.environ if env is None else env
    if plat == 'darwin' and environ.get('PIPER_NO_SUDO') != '1':
        return ['/usr/bin/sudo', '-n', '--', str(binary), str(sdk_serial)]
    return [str(binary), str(sdk_serial)]


def _iter_macos_realsense_usb(nodes):
    for node in nodes:
        if node.get('idVendor') == 0x8086 and node.get('idProduct') == 0x0b07:
            yield node
        yield from _iter_macos_realsense_usb(node.get('IORegistryEntryChildren', []))


def _capture_macos_avfoundation(serial):
    usb = plistlib.loads(subprocess.check_output(['ioreg', '-a', '-l', '-p', 'IOUSB'], timeout=5))
    candidates = [d for d in _iter_macos_realsense_usb([usb]) if d.get('USB Serial Number') == serial]
    if len(candidates) != 1:
        raise RuntimeError(f'D435 serial {serial} unavailable')
    uid = hex((candidates[0]['locationID'] << 32) | 0x80860b07)
    catalog = json.loads(subprocess.check_output(
        ['system_profiler', '-json', 'SPCameraDataType'], timeout=8
    ))['SPCameraDataType']
    selected = next((c for c in catalog if c.get('spcamera_unique-id', '').lower() == uid), None)
    if selected is None:
        raise RuntimeError('Selected RealSense is absent from AVFoundation')
    name = selected['_name']
    if 'RealSense' not in name or sum(c['_name'].startswith(name) for c in catalog) != 1:
        raise RuntimeError('Camera name must identify one RealSense UVC endpoint')
    return subprocess.check_output([
        'ffmpeg', '-nostdin', '-loglevel', 'error', '-f', 'avfoundation',
        '-framerate', '30', '-video_size', '640x480', '-pixel_format', 'uyvy422', '-i', f'{name}:none',
        '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1',
    ], timeout=10)


def _find_linux_v4l2_device(serial):
    by_id = Path('/dev/v4l/by-id')
    if by_id.is_dir():
        matches = sorted(p for p in by_id.iterdir() if 'RealSense' in p.name and serial in p.name)
        if matches:
            return str(matches[0].resolve())
    raise RuntimeError(f'D435 serial {serial} unavailable via /dev/v4l/by-id')


def _capture_linux_v4l2(serial):
    device = _find_linux_v4l2_device(serial)
    return subprocess.check_output([
        'ffmpeg', '-nostdin', '-loglevel', 'error', '-f', 'v4l2',
        '-framerate', '30', '-video_size', '640x480', '-i', device,
        '-frames:v', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1',
    ], timeout=10)


def capture_uvc_frame(serial, platform_name=None):
    """Capture a single fallback UVC frame for the specified RealSense serial."""
    plat = platform_name or sys.platform
    if plat == 'darwin':
        return _capture_macos_avfoundation(serial)
    if plat.startswith('linux'):
        return _capture_linux_v4l2(serial)
    raise NotImplementedError(f'UVC fallback capture is not supported on platform {plat!r}')
