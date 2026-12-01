"""Episode-local RGBD odometry, with no simulator state or action inputs.

The origin is the first optical camera (+x right, +y down, +z forward).
PnP maps anchor-camera points into the current camera; its inverse therefore
updates camera-to-local. A failed estimate does not update the anchor or invent
motion. This is an estimator, not true pose or a calibrated uncertainty model.
Only numerical component fixtures run on the host; real RGBD runs in md-ak jobs.
"""
from __future__ import annotations

import math
import time
import cv2
import numpy as np

SOURCE = 'estimated_rgbd_orb_pnp_v1'


def camera_matrix(value):
    k = np.asarray(value, dtype=np.float64)
    if (k.shape != (3, 3) or not np.isfinite(k).all() or k[0, 0] <= 0 or k[1, 1] <= 0
            or not np.allclose(k[2], [0, 0, 1]) or abs(k[0, 1]) > 1e-8 or abs(k[1, 0]) > 1e-8):
        raise ValueError('ODOMETRY_INVALID_INTRINSICS')
    return k


def sample_depth(points, depth, rgb_k, depth_k):
    """Nearest depth on coincident camera rays; intrinsics include resolution."""
    xy = np.asarray(points, dtype=np.float64)
    uv = (xy - rgb_k[:2, 2]) / np.diag(rgb_k)[:2] * np.diag(depth_k)[:2] + depth_k[:2, 2]
    uv = np.rint(uv).astype(np.int64)
    valid = (uv[:, 0] >= 0) & (uv[:, 0] < depth.shape[1]) & (uv[:, 1] >= 0) & (uv[:, 1] < depth.shape[0])
    z = np.zeros(len(points), dtype=np.float64)
    z[valid] = depth[uv[valid, 1], uv[valid, 0]]
    valid &= np.isfinite(z) & (z > .1) & (z < 60)
    return z, valid


