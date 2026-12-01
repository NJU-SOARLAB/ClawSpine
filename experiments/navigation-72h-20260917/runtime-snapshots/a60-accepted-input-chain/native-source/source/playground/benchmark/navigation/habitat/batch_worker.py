"""Run a deterministic shard in an already registered, bounded md-ak job.

Every row remains in the private batch ledger. Missing runtime bindings, G1
slots, interrupted attempts and rows beyond the deadline are never discarded.
This process does not submit jobs or select/retry an outcome.
"""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import signal
import subprocess
import time

from baseline_batch import DEADLINE, digest, read_bound, verify_trial_config


def atomic(path, value):
    atomic_bytes(path, (json.dumps(value, indent=2) + '\n').encode())


def atomic_bytes(path, content):
    temporary = path.with_suffix(path.suffix + f'.{os.getpid()}.tmp')
    with temporary.open('wb') as stream:
        os.fchmod(stream.fileno(), 0o600)
        stream.write(content); stream.flush(); os.fsync(stream.fileno())
    temporary.replace(path)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def persist_trial(trial, destination):
    """Copy only outer-owned compact facts; never traverse actor files or links."""
    if not trial.is_dir() or trial.is_symlink():
        return
    destination.mkdir(mode=0o700, parents=True, exist_ok=True)
    names = ['receipt.private.json', 'generation-wire.private.json', 'generation-rejections.private.json', 'acquisition-validation.private.json', 'acquisition-check-command.private.json', 'native-follow.private.json',
             'instance/body-trace.private.jsonl', 'instance/memory-private/provider_usage.jsonl',
             'instance/memory-private/gateway-queries.jsonl', 'instance/memory-private/gateway-ingest.jsonl']
    for name in names:
        source = trial / name
        if any(p.is_symlink() for p in (source, *source.parents) if p == trial or trial in p.parents):
            continue
        if not source.is_file():
            continue
        target = destination / ('body-trace.private.jsonl' if name == 'instance/body-trace.private.jsonl' else name)
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        content = source.read_bytes()
        # Running append-only journals may end in an unfinished write. Publish
        # complete lines; the following checkpoint includes the finished line.
        if source.suffix == '.jsonl' and content and not content.endswith(b'\n'):
            content = content[:content.rfind(b'\n') + 1]
        atomic_bytes(target, content)


def checkpoint(ledger, state, persistent=None, trial=None):
    if persistent is not None and trial is not None:
        persist_trial(trial, persistent / trial.name)
    atomic(ledger, state)
    if persistent is not None:
        durable = {**state, 'rows': [dict(row) for row in state['rows']]}
        for row in durable['rows']:
            if row.get('receipt_path'):
                row['receipt_path'] = str(persistent / row['trial_id'] / 'receipt.private.json')
        atomic(persistent / 'shard.private.json', durable)


