"""One scheduled process per exact instance model; real detector and clouds."""
from pathlib import Path
import argparse
import contextlib
import hashlib
import importlib.metadata
import io
import json
import os
import sys
import time

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / 'src/ClawSpine/playground/benchmark/navigation/habitat'))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--frames', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--model', choices=['qwen3.8-flash', 'deepseek-v4.1-flash'], required=True)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=False, mode=0o700)
    receipt = dict(schema='navigation.memory-runtime-admission.v1', instance_model=args.model,
                   scored=False, native_dsh=False, passed=False, started_at_unix=time.time(),
                   purpose='real RGBD estimated-pose canonical-YOLO prefix snapshots and cloud binding')
    memory = None
    try:
        import cv2
        import numpy as np
        import torch
        from PIL import Image
        from odometry import RGBDLocalOdometry
        from sidecar import MemorySidecar
        from providers import EMBED_MODEL
        # The scheduler injects paths, never credential bytes in YAML or command lines.
        os.environ['BAILIAN_TOKEN_KEY'] = Path(os.environ['TOKEN_KEY_FILE']).read_text().strip()
        receipt['runtime'] = dict(python=sys.version.split()[0], opencv=cv2.__version__, torch=torch.__version__,
                                 ultralytics=importlib.metadata.version('ultralytics'),
                                 gpu=torch.cuda.get_device_name(0), cuda=torch.version.cuda)
        assert receipt['runtime']['ultralytics'] == '8.4.54', 'UNPINNED_ULTRALYTICS'
        memory = MemorySidecar()
        memory.init(instance_id='memory-admission-' + args.model, episode_id='memory-development-sentinel',
                    instance_model=args.model, state_dir=args.output / 'episode', max_observations=2)
        memory.provider.deadline = time.monotonic() + 240
        fixture = json.loads(args.frames.read_text()); assert fixture['released'] and len(fixture['frames']) == 2
        odometry = RGBDLocalOdometry(); receipts = []
        first_bytes = None
        for index, frame in enumerate(fixture['frames']):
            rgb_path, depth_path = args.frames.parent / frame['rgb'], args.frames.parent / frame['depth']
            for name, digest in frame['sha256'].items():
                assert hashlib.sha256((args.frames.parent / name).read_bytes()).hexdigest() == digest
            pose = odometry.update(np.asarray(Image.open(rgb_path).convert('RGB')), np.load(depth_path),
                                   frame['intrinsics'], observation_id=frame['observation_id'],
                                   timestamp_seconds=frame['timestamp_seconds'], depth_intrinsics=frame['depth_intrinsics'])
            receipts.append(pose)
            assert pose['tracking_status'] in ['initialized', 'tracked'], 'RGBD_TRACKING_FAILED'
            memory.observe(rgb_path=str(rgb_path), depth_path=str(depth_path), depth_unit='meters',
                           camera_to_world=pose['camera_to_world'], intrinsics=frame['intrinsics'],
                           depth_intrinsics=frame['depth_intrinsics'], timestamp_seconds=frame['timestamp_seconds'],
                           observation_id=frame['observation_id'], pose_source=pose['source'], pose_quality=pose['quality'])
            memory.flush()
            package = Path(memory.snapshots[-1]['package_dir'])
            if index == 0:
                first_package = package
                first_bytes = (package / 'memory/atlas.json').read_bytes()
            else:
                assert first_bytes == (first_package / 'memory/atlas.json').read_bytes(), 'PREFIX_MUTATED'
        detector = memory.provider.detector
        assert detector is not None, 'CANONICAL_DETECTOR_NOT_USED'
        receipt['detector'] = detector.receipt.to_json()
        assert receipt['detector']['details']['checkpoint_sha256'] == 'bf39e17c356f4b73977aa978bbdf6d19d0830e6bff46727d2d1f260414e41e0f'
        detector_results = list(detector.cache.values())
        receipt['detector_inference_frames'] = len(detector_results)
        receipt['detector_detections'] = sum(len(result.boxes) for results in detector_results for result in results)
        receipt['detector_masks'] = sum(0 if result.masks is None else len(result.masks) for results in detector_results for result in results)
        assert receipt['detector_inference_frames'] == 2, 'DETECTOR_FRAME_DENOMINATOR'
        query = memory.query(tool='search_views', arguments={'query': 'the observed room', 'limit': 2})
        assert query['snapshot_version'] == 2 and query['images'], 'MEMORY_QUERY_IMAGE_MISSING'
        assert all(Path(item['path']).is_file() for item in query['images'])
        old = memory.query(tool='search_views', arguments={'query': 'the observed room', 'before_seconds': 0})
        assert old['snapshot_version'] == 1, 'PREFIX_CAUSALITY_FAILED'
        usage = [json.loads(line) for line in memory.provider.ledger.read_text().splitlines()]
        assert all(row['configured_model'] in [args.model, EMBED_MODEL] for row in usage), 'MODEL_BINDING_VIOLATION'
        assert any(row['configured_model'] == args.model and row.get('response_model') == args.model for row in usage), 'NO_ACTUAL_INSTANCE_GENERATION'
        receipt.update(passed=True, observation_count=len(memory.observations), snapshots=len(memory.snapshots),
                       query_image_count=len(query['images']), prefix_immutable=True, past_query_snapshot=old['snapshot_version'],
                       odometry=receipts, provider_requests=len(usage),
                       usage_ledger=str(memory.provider.ledger), known_token_total=sum((row.get('usage') or {}).get('total_tokens', 0) for row in usage),
                       requests_with_unknown_usage=sum(row.get('usage') is None for row in usage))
    except Exception as error:
        # Detailed diagnosis remains private; stdout is always compact and redacted.
        receipt.update(error_type=type(error).__name__, error=str(error)[:400])
    finally:
        if memory is not None:
            memory.close()
        receipt['finished_at_unix'] = time.time()
        (args.output / 'receipt.json').write_text(json.dumps(receipt, indent=2, allow_nan=False) + '\n')
    print(json.dumps({key: receipt[key] for key in ['instance_model', 'passed', 'scored', 'native_dsh']}))
    return 0 if receipt['passed'] else 1


if __name__ == '__main__':
    # Ultralytics may print dependency diagnostics; preserve only in scoped logs.
    raise SystemExit(main())
