"""Small numerical fixtures; no simulator, detector or model calls."""
from pathlib import Path
import sys
import unittest
import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'habitat'))
from odometry import RGBDLocalOdometry, sample_depth


class OdometryTests(unittest.TestCase):
    def setUp(self):
        self.k = np.array([[160., 0, 160], [0, 160., 120], [0, 0, 1]])
        self.rgb = np.random.default_rng(6).integers(0, 256, (240, 320, 3), dtype=np.uint8)
        self.depth = np.full((240, 320), 3., dtype=np.float32)

    def update(self, odometry, rgb=None, depth=None, n=0, **kwargs):
        return odometry.update(self.rgb if rgb is None else rgb, self.depth if depth is None else depth,
                               self.k, observation_id=str(n), timestamp_seconds=100. + n, **kwargs)

    def test_stationary_rgbd_and_first_origin(self):
        odometry = RGBDLocalOdometry()
        first = self.update(odometry)
        self.assertEqual(first['tracking_status'], 'initialized')
        np.testing.assert_allclose(first['camera_to_world'], np.eye(4))
        tracked = self.update(odometry, n=1)
        self.assertEqual(tracked['tracking_status'], 'tracked')
        np.testing.assert_allclose(tracked['camera_to_world'], np.eye(4), atol=1e-5)
        self.assertGreaterEqual(tracked['quality']['depth_consistent_inliers'], 12)

    def test_known_correspondences_recover_metric_motion_and_rotation(self):
        odometry = RGBDLocalOdometry()
        rng = np.random.default_rng(1)
        xyz = np.column_stack([rng.uniform(-1, 1, 80), rng.uniform(-.7, .7, 80), rng.uniform(2., 4., 80)])
        rotation = np.array([.02, .10, -.01])
        translation = np.array([.15, -.03, .04])
        pixels = cv2.projectPoints(xyz, rotation, translation, self.k, None)[0][:, 0]
        r = cv2.Rodrigues(rotation)[0]
        expected = np.eye(4); expected[:3, :3] = r; expected[:3, 3] = translation
        depth = np.zeros_like(self.depth)
        uv = np.rint(pixels).astype(int)
        z = (xyz @ r.T + translation)[:, 2]
        depth[uv[:, 1], uv[:, 0]] = z
        transform, quality = odometry.solve(xyz, pixels, self.k, depth, self.k)
        self.assertIsNotNone(transform, quality)
        np.testing.assert_allclose(transform, expected, atol=1e-5)
        # Camera-to-local is the inverse, never the direct PnP transform.
        np.testing.assert_allclose(np.linalg.inv(transform)[:3, 3], -r.T @ translation, atol=1e-5)

    def test_image_motion_accumulates_camera_to_local_with_correct_sign(self):
        odometry = RGBDLocalOdometry()
        self.update(odometry)
        for step in (1, 2):
            shifted = cv2.warpAffine(self.rgb, np.array([[1., 0, -8. * step], [0, 1., 0]]), (320, 240))
            result = self.update(odometry, rgb=shifted, n=step)
            self.assertEqual(result['tracking_status'], 'tracked')
            # Features move left when the camera translates right: 8px*3m/160px.
            np.testing.assert_allclose(np.asarray(result['camera_to_world'])[:3, 3], [.15 * step, 0, 0], atol=.012)

    def test_lost_tracking_does_not_fabricate_motion_or_replace_anchor(self):
        odometry = RGBDLocalOdometry()
        self.update(odometry)
        lost = self.update(odometry, rgb=np.zeros_like(self.rgb), n=1)
        self.assertEqual(lost['tracking_status'], 'lost')
        self.assertIsNone(lost['camera_to_world'])
        self.assertEqual(lost['anchor_observation_id'], '0')
        recovered = self.update(odometry, n=2)
        self.assertEqual(recovered['tracking_status'], 'tracked')
        np.testing.assert_allclose(recovered['camera_to_world'], np.eye(4), atol=1e-5)

    def test_calibration_and_clock_validation(self):
        odometry = RGBDLocalOdometry()
        first = self.update(odometry)
        self.assertEqual(first, self.update(odometry))
        with self.assertRaisesRegex(ValueError, 'TIMESTAMP'):
            self.update(odometry, n=-1)
        with self.assertRaisesRegex(ValueError, 'DEPTH_INTRINSICS_REQUIRED'):
            self.update(odometry, depth=np.full((120, 160), 3.), n=1)
        with self.assertRaisesRegex(ValueError, 'COINCIDENT'):
            self.update(odometry, n=1, rgb_depth_registered=False)

    def test_separate_depth_intrinsics_change_pixel_mapping(self):
        kd = np.array([[80., 0, 80], [0, 80., 60], [0, 0, 1]])
        depth = np.zeros((120, 160)); depth[50, 90] = 2.
        z, valid = sample_depth(np.array([[180., 100.], [-999., 0]]), depth, self.k, kd)
        self.assertEqual(z.tolist(), [2., 0.]); self.assertEqual(valid.tolist(), [True, False])
        odometry = RGBDLocalOdometry()
        self.update(odometry, depth=np.full((120, 160), 3.), depth_intrinsics=kd)
        self.assertEqual(self.update(odometry, depth=np.full((120, 160), 3.), depth_intrinsics=kd, n=1)['tracking_status'], 'tracked')

    def test_depth_disagreement_rejects_geometrically_plausible_pnp(self):
        odometry = RGBDLocalOdometry()
        self.update(odometry)
        result = self.update(odometry, depth=np.full_like(self.depth, 8.), n=1)
        self.assertEqual(result['tracking_status'], 'lost')
        self.assertEqual(result['quality']['reason'], 'depth_consistency_failed')


if __name__ == '__main__':
    unittest.main()