class RGBDLocalOdometry:
    def __init__(self, *, max_features=2500, min_inliers=12, reprojection_px=2.5,
                 max_translation_m=1., max_rotation_degrees=55.):
        self.options = dict(max_features=max_features, min_inliers=min_inliers,
                            reprojection_px=reprojection_px, max_translation_m=max_translation_m,
                            max_rotation_degrees=max_rotation_degrees)
        self.orb = cv2.ORB_create(nfeatures=max_features, fastThreshold=12)
        self.matcher = cv2.BFMatcher(cv2.NORM_HAMMING)
        self.anchor = None
        self.camera_to_world = np.eye(4)
        self.last_timestamp = None
        self.last_id = None
        self.last_receipt = None
        self.failures = 0

    def solve(self, xyz, pixels, k, current_depth, depth_k):
        """Robust measured correspondences -> anchor-to-current transform."""
        n = len(xyz)
        quality = {'matches_with_depth': n}
        if n < self.options['min_inliers']:
            return None, {**quality, 'reason': 'insufficient_matches'}
        cv2.setRNGSeed(0)
        ok, rotation, translation, selected = cv2.solvePnPRansac(
            np.asarray(xyz, dtype=np.float64), np.asarray(pixels, dtype=np.float64), k, None,
            iterationsCount=200, reprojectionError=self.options['reprojection_px'],
            confidence=.999, flags=cv2.SOLVEPNP_EPNP)
        inliers = np.array([], dtype=int) if selected is None else selected[:, 0]
        quality.update(pnp_inliers=len(inliers), inlier_fraction=len(inliers) / n)
        if not ok or len(inliers) < self.options['min_inliers'] or len(inliers) / n < .3:
            return None, {**quality, 'reason': 'insufficient_pnp_inliers'}
        rotation, translation = cv2.solvePnPRefineLM(xyz[inliers], pixels[inliers], k, None, rotation, translation)
        r, _ = cv2.Rodrigues(rotation)
        transformed = xyz[inliers] @ r.T + translation.reshape(3)
        observed_z, valid = sample_depth(pixels[inliers], current_depth, k, depth_k)
        depth_consistent = valid & (transformed[:, 2] > .1) & (np.abs(observed_z - transformed[:, 2]) <= np.maximum(.08, observed_z * .03))
        projected, _ = cv2.projectPoints(xyz[inliers], rotation, translation, k, None)
        residual = np.linalg.norm(projected[:, 0] - pixels[inliers], axis=1)
        angle = math.degrees(math.acos(float(np.clip((np.trace(r) - 1) / 2, -1, 1))))
        distance = float(np.linalg.norm(translation))
        quality.update(depth_consistent_inliers=int(depth_consistent.sum()),
                       median_reprojection_px=float(np.median(residual)),
                       translation_m=distance, rotation_degrees=angle)
        if depth_consistent.sum() < self.options['min_inliers'] or depth_consistent.mean() < .5:
            return None, {**quality, 'reason': 'depth_consistency_failed'}
        if distance > self.options['max_translation_m'] or angle > self.options['max_rotation_degrees']:
            return None, {**quality, 'reason': 'motion_gate_exceeded'}
        if not np.isfinite(r).all() or not np.isfinite(translation).all():
            return None, {**quality, 'reason': 'nonfinite_solution'}
        transform = np.eye(4)
        transform[:3, :3], transform[:3, 3] = r, translation.reshape(3)
        return transform, quality

    def update(self, rgb, depth_m, intrinsics, *, observation_id, timestamp_seconds,
               depth_intrinsics=None, rgb_depth_registered=True):
        started = time.monotonic()
        if not rgb_depth_registered:
            raise ValueError('ODOMETRY_REQUIRES_COINCIDENT_RGB_DEPTH_CAMERAS')
        if observation_id == self.last_id:
            if timestamp_seconds != self.last_timestamp:
                raise ValueError('ODOMETRY_OBSERVATION_ID_CONFLICT')
            return dict(self.last_receipt)
        timestamp = float(timestamp_seconds)
        if not np.isfinite(timestamp) or (self.last_timestamp is not None and timestamp <= self.last_timestamp):
            raise ValueError('ODOMETRY_TIMESTAMP_NOT_INCREASING')
        rgb, depth = np.asarray(rgb), np.asarray(depth_m).squeeze()
        if rgb.ndim != 3 or rgb.shape[2] < 3 or rgb.dtype != np.uint8 or depth.ndim != 2:
            raise ValueError('ODOMETRY_INVALID_RGBD')
        k = camera_matrix(intrinsics)
        if depth_intrinsics is None and rgb.shape[:2] != depth.shape:
            raise ValueError('ODOMETRY_DEPTH_INTRINSICS_REQUIRED')
        kd = k.copy() if depth_intrinsics is None else camera_matrix(depth_intrinsics)
        if self.anchor is not None and (rgb.shape[:2] != self.anchor['shape']
                or not np.allclose(k, self.anchor['k']) or not np.allclose(kd, self.anchor['kd'])):
            raise ValueError('ODOMETRY_CALIBRATION_CHANGED')
        keypoints, descriptors = self.orb.detectAndCompute(cv2.cvtColor(rgb[..., :3], cv2.COLOR_RGB2GRAY), None)
        points = np.array([kp.pt for kp in keypoints], dtype=np.float64).reshape(-1, 2)
        quality = {'detected_features': len(points)}
        transform = None
        first = self.anchor is None
        if not first and descriptors is not None and self.anchor['descriptors'] is not None:
            pairs = self.matcher.knnMatch(self.anchor['descriptors'], descriptors, k=2)
            matches = [pair[0] for pair in pairs if len(pair) == 2 and pair[0].distance < .75 * pair[1].distance]
            # Repeated texture must not assign several anchor points to one pixel.
            unique = {}
            for match in sorted(matches, key=lambda m: m.distance):
                unique.setdefault(match.trainIdx, match)
            matches = list(unique.values())
            before = np.array([self.anchor['points'][m.queryIdx] for m in matches], dtype=np.float64).reshape(-1, 2)
            after = np.array([points[m.trainIdx] for m in matches], dtype=np.float64).reshape(-1, 2)
            z, valid = sample_depth(before, self.anchor['depth'], k, kd)
            xyz = np.column_stack(((before[:, 0] - k[0, 2]) * z / k[0, 0],
                                   (before[:, 1] - k[1, 2]) * z / k[1, 1], z))[valid]
            transform, extra = self.solve(xyz, after[valid], k, depth, kd)
            quality.update(extra)
        elif not first:
            quality['reason'] = 'insufficient_features'
        valid_pose = first or transform is not None
        if valid_pose:
            if transform is not None:
                self.camera_to_world = self.camera_to_world @ np.linalg.inv(transform)
            self.anchor = dict(points=points, descriptors=descriptors, depth=depth.copy(), k=k.copy(), kd=kd.copy(),
                               shape=rgb.shape[:2], observation_id=observation_id)
        else:
            self.failures += 1
        self.last_timestamp, self.last_id = timestamp, observation_id
        self.last_receipt = dict(source=SOURCE, coordinate_frame='episode_initial_optical_camera',
                                 camera_convention='optical', observation_id=observation_id,
                                 camera_to_world=self.camera_to_world.tolist() if valid_pose else None,
                                 tracking_status='initialized' if first else 'tracked' if valid_pose else 'lost',
                                 anchor_observation_id=self.anchor['observation_id'], tracking_failures=self.failures,
                                 uncertainty='unquantified_accumulated_visual_odometry_error',
                                 quality=quality, elapsed_seconds=time.monotonic() - started)
        return dict(self.last_receipt)
