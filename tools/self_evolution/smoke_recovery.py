"""Explicit owner review of saved smoke evidence, without a new body or model call."""
import hashlib
import json
from pathlib import Path
import time
from copy import deepcopy
import shutil
import uuid

from .smoke import SmokeExecution, passed
from .store import dump, epoch
from .worker import _atomic_json


def _sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def _account_body_usage(store, attempt_id, body):
    """Recognize normal, incremental and historical live recovery identifiers."""
    recorded = []
    for i, item in enumerate(body.get('usage', [])):
        raw = str(item.get('id', i))
        ids = [attempt_id + ':' + raw, attempt_id + ':body:' + raw,
               attempt_id + ':recovered-body:' + raw]
        existing = store.db.execute('SELECT id FROM usage WHERE id IN (?,?,?)', ids).fetchone()
        identifier = existing['id'] if existing else ids[1]
        store.db.execute('INSERT OR IGNORE INTO usage VALUES(?,?,?,?,?,?,?,?)',
            (identifier, attempt_id, item.get('provider','unknown'), item.get('model','unknown'),
             item.get('input_tokens'), item.get('output_tokens'), item.get('cached_input_tokens'), item.get('cost_cny')))
        metadata = {key:item[key] for key in ('request_id','started_at','ended_at','session_id','purpose',
            'http_status','cancellation_reason','usage_known','source','credential_key_id') if key in item}
        if metadata:store.db.execute('INSERT OR IGNORE INTO usage_metadata VALUES(?,?)', (identifier,dump(metadata)))
        recorded.append(identifier)
    return recorded


def _source_attempt(store, task_id, attempt_id):
    task = store.task(task_id)
    if not task or task['kind'] != 'smoke' or task['state'] != 'unavailable' or task['spec'].get('kind') != 'mdak':
        raise ValueError('Only an unavailable remote smoke can recover its saved body')
    rows = list(store.db.execute('SELECT * FROM attempts WHERE task_id=? ORDER BY number', (task_id,)))
    source = next((row for row in rows if row['id'] == attempt_id), None)
    if not source or any(row['ended_at'] is None for row in rows):
        raise ValueError('Every attempt must have ended before collection recovery')
    old = json.loads(source['result'] or '{}')
    if any(json.loads(row['result'] or '{}').get('smoke_review', {}).get('verdict') in {'pass', 'fail'} for row in rows):
        raise ValueError('A completed review verdict cannot be replaced')
    if store.meta('smoke_recovery:' + task_id):
        raise ValueError('A saved-evidence review has already been recorded')
    if (old.get('failure') or {}).get('code') != 'RESULT_COLLECTION_FAILED':
        raise ValueError('Only a failed result collection can be recollected')
    if old.get('release', {}).get('scheduler_released') is not True:
        raise ValueError('The original job must already have confirmed release')
    return task, source, old


def _validate_recovered_files(store, task, attempt_id, recovery):
    source_dir = store.root / 'attempts' / attempt_id
    source = store.db.execute('SELECT result FROM attempts WHERE id=? AND task_id=?', (attempt_id, task['id'])).fetchone()
    if (recovery.get('source_attempt') != attempt_id or not source
            or recovery.get('source_result_sha256') != hashlib.sha256(source['result'].encode()).hexdigest()
            or recovery.get('source_journal_sha256') != _sha(source_dir / 'body/scheduler.json')):
        raise ValueError('Recovered body source binding changed')
    directory = Path(recovery['directory']).resolve()
    if not directory.is_relative_to((store.root / 'smoke-body-recoveries').resolve()):
        raise ValueError('Recovered body must stay in its dedicated recovery directory')
    for name, digest in recovery['files'].items():
        path = (directory / name).resolve()
        if not path.is_relative_to(directory) or not path.is_file() or _sha(path) != digest:
            raise ValueError('Recovered body evidence hash changed')
    return directory


