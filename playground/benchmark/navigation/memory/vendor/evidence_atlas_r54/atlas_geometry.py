"""Observation geometry and conservative incremental object association."""
import numpy as np
import cv2


def project(depth, mask, pose, intrinsics, rgb_shape):
    h, w = depth.shape
    mask = cv2.resize(mask.astype(np.uint8), (w, h), interpolation=cv2.INTER_NEAREST).astype(bool)
    y, x = np.nonzero(mask & (depth > 100) & (depth < 60000))
    if len(x) < 12:
        return None
    take = np.linspace(0, len(x)-1, min(768, len(x))).astype(int)
    x, y = x[take], y[take]
    z = depth[y, x].astype(float)/1000.
    median = np.median(z)
    keep = np.abs(z-median) < max(.18, .18*median)
    x, y, z = x[keep], y[keep], z[keep]
    if len(x) < 12:
        return None
    k = intrinsics.copy()
    k[0] *= w/rgb_shape[1]
    k[1] *= h/rgb_shape[0]
    camera = np.stack(((x-k[0,2])*z/k[0,0], (y-k[1,2])*z/k[1,1], z), axis=1)
    pts = camera @ pose[:3,:3].T + pose[:3,3]
    lo, hi = np.quantile(pts, [.05,.95], axis=0)
    center = (lo+hi)/2
    if not np.isfinite(pts).all() or np.linalg.norm(hi-lo) > 10:
        return None
    return center, lo, hi


def associate(nodes, center, lo, hi, label, occupied):
    if not nodes:
        return None
    centers = np.asarray([n['center'] for n in nodes])
    dists = np.linalg.norm(centers-center, axis=1)
    best, best_score = None, -1.
    for i in np.flatnonzero(dists < 1.8):
        if int(i) in occupied:
            continue
        n = nodes[i]
        same = label in n['votes']
        size = min(np.linalg.norm(hi-lo), np.linalg.norm(n['hi']-n['lo']))
        gate = min(.85, .22+.25*size)
        inter = np.maximum(0, np.minimum(hi+.08,n['hi']+.08)-np.maximum(lo-.08,n['lo']-.08))
        vol = min(np.prod(hi-lo+.16),np.prod(n['hi']-n['lo']+.16))
        overlap = np.prod(inter)/max(vol,1e-8)
        if (same and dists[i] < gate and overlap > .05) or (overlap > .60 and dists[i] < gate*.65):
            score = overlap + .25*same - .25*dists[i]/gate
            if score > best_score:
                best, best_score = int(i), score
    return best
