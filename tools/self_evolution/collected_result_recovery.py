"""Explicit recovery of a released evaluation's collected result; no execution."""
import hashlib
import json
from pathlib import Path
import time

from .store import dump, epoch
from .worker import _atomic_json, MAX_RESULT_BYTES, _read_result_bytes


def require_owner(store, turn_id, session_id):
    turn = store.task(turn_id)
    if not turn or turn['kind'] != 'controller' or turn['state'] != 'running' or not session_id:
        raise ValueError('Recovery requires the current running owner turn')
    if store.meta('native_controller', {}).get('active_turn_task_id') != turn_id:
        raise ValueError('Recovery turn is not the active owner')
    row = store.db.execute('SELECT process FROM attempts WHERE task_id=? AND number=?',
                           (turn_id, turn['attempts'])).fetchone()
    process = json.loads(row['process'] or '{}') if row else {}
    if process.get('session_id') != session_id or process.get('provider') != 'krill':
        raise ValueError('Recovery session differs from the observed owner process')
    config = json.loads((store.root / 'evolution.json').read_text())
    if store.meta('status') in {'paused', 'stopped', 'finished', 'completed', 'cancelled'} or (
            config.get('deadline') is not None and time.time() >= epoch(config['deadline'])):
        raise ValueError('Inactive or expired runs cannot recover results')