def _adopt_saved_body(store, task, attempt_id, saved_path):
    """Normalize the live owner's saved-body option into the same hashed record.

    Copy observations to a new recovery directory instead of replacing old body
    files. This routine runs in record_review's owner-authorized transaction.
    """
    from .worker import _read_result_bytes
    task, source, original = _source_attempt(store, task['id'], attempt_id)
    path = Path(saved_path).resolve()
    if not path.is_relative_to(store.root.resolve()) or not path.is_file():
        raise ValueError('Recovered body must be a bounded saved file inside this run')
    content = _read_result_bytes(path);digest = hashlib.sha256(content).hexdigest()
    prior = store.meta('smoke_body_recovery:' + task['id'])
    if prior:
        directory = _validate_recovered_files(store, task, attempt_id, prior)
        if path != directory / 'body-result.json' and prior.get('imported_body_sha256') != digest:
            raise ValueError('A different recovered body is already registered')
        return prior
    body = json.loads(content)
    source_dir = store.root / 'attempts' / attempt_id
    journal_path = source_dir / 'body/scheduler.json'
    journal = json.loads(journal_path.read_text())
    scheduler = original.get('scheduler', {})
    if (not journal.get('job_id') or not journal.get('run_id') or journal.get('state') != 'SUCCEEDED'
            or scheduler.get('job_id') != journal['job_id'] or scheduler.get('run_id') != journal['run_id']
            or scheduler.get('state') != 'SUCCEEDED'):
        raise ValueError('Recovered smoke requires the exact successful original job/run identity')
    release = body.get('release', {})
    native_release = release.get('child', release)
    if (body.get('outcome') not in {'completed','task_failure'} or
            native_release.get('adapter_closed') is not True or native_release.get('native_processes_released') is not True):
        raise ValueError('Recovered body must be complete with native release')
    if body.get('scheduler') and any(body['scheduler'].get(key) != journal[key] for key in ('job_id','run_id')):
        raise ValueError('Recovered body belongs to another remote job')
    batch = json.loads((source_dir / 'batch.json').read_text())
    binding = task['spec'].get('algorithm_binding') or batch.get('algorithm_binding')
    if not binding or binding.get('candidate_id') != task['candidate_id'] or binding.get('scope') != task['scope']:
        raise ValueError('Recovered smoke requires its original frozen algorithm binding')
    episodes = body.get('episodes', [])
    if len(episodes) != 1 or episodes[0].get('artifacts', {}).get('native', {}).get('candidate_manifest', {}).get('sha256') != binding.get('artifact_sha256'):
        raise ValueError('Recovered native algorithm hash differs from original smoke')
    evidence = body.get('smoke_evidence')
    if isinstance(evidence, dict):evidence = [evidence]
    if not isinstance(evidence, list) or len(evidence) != 1:
        raise ValueError('Recovered body needs exactly one smoke episode')
    for name in ('binding','native_binding'):
        observed = evidence[0].get(name, {})
        if any(observed.get(key) != value for key,value in {
                'candidate_id':task['candidate_id'],'model':task['spec'].get('model'),'split':'smoke',
                'episode_id':task['spec']['units'][0]['episode_id']}.items()):
            raise ValueError('Recovered native candidate/model/episode binding differs')
    store._validate_result(task, {**body, 'evaluations': []})
    directory = store.root / 'smoke-body-recoveries' / task['id'] / uuid.uuid4().hex[:16]
    directory.mkdir(parents=True, exist_ok=False)
    replacements = {};files = {}
    for when in ('before','after'):
        frame = evidence[0].get('observation', {}).get(when, {})
        image = Path(frame.get('path','')).resolve()
        if (not frame.get('id') or frame.get('available') is False or not image.is_file()
                or not image.is_relative_to(store.root.resolve())):
            raise ValueError('Recovered observation must stay inside this run')
        copied = directory / ('observation-' + when + image.suffix)
        shutil.copyfile(image, copied)
        replacements[frame['path']] = str(copied)
        files[copied.name] = _sha(copied)
    def replace(value):
        if isinstance(value, dict):return {key:replace(item) for key,item in value.items()}
        if isinstance(value, list):return [replace(item) for item in value]
        return replacements.get(value,value) if isinstance(value,str) else value
    body = replace(body)
    evidence = body['smoke_evidence']
    if isinstance(evidence,dict):evidence=[evidence]
    bundle = {'purpose':'Owner supplied same-job smoke evidence after a failed collection',
        'review_contract':task['spec'].get('smoke_review_contract','legacy-v1'), 'model':task['spec'].get('model'),
        'scope':task['scope'],'units':task['spec'].get('units'),'limits':task['spec']['integration_smoke'],
        'body_outcome':body['outcome'],'first_error':original.get('first_error') or original.get('failure'),
        'release':body['release'],'evidence':evidence,'missing':[]}
    _atomic_json(directory/'body-result.json',body);_atomic_json(directory/'smoke-evidence.json',bundle)
    for name in ('body-result.json','smoke-evidence.json'):files[name]=_sha(directory/name)
    receipt = {'source_attempt':attempt_id,'task_id':task['id'],'job_id':journal['job_id'],'run_id':journal['run_id'],
        'directory':str(directory),'bundle':str(directory/'smoke-evidence.json'),
        'source_result_sha256':hashlib.sha256(source['result'].encode()).hexdigest(),
        'source_journal_sha256':_sha(journal_path),'imported_body_path':str(path),'imported_body_sha256':digest,
        'files':files,'body_reexecuted':False,'reviewed':False,'reason':'Owner supplied saved body for review',
        'loaded_module_sha256':_sha(__file__),'recovered_at':time.time(),
        'usage_accounted_ids':_account_body_usage(store,attempt_id,body)}
    _atomic_json(directory/'recollection.json',receipt)
    store.set_meta('smoke_body_recovery:'+task['id'],receipt)
    store.event('smoke_body_adopted',task['id'],recovery=receipt)
    return receipt


