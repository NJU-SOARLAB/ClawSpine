import sys
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from sim_env import renderer_gpu_identity


class RendererGpuIdentityTests(unittest.TestCase):
    row = '0, GPU-abc123, 00000000:64:00.0, NVIDIA Test, 580.159.04'
    env = {'NAVIGATION_GPU_UUID': 'GPU-abc123', 'NAVIGATION_REQUIRE_SINGLE_GPU': '1'}

    def test_bound_device_zero(self):
        gpu = renderer_gpu_identity(self.env, self.row)
        self.assertEqual(gpu['uuid'], 'GPU-abc123')
        self.assertEqual(gpu['pci_bus_id'], '00000000:64:00.0')

    def test_unverified_visibility_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'SINGLE_GPU'):
            renderer_gpu_identity({'NAVIGATION_GPU_UUID': 'GPU-abc123'}, self.row)

    def test_wrong_uuid_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'ALLOCATION_MISMATCH'):
            renderer_gpu_identity(self.env, self.row.replace('GPU-abc123', 'GPU-def456'))