def record_result(store, task_id, attempt_id, turn_id, session_id, result_path):
    with store.transaction():
        require_owner(store, turn_id, session_id)
        path = Path(result_path).resolve()
        if not path.is_relative_to(store.root) or not path.is_file():
            raise ValueError('Recovered result must be saved inside this run')
        content = _read_result_bytes(path)
        digest = hashlib.sha256(content).hexdigest()
        prior = store.meta('collected_result_recovery:' + task_id)
        if prior:
            if prior['source_attempt'] != attempt_id or prior['result_sha256'] != digest:
                raise ValueError('Different recovery result already recorded')
            return prior
        task = store.task(task_id)
        if not task or task['kind'] != 'evaluate' or task['state'] != 'unavailable' or task['spec'].get('kind') != 'mdak':
            raise ValueError('Only an unavailable remote evaluation can recover a collected result')
        failure = task.get('failure') or {}
        recoverable = failure.get('code') == 'RESULT_COLLECTION_FAILED' or (
            failure.get('code') == 'MISSING_OR_INVALID_REMOTE_RESULT' and
            failure.get('message') in {'worker result exceeds 2 MiB', f'result file exceeds {MAX_RESULT_BYTES // (1024 * 1024)} MiB'})
        if not recoverable:
            raise ValueError('Only a transport collection or oversized worker receipt may be recovered')
        if store.meta('algorithm_decision:' + task['candidate_id'], {}).get('disposition') in {'rejected', 'superseded'}:
            raise ValueError('A closed algorithm version cannot be recovered')
        attempt = store.db.execute('SELECT * FROM attempts WHERE id=? AND task_id=?', (attempt_id, task_id)).fetchone()
        if not attempt or attempt['ended_at'] is None or attempt['number'] != task['attempts']:
            raise ValueError('The current source attempt must already be finished')
        original = json.loads(attempt['result'] or '{}')
        if (original.get('failure') or {}) != failure:
            raise ValueError('Source attempt must retain the original transport failure')
        directory = store.root / 'attempts' / attempt_id
        journal_path = directory / 'scheduler.json'
        journal = json.loads(journal_path.read_text())
        scheduler = original.get('scheduler', {})
        if (not journal.get('job_id') or not journal.get('run_id') or scheduler.get('job_id') != journal['job_id']
                or scheduler.get('run_id') != journal['run_id'] or journal.get('state') != 'SUCCEEDED'
                or scheduler.get('state') != 'SUCCEEDED' or original.get('release', {}).get('scheduler_released') is not True):
            raise ValueError('Exact terminal remote job and release are required')
        from .worker import _validate_result
        try:body = _validate_result(json.loads(content))
        except RecursionError:raise ValueError('result JSON nesting exceeds parser capacity') from None
        if body.get('scheduler') and any(body['scheduler'].get(key) != journal[key] for key in ('job_id','run_id')):
            raise ValueError('Recovered result names another remote job')
        if body.get('outcome') not in {'completed', 'task_failure'} or (
                body.get('release', {}).get('adapter_closed') is not True or
                body.get('release', {}).get('native_processes_released') is not True):
            raise ValueError('Recovered body must be complete with native release')
        store._validate_result(task, body)
        batch = json.loads((directory / 'batch.json').read_text())
        binding = task['spec'].get('algorithm_binding') or batch.get('algorithm_binding')
        if not binding or binding.get('candidate_id') != task['candidate_id'] or binding.get('scope') != task['scope']:
            raise ValueError('Original batch lacks a matching frozen algorithm binding')
        expected = {unit['episode_id'] for unit in task['spec']['units']}
        measured = {row['episode_id']: row for row in body.get('evaluations', [])}
        seen = set()
        for episode in body.get('episodes', []):
            native = episode.get('artifacts', {}).get('native', {})
            if native.get('candidate_manifest', {}).get('sha256') != binding.get('artifact_sha256'):
                raise ValueError('Recovered native algorithm hash differs from the frozen batch')
            for item in episode.get('evaluations', []):
                if item.get('episode_id') not in expected or item.get('episode_id') in seen or (
                        item.get('model') != task['spec'].get('model') or item.get('split') != task['spec'].get('split', 'dev')):
                    raise ValueError('Recovered native episode binding differs from dispatched units')
                seen.add(item['episode_id'])
                if item != measured.get(item['episode_id']):
                    raise ValueError('Recovered aggregate differs from the native episode measurement')
        if seen != expected:
            raise ValueError('Recovered native episodes do not cover the dispatched units')
        now = time.time()
        for item in body.get('evaluations', []):
            key = (attempt_id, task['candidate_id'], task['scope'], item['model'], item['split'], item['episode_id'])
            existing = store.db.execute('SELECT valid,success,metrics,failure FROM evaluations WHERE attempt_id=? AND candidate_id=? AND scope=? AND model=? AND split=? AND episode_id=?', key).fetchone()
            recorded = (int(item['valid']), int(item['success']) if item.get('success') is not None else None,
                        dump(item.get('metrics', {})), dump(item.get('failure')) if item.get('failure') else None)
            if existing and tuple(existing) != recorded:
                raise ValueError('Recovered result conflicts with a recorded measurement')
            store.db.execute('INSERT OR IGNORE INTO evaluations(task_id,attempt_id,candidate_id,scope,model,split,episode_id,valid,success,metrics,failure,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
                             (task_id, *key, *recorded, now))
        for i, item in enumerate(body.get('usage', [])):
            uid = attempt_id + ':' + str(item.get('id', i))
            store.db.execute('INSERT OR IGNORE INTO usage VALUES(?,?,?,?,?,?,?,?)',
                (uid, attempt_id, item.get('provider', 'unknown'), item.get('model', 'unknown'), item.get('input_tokens'),
                 item.get('output_tokens'), item.get('cached_input_tokens'), item.get('cost_cny')))
            metadata = {k: item[k] for k in ['request_id', 'started_at', 'ended_at', 'session_id', 'purpose',
                'http_status', 'cancellation_reason', 'usage_known', 'source', 'credential_key_id'] if k in item}
            if metadata:store.db.execute('INSERT OR IGNORE INTO usage_metadata VALUES(?,?)', (uid, dump(metadata)))
        receipt = {'task_id': task_id, 'source_attempt': attempt_id, 'owner_turn': turn_id,
                   'result_path': str(path), 'result_sha256': digest, 'job_id': journal['job_id'],
                   'run_id': journal['run_id'], 'source_result_sha256': hashlib.sha256(attempt['result'].encode()).hexdigest(),
                   'source_journal_sha256': hashlib.sha256(journal_path.read_bytes()).hexdigest(),
                   'algorithm_binding_sha256': hashlib.sha256(dump(binding).encode()).hexdigest(),
                   'body_reexecuted': False, 'evaluations': len(body['evaluations']), 'usage_rows': len(body.get('usage', [])),
                   'loaded_module': str(Path(__file__).resolve()),
                   'loaded_module_sha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}
        result = {**body, 'scheduler': scheduler, 'release': {**body['release'], 'scheduler_released': True},
                  'first_error': original.get('first_error') or original.get('failure'), 'collection_recovery': receipt}
        state = 'unavailable' if any(not e['valid'] for e in body['evaluations']) else 'done'
        failure = body.get('failure')
        if state == 'unavailable':
            failure = failure or {'code': 'INVALID_EPISODE', 'message': 'Recovered body contains invalid measurements', 'retryable': False}
            result.update(outcome='infra_error', failure=failure)
        receipt['state'] = state
        recovery_file = store.root / 'result-recoveries' / task_id / digest[:20] / 'execution.json'
        receipt['recovery_file'] = str(recovery_file)
        _atomic_json(recovery_file, result)
        store.event('collected_result_recovered', task_id, previous_result=task['result'], previous_failure=task['failure'], recovery=receipt)
        store.db.execute('UPDATE tasks SET state=?,result=?,failure=?,updated_at=? WHERE id=?',
                         (state, dump(result), dump(failure) if failure else None, now, task_id))
        store.set_meta('collected_result_recovery:' + task_id, receipt)
        store.event('native_wake', reason='Saved remote evaluation collected', task_id=task_id)
        return receipt