def recollect_body(store, task_id, attempt_id, reason, *, timeout_seconds=180, execution_factory=None):
    """Re-read one already terminal job; no submit, stop, actor or model call.

    Original files, attempt rows, task verdicts and dependencies remain untouched.
    The owner may subsequently inspect the returned bundle using smoke-review.
    """
    from .scheduler import MdAkExecution, TERMINAL
    from .worker import failure
    if not reason.strip() or not 1 <= timeout_seconds <= 300:
        raise ValueError('Recollection needs a reason and a bounded 1..300 second timeout')
    task, source, old = _source_attempt(store, task_id, attempt_id)
    previous = store.meta('smoke_body_recovery:' + task_id)
    if previous:
        _validate_recovered_files(store, task, attempt_id, previous)
        return previous
    source_dir = store.root / 'attempts' / attempt_id
    journal_file = source_dir / 'body/scheduler.json'
    journal = json.loads(journal_file.read_text())
    job_id, run_id = journal.get('job_id'), journal.get('run_id')
    if (type(job_id) is not int or job_id < 1 or not isinstance(run_id, str) or not run_id
            or journal.get('state') not in TERMINAL or old.get('scheduler', {}).get('job_id') != job_id):
        raise ValueError('A terminal journal matching the original job is required')
    spec_file = source_dir / 'job.json'
    spec = json.loads(spec_file.read_text())
    if not spec.get('collect_argv'):
        raise ValueError('The original attempt has no collection command')
    source_result_sha = hashlib.sha256(source['result'].encode()).hexdigest()
    source_journal_sha = _sha(journal_file)
    directory = store.root / 'smoke-body-recoveries' / task_id / uuid.uuid4().hex[:16]
    directory.mkdir(parents=True, exist_ok=False)
    replay = deepcopy(journal)
    replay.update(reconciled=True, deadline_epoch=time.time() + timeout_seconds,
                  cancel_reason=None, cancel_until=None, collect_retries=0)
    _atomic_json(directory / 'body/scheduler.json', replay)
    _atomic_json(directory / 'source-journal.json', journal)
    _atomic_json(directory / 'source-result.json', old)
    spec = deepcopy(spec)
    spec.update(reconcile=True, timeout_seconds=timeout_seconds)
    spec.pop('publish_argv', None)
    spec.pop('progress_argv', None)

    class CollectOnly(MdAkExecution):
        def _launch(self, kind, argv):
            if kind not in {'detail', 'collect'}:
                raise ValueError('Recollection permits only same-job detail and file collection')
            return super()._launch(kind, argv)

        def _submit(self):
            raise ValueError('Recollection cannot submit a job')

        def cancel(self, reason='collection timeout'):
            if self.command:
                self.command.cancel(reason)
                self.command = None
            return self._finish(failure('RESULT_COLLECTION_FAILED', 'Same-job recollection timed out', False), 'infra_error')

    execution = (execution_factory or CollectOnly)(spec, directory / 'body', time.time() + timeout_seconds).start()
    try:
        while (body := execution.poll()) is None:
            time.sleep(.05)
    except BaseException:
        execution.cancel('recollection interrupted')
        raise
    scheduler = body.get('scheduler') or {}
    if (body.get('outcome') not in {'completed', 'task_failure'} or
            scheduler.get('job_id') != job_id or scheduler.get('run_id') != run_id
            or scheduler.get('state') not in TERMINAL or body.get('release', {}).get('scheduler_released') is not True):
        _atomic_json(directory / 'recollection-failure.json', body)
        raise ValueError('Same-job recollection did not recover a completed released body')
    evidence = body.get('smoke_evidence')
    if isinstance(evidence, dict):evidence = [evidence]
    if not isinstance(evidence, list) or len(evidence) != 1:
        raise ValueError('Recollected smoke needs exactly one episode evidence bundle')
    for name in ('binding', 'native_binding'):
        binding = evidence[0].get(name, {})
        if any(binding.get(key) != expected for key, expected in {
                'candidate_id': task['candidate_id'], 'model': task['spec'].get('model'),
                'split': 'smoke', 'episode_id': task['spec']['units'][0]['episode_id']}.items()):
            raise ValueError('Recollected native binding differs from original task')
    files = {}
    for when in ('before', 'after'):
        frame = evidence[0].get('observation', {}).get(when, {})
        path = Path(frame.get('path', '')).resolve()
        if (not frame.get('id') or frame.get('available') is False or not path.is_file()
                or not path.is_relative_to(directory.resolve())):
            raise ValueError('Recollected observation is missing or outside recovery: ' + when)
        files[path.relative_to(directory).as_posix()] = _sha(path)
    bundle = {'purpose': 'Outer Codex checks the original unscored smoke; this is same-job file recovery only',
              'review_contract': task['spec'].get('smoke_review_contract', 'legacy-v1'),
              'model': task['spec'].get('model'), 'scope': task['scope'], 'units': task['spec'].get('units'),
              'limits': task['spec']['integration_smoke'], 'body_outcome': body['outcome'],
              'first_error': old.get('first_error') or old.get('failure'), 'release': body['release'],
              'evidence': evidence, 'missing': []}
    _atomic_json(directory / 'body-result.json', body)
    _atomic_json(directory / 'smoke-evidence.json', bundle)
    for name in ('body-result.json', 'smoke-evidence.json'):
        files[name] = _sha(directory / name)
    receipt = {'source_attempt': attempt_id, 'task_id': task_id, 'job_id': job_id, 'run_id': run_id,
               'directory': str(directory), 'bundle': str(directory / 'smoke-evidence.json'),
               'source_result_sha256': source_result_sha, 'source_journal_sha256': source_journal_sha,
               'files': files, 'body_reexecuted': False, 'reviewed': False, 'reason': reason,
               'loaded_module_sha256': _sha(__file__), 'recovered_at': time.time()}
    with store.transaction():
        current, again, _ = _source_attempt(store, task_id, attempt_id)
        if hashlib.sha256(again['result'].encode()).hexdigest() != source_result_sha or _sha(journal_file) != source_journal_sha:
            raise ValueError('Source attempt changed during recovery')
        if store.meta('smoke_body_recovery:' + task_id):
            raise ValueError('A concurrent collection recovery already completed')
        store._validate_result(current, {'outcome': 'completed', 'evaluations': [], 'usage': body.get('usage', [])})
        receipt['usage_accounted_ids'] = _account_body_usage(store, attempt_id, body)
        _atomic_json(directory / 'recollection.json', receipt)
        store.set_meta('smoke_body_recovery:' + task_id, receipt)
        store.event('smoke_body_recollected', task_id, **{key:value for key,value in receipt.items() if key != 'task_id'})
        store.event('native_wake', reason='Same-job smoke evidence recovered; owner review required', task_id=task_id)
    return receipt