def shard_rows(batch, index, count):
    # Logical partitions are independent of the scheduler's GPU concurrency cap.
    if not 1 <= count <= 228 or not 0 <= index < count:
        raise ValueError('INVALID_SHARD')
    if batch.get('planned') != 228 or len(batch['rows']) != 228 or len({r['trial_id'] for r in batch['rows']}) != 228:
        raise ValueError('B0_DENOMINATOR_MUST_BE_228')
    if batch.get('sha256') != digest({k: v for k, v in batch.items() if k != 'sha256'}):
        raise ValueError('BATCH_CHANGED')
    # Pair entries remain adjacent in source order; deterministic sharding only.
    return [row for i, row in enumerate(batch['rows']) if i % count == index]


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--batch', required=True)
    p.add_argument('--output', required=True)
    p.add_argument('--persistent-output', help='New private NAS directory for this logical shard')
    p.add_argument('--node', required=True)
    p.add_argument('--shard-index', type=int, default=0)
    p.add_argument('--shard-count', type=int, default=1)
    args = p.parse_args()
    if not os.environ.get('NAVIGATION_SCHEDULER_JOB_ID'):
        raise ValueError('SCHEDULED_WORKER_REQUIRED')
    job_end = datetime.fromisoformat(os.environ['NAVIGATION_JOB_DEADLINE']).timestamp()
    if job_end > datetime.fromisoformat(DEADLINE).timestamp():
        raise ValueError('JOB_EXCEEDS_IMMUTABLE_DEADLINE')
    os.umask(0o077)
    batch = json.loads(Path(args.batch).read_text())
    selected = shard_rows(batch, args.shard_index, args.shard_count)
    out = Path(args.output); out.mkdir(mode=0o700, parents=True, exist_ok=False)
    persistent = Path(args.persistent_output) if args.persistent_output else None
    if persistent is not None:
        persistent.mkdir(mode=0o700, parents=True, exist_ok=False)
    state = {'schema': 'navigation.native-batch-shard.v1', 'batch_sha256': batch['sha256'],
             'job_id': os.environ['NAVIGATION_SCHEDULER_JOB_ID'], 'planned_full_batch': 228,
             'shard_index': args.shard_index, 'shard_count': args.shard_count,
             'rows': [{'trial_id': r['trial_id'], 'status': 'not-run', 'reason': r.get('reason')} for r in selected]}
    stop_requested = False
    child = None
    def stop(_number, _frame):
        nonlocal stop_requested
        stop_requested = True
        if child is not None and child.poll() is None:
            os.killpg(child.pid, signal.SIGTERM)
    signal.signal(signal.SIGTERM, stop); signal.signal(signal.SIGINT, stop)
    ledger = out / 'shard.private.json'
    checkpoint(ledger, state, persistent)
    for row, status in zip(selected, state['rows']):
        if row['suite'] == 'g1_sonic' or not row.get('configuration'):
            continue
        required = row['wall_seconds'] + 170  # Native lifecycle plus bounded escalation margin.
        if stop_requested or time.time() + required > job_end:
            status['reason'] = 'OUTER_STOP' if stop_requested else 'INSUFFICIENT_JOB_TIME'
            checkpoint(ledger, state, persistent)
            continue
        config = read_bound(row['configuration'])
        if any(config[k] != row[k] for k in ('trial_id', 'model', 'unit_id', 'candidate_id', 'attempt')):
            raise ValueError('BATCH_TRIAL_IDENTITY_CHANGED')
        status.update(status='starting', started_at=datetime.now(timezone.utc).isoformat())
        checkpoint(ledger, state, persistent)
        trial_out = out / row['trial_id']
        try:
            verify_trial_config(row['configuration']['path'])
            with (out / (row['trial_id'] + '.worker.private.log')).open('x') as log:
                child = subprocess.Popen([args.node, str(Path(__file__).with_name('native-trial.mjs')),
                                          row['configuration']['path'], str(trial_out)],
                                         stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
                try:
                    until = time.monotonic() + required
                    while True:
                        remaining = until - time.monotonic()
                        if remaining <= 0:
                            raise subprocess.TimeoutExpired(child.args, required)
                        try:
                            child.wait(timeout=min(30, remaining))
                            break
                        except subprocess.TimeoutExpired:
                            if time.monotonic() >= until:
                                raise
                            checkpoint(ledger, state, persistent, trial_out)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGTERM)
                    try:
                        child.wait(timeout=15)
                    except subprocess.TimeoutExpired:
                        os.killpg(child.pid, signal.SIGKILL); child.wait(timeout=5)
                status['process_exit'] = child.returncode
            receipt = trial_out / 'receipt.private.json'
            result = json.loads(receipt.read_text()) if receipt.exists() else {}
            status['status'] = result.get('status', 'infra_failure') if result.get('finished_at') else 'infra_failure'
            status['receipt_path'] = str(receipt) if receipt.exists() else None
            if not result.get('finished_at'):
                status['reason'] = 'WORKER_DID_NOT_FINALIZE'
        except Exception as error:
            status['status'] = 'infra_failure'
            status['reason'] = str(error) if str(error).isupper() and len(str(error)) < 120 else type(error).__name__
        finally:
            if child is not None and child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL); child.wait(timeout=5)
            child = None
            status['ended_at'] = datetime.now(timezone.utc).isoformat()
            checkpoint(ledger, state, persistent, trial_out)
    print(json.dumps({'planned_full_batch': 228, 'shard_slots': len(selected),
                      'attempted': sum(r['status'] != 'not-run' for r in state['rows']),
                      'not_run': sum(r['status'] == 'not-run' for r in state['rows']), 'scored': batch['scored']}))


if __name__ == '__main__':
    main()
