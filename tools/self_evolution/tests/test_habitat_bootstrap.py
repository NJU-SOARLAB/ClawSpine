import unittest
from tools.self_evolution.habitat_bootstrap import assigned_gpu, runtime_environment


class DeadlineTests(unittest.TestCase):
    def test_historical_foundation_cannot_override_allocated_devices(self):
        env, _ = runtime_environment({'env': {'NVIDIA_VISIBLE_DEVICES': 'GPU-old',
            'NVIDIA_VISIBLE_GPUS_UUID': 'GPU-old', 'CUDA_VISIBLE_DEVICES': '7'}},
            {'NVIDIA_VISIBLE_DEVICES': 'GPU-current', 'CUDA_VISIBLE_DEVICES': '0'})
        self.assertEqual(env['NVIDIA_VISIBLE_DEVICES'], 'GPU-current')
        self.assertEqual(env['CUDA_VISIBLE_DEVICES'], '0')
        self.assertNotIn('NVIDIA_VISIBLE_GPUS_UUID', env)

    def test_job_deadline_replaces_stale_foundation_value(self):
        env, deadline = runtime_environment({'env': {'SELF_EVOLUTION_DEADLINE_EPOCH': '1'}},
                                            {'SELF_EVOLUTION_DEADLINE_EPOCH': '1234'})
        self.assertEqual(deadline, 1234)
        self.assertEqual(float(env['SELF_EVOLUTION_DEADLINE_EPOCH']), 1234)

    def test_no_job_deadline_does_not_revive_historical_deadline(self):
        env, deadline = runtime_environment({'env': {'SELF_EVOLUTION_DEADLINE_EPOCH': '1'}}, {})
        self.assertIsNone(deadline)
        self.assertNotIn('SELF_EVOLUTION_DEADLINE_EPOCH', env)


class AssignedGpuTests(unittest.TestCase):
    row = '0, GPU-abc123, 00000000:64:00.0, NVIDIA Test, 580.159.04'

    def test_single_visible_uuid_maps_to_device_zero(self):
        gpu = assigned_gpu({'NVIDIA_VISIBLE_DEVICES': 'GPU-abc123',
                            'NVIDIA_VISIBLE_GPUS_UUID': 'GPU-abc123'}, self.row)
        self.assertEqual(gpu['uuid'], 'GPU-abc123')
        self.assertEqual(gpu['index'], '0')

    def test_multiple_visible_devices_are_rejected(self):
        with self.assertRaisesRegex(ValueError, 'SINGLE_GPU'):
            assigned_gpu({'NVIDIA_VISIBLE_DEVICES': 'GPU-abc123,GPU-def456'}, self.row)

    def test_mismatched_inventory_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'ALLOCATION_MISMATCH'):
            assigned_gpu({'NVIDIA_VISIBLE_DEVICES': 'GPU-abc123'},
                         self.row.replace('GPU-abc123', 'GPU-def456'))
