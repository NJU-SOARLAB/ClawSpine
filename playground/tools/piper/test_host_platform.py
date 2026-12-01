"""Offline tests for OS/platform host adapters."""
import sys
import unittest
from pathlib import Path

ROOT = str(Path(__file__).resolve().parent)
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from host_platform import host


class HostPlatformTests(unittest.TestCase):
    def test_default_can_interface(self):
        self.assertEqual(host.default_can_interface('darwin'), 'candle')
        self.assertEqual(host.default_can_interface('linux'), 'socketcan')

    def test_realsense_capture_command(self):
        self.assertEqual(
            host.realsense_capture_command('/tmp/capture', '1234', platform_name='darwin', env={}),
            ['/usr/bin/sudo', '-n', '--', '/tmp/capture', '1234'],
        )
        self.assertEqual(
            host.realsense_capture_command('/tmp/capture', '1234', platform_name='darwin', env={'PIPER_NO_SUDO': '1'}),
            ['/tmp/capture', '1234'],
        )
        self.assertEqual(
            host.realsense_capture_command('/tmp/capture', '1234', platform_name='linux', env={}),
            ['/tmp/capture', '1234'],
        )

    def test_unsupported_uvc_platform_raises_clear_error(self):
        with self.assertRaises(NotImplementedError):
            host.capture_uvc_frame('1234', platform_name='win32')


if __name__ == '__main__':
    unittest.main()
