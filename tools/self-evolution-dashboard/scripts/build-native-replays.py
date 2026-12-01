"""Create explicitly labelled observation-frame MP4s from completed native receipts.

No simulator, model, task-table or score mutation. Single frames remain images.
"""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def build(root):
    root = Path(root).resolve()
    output = root / 'reports' / 'media'
    output.mkdir(parents=True, exist_ok=True)
    items = []
    for receipt in sorted((root / 'attempts').glob('*/**/native-evidence/receipt.private.json')):
        value = json.loads(receipt.read_text())
        if not value.get('finished_at'):
            continue
        trial_path = receipt.parent.parent / 'trial.private.json'
        trial = json.loads(trial_path.read_text()) if trial_path.exists() else {}
        if trial.get('split') == 'holdout':
            continue
        frames = sorted(receipt.parent.glob('[0-9]*-rgb.png'), key=lambda p: int(p.name.split('-')[0]))
        if len(frames) < 2:
            continue
        records = []
        trace = receipt.parent / 'body-trace.private.jsonl'
        if trace.is_file():
            records = [json.loads(line) for line in trace.read_text().splitlines() if line.strip()]
        by_sequence = {r.get('observation_sequence'): r for r in records if r.get('observation_sequence') is not None}
        provenance = [{'sequence': int(p.name.split('-')[0]), 'file': str(p), 'sha256': sha(p),
                       'elapsed_seconds': by_sequence.get(int(p.name.split('-')[0]), {}).get('elapsed_seconds')}
                      for p in frames]
        key = hashlib.sha256((str(receipt) + json.dumps([f['sha256'] for f in provenance])).encode()).hexdigest()[:24]
        target = output / ('observations-' + key + '.mp4')
        if not target.exists():
            with tempfile.TemporaryDirectory(prefix='dashboard-replay-') as temporary:
                directory = Path(temporary)
                for index, frame in enumerate(frames):
                    (directory / f'{index:05d}.png').symlink_to(frame)
                subprocess.run(['ffmpeg', '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
                    '-framerate', '2', '-i', str(directory / '%05d.png'),
                    '-vf', 'scale=640:480:force_original_aspect_ratio=decrease,pad=640:480:(ow-iw)/2:(oh-ih)/2,setsar=1',
                    '-c:v', 'libx264', '-threads', '2', '-pix_fmt', 'yuv420p', '-r', '12', '-movflags', '+faststart', str(target)],
                    check=True, timeout=60)
        probe = json.loads(subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration:stream=codec_name',
            '-of', 'json', str(target)], capture_output=True, text=True, check=True).stdout)
        attempt = receipt.relative_to(root / 'attempts').parts[0]
        body = value.get('body_receipt', {})
        times = [f['elapsed_seconds'] for f in provenance if isinstance(f['elapsed_seconds'], (int, float))]
        manifest = target.with_suffix('.source.json')
        manifest.write_text(json.dumps({'receipt': str(receipt), 'receipt_sha256': sha(receipt), 'frames': provenance,
            'recording_kind': 'observation_frame_timelapse', 'constant_frame_hold_seconds': 0.5,
            'no_motion_interpolation': True}, indent=2) + '\n')
        items.append({'media_id': key, 'file_path': str(target), 'type': 'video',
            'label': value.get('suite', 'navigation') + ' · ' + value.get('candidate_id', '') + ' · 观测帧回放',
            'candidate_id': value.get('candidate_id'), 'model': value.get('model'),
            'scope': value.get('suite', '') + '/' + value.get('model', ''),
            'episode_id': value.get('unit_id'), 'attempt_id': attempt, 'task_id': attempt.rsplit('-', 1)[0], 'split': trial.get('split'),
            'recording_kind': 'observation_frame_timelapse', 'source_frame_count': len(frames),
            'duration_seconds': float(probe['format']['duration']), 'source_time_range': [min(times), max(times)] if times else None,
            'task_success': body.get('metrics', {}).get('success'), 'scored': value.get('scored'),
            'outcome': value.get('status'), 'source_evidence': {'receipt_path': str(receipt), 'receipt_sha256': sha(receipt),
                'source_frame_manifest': str(manifest), 'source_started_at': value.get('started_at'),
                'source_finished_at': value.get('finished_at')},
            'limitations': ['按每张观测0.5秒合成，无帧间运动插值；播放速度不代表真实时间，非连续录像。']})
    path = root / 'reports/dashboard-replay-index.json'
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps({'media': items}, ensure_ascii=False, indent=2) + '\n')
    tmp.replace(path)
    return {'index': str(path), 'videos': len(items), 'source_frames': sum(i['source_frame_count'] for i in items)}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True)
    print(json.dumps(build(parser.parse_args().root)))
