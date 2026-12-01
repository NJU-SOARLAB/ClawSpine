"""Sparse view-specific appearance descriptors from retained observations."""
import numpy as np
from PIL import Image


def alternate_observation(node, frames):
    primary = next(o for o in node['observations'] if o['frame_id'] == node['best_frame'])
    box = np.asarray(primary['box_xyxy_normalized'])
    area = np.prod(box[2:] - box[:2])
    center = np.asarray(node['center'])
    ray = np.asarray(frames[node['best_frame']]['camera_position']) - center
    length = np.linalg.norm(ray)
    if length < .1:
        return None
    choices = []
    for obs in node['observations']:
        if obs['frame_id'] == node['best_frame']:
            continue
        other = np.asarray(frames[obs['frame_id']]['camera_position']) - center
        distance = np.linalg.norm(other)
        if distance < .1:
            continue
        cosine = float(np.clip(ray @ other / (length * distance), -1, 1))
        box = np.asarray(obs['box_xyxy_normalized'])
        projected_area = float(np.prod(box[2:] - box[:2]))
        if cosine > np.cos(np.pi / 6) or projected_area < .35 * area:
            continue
        quality = np.sqrt(projected_area) * np.sqrt(max(0, 1 - cosine))
        choices.append((quality, obs, float(np.degrees(np.arccos(cosine)))))
    return max(choices, key=lambda x: x[0]) if choices else None


def build_alternates(nodes, frames, out, embedder, timer):
    start = timer.snapshot()['method_compute_seconds']
    with timer.phase('method_compute'):
        fs = {f['id']: f for f in frames}
        selected = [(n, alternate_observation(n, fs)) for n in nodes]
        selected = [(n, choice) for n, choice in selected if choice is not None]
    vectors = []
    for start_index in range(0, len(selected), 24):
        batch = []
        for node, (_, obs, angle) in selected[start_index:start_index + 24]:
            with timer.phase('input_io'):
                with Image.open(out / fs[obs['frame_id']]['image_path']) as source:
                    rgb = source.convert('RGB')
            with timer.phase('method_compute'):
                x1, y1, x2, y2 = np.asarray(obs['box_xyxy_normalized']) * [rgb.width, rgb.height, rgb.width, rgb.height]
                margin = .1 * max(x2 - x1, y2 - y1)
                box = (max(0, int(x1 - margin)), max(0, int(y1 - margin)),
                       min(rgb.width, int(x2 + margin)), min(rgb.height, int(y2 + margin)))
                if box[2] - box[0] < 8 or box[3] - box[1] < 8:
                    continue
                crop = rgb.crop(box)
                crop.thumbnail((224, 224))
                metadata = {'frame_id': obs['frame_id'], 'time_seconds': obs['time_seconds'],
                            'image_path': f"evidence/crops/{node['id']}_alternate.jpg",
                            'source_box_xyxy_normalized': obs['box_xyxy_normalized'],
                            'view_separation_degrees': round(angle, 2)}
                batch.append((node, crop, metadata))
        if not batch:
            continue
        with timer.phase('method_compute'):
            encoded = np.asarray(embedder.encode([{'image': crop} for _, crop, _ in batch]), dtype=np.float32)
            encoded /= np.maximum(np.linalg.norm(encoded, axis=1, keepdims=True), 1e-8)
            for (node, crop, metadata), vector in zip(batch, encoded):
                metadata['embedding_index'] = len(vectors)
                node['alternate_view'] = metadata
                vectors.append(vector)
        with timer.phase('output_write'):
            for node, crop, metadata in batch:
                crop.save(out / metadata['image_path'], quality=75)
    with timer.phase('method_compute'):
        array = np.asarray(vectors, dtype=np.float32).reshape(-1, embedder.dimension)
    return array, {'resource': 'tongyi-embedding-vision-flash-2026-03-06', 'operation': 'image_embedding',
                   'planned_alternates': len(selected), 'encoded_alternates': len(array),
                   'stage_method_compute_seconds': timer.snapshot()['method_compute_seconds'] - start,
                   'source': 'package-retained scene images; geometric viewpoint and box-area selection'}