def _restore_dependents(store, smoke_task_id):
    config=json.loads((store.root/'evolution.json').read_text())
    if store.meta('status') in {'paused','stopped','finished','completed','cancelled'} or (
            config.get('deadline') is not None and time.time()>=epoch(config['deadline'])):
        raise ValueError('Stopped, paused or expired runs cannot restore dependencies')
    smoke=store.task(smoke_task_id)
    if not smoke or smoke['kind']!='smoke' or smoke['state']!='done' or not passed(smoke.get('result') or {}):
        raise ValueError('Dependency restoration requires a currently passed smoke')
    tasks=store.tasks();by_id={task['id']:task for task in tasks}
    closure={smoke_task_id};restored=[];changed=True
    while changed:
        changed=False
        for task in tasks:
            if (task['id'] in closure or task['kind']!='evaluate' or task['scope']!=smoke['scope'] or
                    task['candidate_id']!=smoke['candidate_id'] or
                    task['spec'].get('model')!=smoke['spec'].get('model')):continue
            dependencies=task.get('dependencies') or []
            if not closure.intersection(dependencies):continue
            if not all(by_id.get(tid,{}).get('state') in {'done','ready','running'} for tid in dependencies):continue
            if task['state'] in {'done','ready','running'}:
                closure.add(task['id']);changed=True;continue
            if (task['state']!='unavailable' or task['attempts']!=0 or
                    (task.get('failure') or {}).get('code')!='DEPENDENCY_UNAVAILABLE'):continue
            # Readiness is permission to wait on existing prerequisites, not a
            # claim that they completed. Store.claim enforces the dependency gate.
            now=time.time()
            store.event('dependency_restored',task['id'],source=smoke_task_id,
                        previous_failure=task['failure'],restoration='passed_smoke_transitive_closure')
            store.db.execute("UPDATE tasks SET state='ready',available_at=?,updated_at=? WHERE id=?",
                             (now,now,task['id']))
            task['state']='ready';task['available_at']=now;task['updated_at']=now
            closure.add(task['id']);restored.append(task['id']);changed=True
    return {'smoke_task_id':smoke_task_id,'restored_tasks':restored}


