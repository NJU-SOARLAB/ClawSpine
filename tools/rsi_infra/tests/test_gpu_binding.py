import unittest
from tools.rsi_infra.gpu_binding import allocated_devices, renderer_device, verify_renderer


class GpuBindingTests(unittest.TestCase):
    rows = ('0, GPU-one, 0000:01:00.0, Test, 580\n'
            '1, GPU-two, 0000:02:00.0, Test, 580\n')

    def test_allocated_set_and_selected_index(self):
        devices = allocated_devices({'NVIDIA_VISIBLE_DEVICES': 'GPU-two,GPU-one',
                                      'NVIDIA_VISIBLE_GPUS_UUID': 'GPU-one,GPU-two'}, self.rows)
        self.assertEqual([row['uuid'] for row in devices], ['GPU-one', 'GPU-two'])
        device = renderer_device({'NAVIGATION_GPU_UUID': 'GPU-two', 'NAVIGATION_GPU_INDEX': '1',
                                  'NAVIGATION_ALLOCATED_GPU_UUIDS': 'GPU-one,GPU-two'}, self.rows)
        self.assertEqual(device['gpu_device_id'], 1)
        receipt = verify_renderer(device, lambda: 'GPU-two')
        self.assertTrue(receipt['egl_cuda_mapping_verified'])
        with self.assertRaisesRegex(RuntimeError, 'MISMATCH'):
            verify_renderer(device, lambda: 'GPU-one')

    def test_visible_but_unassigned_device_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'MISMATCH'):
            allocated_devices({'NVIDIA_VISIBLE_DEVICES': 'GPU-one'}, self.rows)
        with self.assertRaisesRegex(ValueError, 'MISMATCH'):
            renderer_device({'NAVIGATION_GPU_UUID': 'GPU-two', 'NAVIGATION_GPU_INDEX': '0',
                             'NAVIGATION_ALLOCATED_GPU_UUIDS': 'GPU-one,GPU-two'}, self.rows)

    def test_multi_gpu_never_falls_back_to_requested_index(self):
        device = renderer_device({'NAVIGATION_GPU_UUID': 'GPU-two', 'NAVIGATION_GPU_INDEX': '1',
                                  'NAVIGATION_ALLOCATED_GPU_UUIDS': 'GPU-one,GPU-two'}, self.rows)
        def unsupported():
            raise RuntimeError('extension unavailable')
        with self.assertRaisesRegex(RuntimeError, 'UNVERIFIED'):
            verify_renderer(device, unsupported)
        device.update(allocated_uuids=['GPU-two'])
        self.assertFalse(verify_renderer(device, unsupported)['egl_cuda_mapping_verified'])

    def test_cuda_remap_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'CUDA_DEVICE'):
            allocated_devices({'NVIDIA_VISIBLE_DEVICES': 'GPU-one,GPU-two',
                               'CUDA_VISIBLE_DEVICES': '1,0'}, self.rows)


if __name__ == '__main__':
    unittest.main()
