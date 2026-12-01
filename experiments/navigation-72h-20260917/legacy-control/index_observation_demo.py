#!/usr/bin/env python3
"""Index one real unscored admission observation sequence; no model/sim calls."""
import hashlib
import json
import os
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = 'control/habitat/integrated/readback-a7/qwen3_8-flash'


def sha(data):
    return hashlib.sha256(data).hexdigest()


def atomic_if_changed(path, value):
    data = json.dumps(value, ensure_ascii=False, indent=2) + '\n'
    if path.exists() and path.read_text() == data:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + '.tmp-' + str(os.getpid()))
    tmp.write_text(data)
    tmp.chmod(0o600)
    tmp.replace(path)


def build(root=ROOT):
    root = Path(root).resolve()
    source = root / SOURCE
    receipt_bytes = (source / 'receipt.json').read_bytes()
    receipt = json.loads(receipt_bytes)
    if receipt.get('scored') is not False or receipt.get('purpose') != 'jailed-native-live-RGBD-estimated-pose-memory-image-stop-admission':
        raise ValueError('Only the explicitly unscored public admission probe is approved')
    if receipt.get('model') != 'qwen3.8-flash' or receipt.get('body_receipt', {}).get('admitted') is not True:
        raise ValueError('Source admission/model binding mismatch')
    observations = [json.loads(x) for x in (source / 'memory-private/observations.jsonl').read_text().splitlines()]
    frames = []
    for observation in observations:
        stem = observation['frame_stem']
        if not isinstance(stem, str) or len(stem) != 6 or not stem.isdecimal():
            raise ValueError('Invalid observation frame identity')
        frame = source / 'memory-private/observed/rgb' / (stem + '.png')
        if frame.is_symlink() or not frame.is_file() or frame.resolve() != frame:
            raise ValueError('Observation frame unavailable')
        frames.append({'path': frame, 'sha256': sha(frame.read_bytes()), 'time_seconds': observation['time_seconds']})
    if len(frames) != 3 or [f['time_seconds'] for f in frames] != sorted(f['time_seconds'] for f in frames):
        raise ValueError('Unexpected admission frame sequence')
    identity = sha(json.dumps({'receipt_sha256': sha(receipt_bytes), 'frames': [{k:v for k,v in f.items() if k != 'path'} for f in frames], 'render_version': 1}, sort_keys=True).encode())[:20]
    media_id = 'admission-observation-' + identity
    media_dir = root / 'results/media'
    media_dir.mkdir(parents=True, exist_ok=True)
    output = media_dir / (media_id + '.mp4')
    if not output.exists():
        with tempfile.TemporaryDirectory(prefix='observation-demo-', dir=media_dir) as temp:
            temp = Path(temp)
            for index, frame in enumerate(frames):
                caption = temp / ('caption-' + str(index) + '.txt')
                caption.write_text('OBSERVATION-FRAME TIMELAPSE | admission only | unscored\n'
                                   'Sample %d/3 | source elapsed %.3fs\nNo continuous recording; no task-success claim' % (index + 1, frame['time_seconds']))
                subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-threads', '1', '-loop', '1', '-i', str(frame['path']),
                                '-vf', 'scale=768:768:flags=neighbor,pad=768:864:0:0:black,drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf:textfile=' + str(caption) + ':x=12:y=782:fontsize=18:fontcolor=white:line_spacing=6',
                                '-t', '2', '-r', '10', '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-y', str(temp / (str(index) + '.mp4'))], check=True)
            listing = temp / 'concat.txt'
            listing.write_text(''.join("file '%s.mp4'\n" % index for index in range(3)))
            staged = temp / output.name
            subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '1', '-i', str(listing), '-c', 'copy', '-movflags', '+faststart', '-y', str(staged)], check=True)
            staged.chmod(0o600)
            staged.replace(output)
    limitations = ['仅 3 张真实观察 RGB 帧，按源相对时间排序，每帧展示 2 秒；不是连续视频。',
                   '此记录来自未计分准入探针（TURN_LEFT → STOP），不属于 18 次开发任务或 228 个正式基线单元。',
                   '不表示导航成功；真实任务的连续录像尚未回收。']
    payload = {'media_id': media_id, 'title': '准入探针 · 真实观察帧时序（非连续录像）', 'outcome': '准入探针 stopped · 任务成功未知',
               'duration_seconds': 6, 'original_duration_seconds': None, 'playback_speed': None, 'edited': True,
               'source_time_range': [frames[0]['time_seconds'], frames[-1]['time_seconds']],
               'source_time_basis': 'seconds_since_first_observation', 'recording_kind': 'observation_frame_timelapse',
               'source_frame_count': len(frames), 'cohort': 'admission_probe', 'scored': False, 'task_success': None,
               'limitations': limitations,
               'source_evidence': {'receipt_path': SOURCE + '/receipt.json', 'receipt_sha256': sha(receipt_bytes),
                                   'frame_sha256': [f['sha256'] for f in frames], 'source_started_at': receipt['started_at'],
                                   'source_finished_at': receipt['finished_at'], 'prompt_sha256': receipt['prompt_sha256']}}
    manifest_path = media_dir / 'manifest.json'
    manifest = json.loads(manifest_path.read_text()) if manifest_path.exists() else []
    if not isinstance(manifest, list):
        raise ValueError('Unsupported media manifest schema')
    item = {'media_id': media_id, 'file': output.name, 'sha256': sha(output.read_bytes()), 'bytes': output.stat().st_size,
            'split': 'dev', 'cohort': 'admission_probe', 'recording_kind': 'observation_frame_timelapse'}
    existing = next((m for m in manifest if m.get('media_id') == media_id), None)
    if existing and existing != item:
        raise ValueError('Published media identity mismatch')
    if not existing:
        manifest.append(item)
    atomic_if_changed(manifest_path, manifest)
    event = {'event_id': media_id, 'source_id': 'admission-observation-media-v1', 'source_seq': 1,
             'run_id': json.loads((root / 'run.json').read_text())['run_id'], 'type': 'demo',
             'occurred_at': receipt['finished_at'], 'model': receipt['model'], 'candidate_id': None,
             'attempt_id': receipt['body_receipt']['unit_id'], 'split': 'dev', 'payload': payload}
    event_file = root / 'results/events/admission-observation-media-v1.jsonl'
    encoded = json.dumps(event, ensure_ascii=False, sort_keys=True) + '\n'
    if event_file.exists() and event_file.read_text() != encoded:
        raise ValueError('Previously indexed media facts changed')
    if not event_file.exists():
        event_file.write_text(encoded)
        event_file.chmod(0o600)
    status = {'schema_version': 1, 'generator_version': 'observation-media-1.0.0', 'status': 'partial_observation_evidence',
              'original_video_count': 0, 'indexed_count': len(manifest), 'continuous_recording_count': 0,
              'gaps': [{'scope': 'formal_baseline', 'status': 'recording_not_recovered', 'detail': '正式基线尚无本地可播放录像；不将准入观察帧计作正式任务 Demo。'},
                       {'scope': 'development_authoring', 'status': 'recording_not_recovered', 'detail': '18 次开发任务回执已接入，未发现其原始 MP4/WebM 或对应本地观察帧。'}],
              'next_existing_recording_hook': {'path': 'control/habitat/local-b0-v1/small/plugin.mjs', 'line': 83,
                  'hook': 'attachments.saveImage(observation-N.png)',
                  'next_action': '随既有试验回执回收模型观察 RGB 与相对时间戳，再追加只读媒体索引；无需新增 GPU 任务。'},
              'holdout_policy': 'No holdout scores, answers, frames or media are published before reveal.'}
    atomic_if_changed(media_dir / 'status.json', status)
    return {'media_id': media_id, 'duration_seconds': 6, 'source_frame_count': 3, 'status': status['status'], 'output': str(output.relative_to(root))}


if __name__ == '__main__':
    print(json.dumps(build(), ensure_ascii=False))