def restore_dependents(store, smoke_task_id):
    """Explicit idempotent repair of unstarted dependency-only descendants.

    Historical attempts, failure receipts and the saved smoke-review receipt are
    untouched. No model, robot or scheduler call is made here.
    """
    with store.transaction():return _restore_dependents(store,smoke_task_id)


def record_review(store, task_id, attempt_id, turn_id, session_id, review, recovered_body=None):
    # Serialize with stop, worker claims and other recoveries. Historical attempt
    # files/rows and usage are never edited or collected a second time.
    with store.transaction():
        turn = store.task(turn_id)
        if not turn or turn['kind'] != 'controller' or turn['state'] != 'running' or not session_id:
            raise ValueError('Review requires the current running Codex turn and session')
        owner = store.meta('native_controller', {})
        if owner.get('active_turn_task_id') != turn_id:
            raise ValueError('Review turn is not the active owner')
        process_row = store.db.execute('SELECT process FROM attempts WHERE task_id=? AND number=?',
                                       (turn_id, turn['attempts'])).fetchone()
        process = json.loads(process_row['process'] or '{}') if process_row else {}
        if process.get('session_id') != session_id or process.get('provider') != 'krill':
            raise ValueError('Review session must match the observed native owner process')
        config = json.loads((store.root / 'evolution.json').read_text())
        if store.meta('status') in {'stopped', 'finished'} or (config.get('deadline') and time.time() >= epoch(config['deadline'])):
            raise ValueError('Stopped or expired runs cannot be recovered')
        if not isinstance(review, dict):raise ValueError('Review must be an object')
        original_identity = hashlib.sha256(dump({'attempt': attempt_id, 'review': review}).encode()).hexdigest()
        optional_identity = hashlib.sha256(dump({'attempt':attempt_id,'review':review,
            'recovered_body':str(recovered_body) if recovered_body else None}).encode()).hexdigest()
        identity = optional_identity if recovered_body else original_identity
        prior = store.meta('smoke_recovery:' + task_id)
        if prior:
            compatible = {identity} if recovered_body else {original_identity,optional_identity}
            if prior['review_sha256'] not in compatible:raise ValueError('A recovery verdict is already recorded')
            return prior
        task = store.task(task_id)
        if not task or task['kind'] != 'smoke' or task['state'] != 'unavailable':
            raise ValueError('Only an unavailable smoke task can receive a saved-evidence review')
        attempts = list(store.db.execute('SELECT * FROM attempts WHERE task_id=? ORDER BY number', (task_id,)))
        source = next((a for a in attempts if a['id'] == attempt_id), None)
        if not source or source['ended_at'] is None:raise ValueError('Source attempt is not finished')
        for attempt in attempts:
            result = json.loads(attempt['result'] or '{}')
            if attempt['ended_at'] is None:raise ValueError('An attempt still owns execution')
            if task['spec'].get('kind') == 'mdak' and result.get('release', {}).get('scheduler_released') is not True:
                receipt = store.meta('remote_reconciliation:' + attempt['id'], {})
                if not receipt.get('terminal') or receipt.get('job_id') != result.get('scheduler', {}).get('job_id'):
                    raise ValueError('Every remote attempt must have confirmed release')
        old = json.loads(source['result'] or '{}')
        if any(json.loads(attempt['result'] or '{}').get('smoke_review', {}).get('verdict') in {'pass','fail'} for attempt in attempts):
            raise ValueError('A completed review verdict cannot be replaced')
        source_dir = store.root / 'attempts' / attempt_id
        recovered = (_adopt_saved_body(store,task,attempt_id,recovered_body) if recovered_body
                     else store.meta('smoke_body_recovery:' + task_id))
        if recovered:
            source_dir = _validate_recovered_files(store, task, attempt_id, recovered)
        bundle_path = source_dir / 'smoke-evidence.json'
        bundle = json.loads(bundle_path.read_text())
        body = json.loads((source_dir / 'body-result.json').read_text())
        if body.get('outcome') not in {'completed', 'task_failure'} or bundle.get('body_outcome') != body.get('outcome'):
            raise ValueError('Saved robot body did not complete')
        for key, expected in [('scope', task['scope']), ('model', task['spec'].get('model')),
                              ('units', task['spec'].get('units')), ('limits', task['spec'].get('integration_smoke')),
                              ('review_contract', task['spec'].get('smoke_review_contract', 'legacy-v1'))]:
            if bundle.get(key) != expected:raise ValueError('Saved evidence binding differs: ' + key)
        evidence = body.get('smoke_evidence')
        if isinstance(evidence, dict):evidence = [evidence]
        if bundle.get('evidence') != evidence or len(evidence or []) != 1:
            raise ValueError('Saved evidence differs from the body receipt')
        for name in ('binding', 'native_binding'):
            binding = evidence[0].get(name, {})
            if (binding.get('candidate_id') != task['candidate_id'] or binding.get('model') != task['spec'].get('model')
                    or binding.get('split') != 'smoke' or binding.get('episode_id') != task['spec']['units'][0]['episode_id']):
                raise ValueError('Saved native candidate/model/episode binding differs')
        hashes = {}
        for when in ('before', 'after'):
            frame = evidence[0].get('observation', {}).get(when, {})
            path = Path(frame.get('path', ''))
            if not frame.get('id') or frame.get('available') is False or not path.is_absolute() or not path.is_file():
                raise ValueError('Saved observation unavailable: ' + when)
            hashes[when] = hashlib.sha256(path.read_bytes()).hexdigest()
        directory = store.root / 'smoke-reviews' / task_id / identity[:20]
        directory.mkdir(parents=True, exist_ok=True)
        observer = {'outcome': 'completed', 'session_id': session_id, 'smoke_review': review,
                    'execution_model': {k: process[k] for k in ('provider', 'model', 'session_id', 'reasoning_effort') if k in process}, 'usage': []}
        if process.get('reasoning_effort'):
            observer['execution_model']['effort']=process['reasoning_effort']
        _atomic_json(directory / 'codex-check/execution.json', observer)
        execution = SmokeExecution(task['spec'], directory)
        execution.body = body
        execution.missing = list(bundle.get('missing', []))
        execution._finish_review(observer)  # Same frozen contract validator as ordinary smoke.
        result = execution.result
        result['usage'] = []  # Already accounted against the original attempt and owner turn.
        result['first_error'] = old.get('first_error') or old.get('failure')
        result['artifacts']['smoke_evidence'] = str(bundle_path)
        result['review_recovery'] = {'source_attempt': attempt_id, 'owner_turn': turn_id,
            'body_reexecuted': False, 'usage_accounted_in': [attempt_id, turn_id],
            'evidence_sha256': hashlib.sha256(bundle_path.read_bytes()).hexdigest(), 'image_sha256': hashes,
            'loaded_module': str(Path(__file__).resolve()),
            'loaded_module_sha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}
        if recovered:
            result['review_recovery']['body_recollection'] = {
                'directory': recovered['directory'], 'job_id': recovered['job_id'],
                'run_id': recovered['run_id'], 'files': recovered['files']}
        _atomic_json(directory / 'execution.json', result)
        state = 'done' if passed(result) else 'unavailable'
        restored = []
        store.event('smoke_review_recovered', task_id, previous_result=task['result'],
                    previous_failure=task['failure'], review_file=str(directory / 'execution.json'), **result['review_recovery'])
        store.db.execute('UPDATE tasks SET state=?,result=?,failure=?,updated_at=? WHERE id=?',
                         (state, dump(result), dump(result.get('failure')), time.time(), task_id))
        if state == 'done':
            restored=_restore_dependents(store,task_id)['restored_tasks']
        receipt = {'task_id': task_id, 'state': state, 'verdict': result['smoke_review']['verdict'],
                   'review_sha256': identity, 'review_file': str(directory / 'execution.json'),
                   'restored_tasks': restored, **result['review_recovery']}
        store.set_meta('smoke_recovery:' + task_id, receipt)
        store.event('native_wake', reason='Saved smoke review recorded', task_id=task_id, verdict=receipt['verdict'])
        return receipt
