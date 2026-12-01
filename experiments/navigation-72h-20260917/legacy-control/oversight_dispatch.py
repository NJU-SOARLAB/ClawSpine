"""Bounded overseer work queue consumed by the existing serialized supervisor."""
import fcntl
import hashlib
import json
import re
import time
import uuid
from pathlib import Path
from datetime import datetime, timezone
from contextlib import contextmanager


def now(): return datetime.now(timezone.utc).isoformat()
def read(path, default=None):
    try: return json.loads(path.read_text())
    except FileNotFoundError: return default


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + '.tmp')
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')
    temp.replace(path)


@contextmanager
def lock(root):
    folder = root / 'control/oversight'; folder.mkdir(parents=True, exist_ok=True)
    with (folder / 'actions.lock').open('a') as f:
        fcntl.flock(f, fcntl.LOCK_EX); yield


def actions(root):
    return sorted([read(p) for p in (root / 'control/oversight/actions').glob('*.json')], key=lambda x: x['created_at'])


def enqueue(root, value):
    root = Path(root)
    if value.get('task_kind') not in {'repair', 'development', 'science'}:
        raise ValueError('Only repair, development or science work can be delegated')
    for key, limit in [('title', 180), ('task', 10000), ('completion_check', 2000), ('dedupe_key', 160), ('expected_primary_review_id', 150)]:
        if not isinstance(value.get(key), str) or not 1 <= len(value[key].strip()) <= limit:
            raise ValueError('Invalid ' + key)
    if type(value.get('wall_seconds')) is not int or not 60 <= value['wall_seconds'] <= 1200:
        raise ValueError('Delegated work wall cap must be 60..1200 seconds')
    gpu = value.get('max_gpu_hours', 0)
    if isinstance(gpu, bool) or not isinstance(gpu, (int, float)) or not 0 <= gpu <= 2:
        raise ValueError('Delegated GPU allowance must be within 0..2 GPUh and the original run budget')
    run = read(root / 'run.json', {})
    if time.time() >= datetime.fromisoformat(run['deadline'].replace('Z', '+00:00')).timestamp():
        raise ValueError('Original experiment deadline reached')
    refs = []
    for name in value.get('evidence_paths', [])[:8]:
        p = (root / name).resolve(); p.relative_to(root.resolve())
        if Path(name).is_absolute() or 'private' in Path(name).parts or 'holdout' in name.lower() or not p.is_file():
            raise ValueError('Delegation requires public run-relative evidence paths')
        refs.append({'path': name, 'sha256': hashlib.sha256(p.read_bytes()).hexdigest()})
    if not refs: raise ValueError('At least one current evidence file is required')
    fingerprint = hashlib.sha256(json.dumps([value['dedupe_key'], refs], sort_keys=True).encode()).hexdigest()
    with lock(root):
        existing = actions(root)
        duplicate = next((x for x in existing if x['fingerprint'] == fingerprint), None)
        if duplicate: return duplicate
        if sum(x['status'] in {'queued', 'running'} for x in existing) >= 2:
            raise ValueError('Two outstanding delegated tasks already exist; inspect them before dispatching more')
        if sum(datetime.fromisoformat(x['created_at']).timestamp() > time.time()-1800 for x in existing) >= 4:
            raise ValueError('Half-hour delegation limit reached')
        item = {**value, 'id': 'oversight-' + uuid.uuid4().hex, 'status': 'queued', 'created_at': now(),
                'fingerprint': fingerprint, 'evidence': refs, 'source': 'independent-oversight-agent',
                'research_effort': 'xhigh' if value['task_kind'] == 'science' else None}
        save(root / 'control/oversight/actions' / (item['id'] + '.json'), item)
        return item


def next_task(root):
    with lock(root):
        for item in actions(root):
            if item['status'] != 'queued': continue
            current = read(root / 'control/active-review.json', {})
            if item['expected_primary_review_id'] != current.get('review_id'):
                item.update(status='stale', ended_at=now(), result='Primary checkpoint changed; inspect before a new dispatch')
                save(root / 'control/oversight/actions' / (item['id'] + '.json'), item)
                continue
            return item


def mark(root, item, status, **details):
    with lock(root):
        path = root / 'control/oversight/actions' / (item['id'] + '.json')
        current = read(path)
        if status == 'running' and current['status'] != 'queued': raise ValueError('Delegated task already claimed')
        current.update(status=status, **details); save(path, current); return current


def prompt(item, work):
    return f'''An independently running oversight agent delegated this bounded user-authorized task.
Read {work}/oversight-task.json for its exact evidence, scope and completion check.
Task: {item['task']}
Completion check: {item['completion_check']}
Use at most {item['wall_seconds']} seconds and at most {item['max_gpu_hours']} GPUh, within the original run deadline/global limits. Zero GPU allowance means no new native/model/embedding probes. Preserve the existing primary SID, configured provider/actor models, original failed records, frozen trials and other owners. Do not perform an unchanged retry or grant default promotion.
The overseer has dispatch authority from the user's explicit request. Fix internal recoverable issues within this scope; do not invent a new user-approval requirement from an older task's generic wording. Do not edit the oversight agent or its queue. Share progress/HANDOFF under checkpoint-write.lock. Read scoped AGENTS and current instructions.
If repairing a research handoff, preserve raw model output and its evidence; do not rerun the already-completed scientific analysis. Keep private or sealed answers out of actor context and public projections. Prefer a validated public evidence index or explicit outer-only provenance boundary to weakening all privacy checks. Confirm the repaired handoff is actually consumed, or identify its precise remaining dependency.
Return review-schema-v2 JSON with actual changed artifacts, validation and remaining work. Completing this delegated task does not complete the overall research run.
'''
