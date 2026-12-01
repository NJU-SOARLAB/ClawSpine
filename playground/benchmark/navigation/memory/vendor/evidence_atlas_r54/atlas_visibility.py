"""Causal masked-surface witnesses, independent of semantic detection frequency."""
import cv2
import numpy as np


def surface_sample(depth, mask, pose, intrinsic, rgb_shape, budget=64):
    h, w = depth.shape
    mask = cv2.resize(mask.astype(np.uint8), (w, h), interpolation=cv2.INTER_NEAREST).astype(bool)
    y, x = np.nonzero(mask & (depth > 100) & (depth < 60000))
    if len(x) < 12:
        return np.empty((0, 3))
    take = np.linspace(0, len(x)-1, min(768, len(x))).astype(int)
    x, y = x[take], y[take]
    z = depth[y, x].astype(float)/1000.
    keep = np.abs(z-np.median(z)) < max(.18, .18*np.median(z))
    x, y, z = x[keep], y[keep], z[keep]
    if len(x) < 12:
        return np.empty((0, 3))
    take = np.linspace(0, len(x)-1, min(budget, len(x))).astype(int)
    x, y, z = x[take], y[take], z[take]
    k = intrinsic.copy()
    k[0] *= w/rgb_shape[1]
    k[1] *= h/rgb_shape[0]
    camera = np.stack(((x-k[0,2])*z/k[0,0], (y-k[1,2])*z/k[1,1], z), axis=1)
    return camera @ pose[:3,:3].T + pose[:3,3]


def classify_surfaces(points, depth, pose, intrinsic, rgb_shape):
    """Return matched, occluded, free-space and valid projected sample counts."""
    h, w = depth.shape
    k = intrinsic.copy()
    k[0] *= w/rgb_shape[1]
    k[1] *= h/rgb_shape[0]
    camera = (points-pose[:3,3]) @ pose[:3,:3]
    z = camera[..., 2]
    valid = np.isfinite(camera).all(axis=-1) & (z > .1) & (z < 60)
    safe_z = np.where(valid, z, 1.)
    x = np.rint(np.where(valid, camera[...,0]*k[0,0]/safe_z+k[0,2], -1)).astype(int)
    y = np.rint(np.where(valid, camera[...,1]*k[1,1]/safe_z+k[1,2], -1)).astype(int)
    valid &= (x >= 0) & (x < w) & (y >= 0) & (y < h)
    # A distant projection cannot manufacture many witnesses at one depth pixel.
    pixels = np.where(valid, y*w+x, -1)
    for i in range(len(points)):
        _, indices = np.unique(pixels[i], return_index=True)
        unique = np.zeros(points.shape[1], dtype=bool)
        unique[indices] = True
        valid[i] &= unique
    observed = depth[np.clip(y,0,h-1),np.clip(x,0,w-1)].astype(float)/1000.
    valid &= (observed > .1) & (observed < 60)
    tolerance = np.maximum(.06, .015*safe_z)
    residual = observed-z
    matched = valid & (np.abs(residual) <= tolerance)
    occluded = valid & (residual < -tolerance)
    free = valid & (residual > tolerance)
    return np.stack([matched.sum(axis=1), occluded.sum(axis=1), free.sum(axis=1), valid.sum(axis=1)],axis=1)


def record_visibility(nodes, frame, depth, pose, intrinsic, rgb_shape, stats):
    active = [n for n in nodes if len(n.get('_surface_points', [])) >= 12]
    if not active:
        return
    points = np.full((len(active),64,3), np.nan)
    for i,n in enumerate(active):
        points[i,:len(n['_surface_points'])] = n['_surface_points']
    counts = classify_surfaces(points, depth, pose, intrinsic, rgb_shape)
    for n,(matched,occluded,free,valid) in zip(active,counts):
        stats['tested_entity_frames'] += 1
        if matched >= 4 and matched >= .25*len(n['_surface_points']):
            n.setdefault('depth_visibility', []).append({
                'frame_id':frame['id'], 'time_seconds':frame['time_seconds'],
                'mask_source_frame_id':n['_surface_frame_id'],
                'mask_source_time_seconds':n['_surface_time_seconds'],
                'matching_pixels':int(matched), 'occluded_pixels':int(occluded),
                'free_space_pixels':int(free), 'valid_pixels':int(valid)})
            stats['supported_entity_frames'] += 1
        elif occluded > matched and occluded >= 4:
            stats['occlusion_dominated_entity_frames'] += 1
        elif free > matched and free >= 4:
            stats['free_space_dominated_entity_frames'] += 1
        else:
            stats['unknown_entity_frames'] += 1
