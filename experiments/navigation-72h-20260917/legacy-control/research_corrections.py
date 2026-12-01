"""Explicit, source-bound failure correction ingestion; no dispatch or promotion.

Called once by the serialized primary repair owner. Ordinary oversight prose is
never parsed as science. Existing research_cycle.project consumes the resulting
current-cycle fields without changing the resident supervisor's code.
"""
import argparse
import hashlib
import json
from pathlib import Path

from research_cycle import read, save, locked, source_path, research_knowledge, project, utc

KIND = 'research.engineering-failure-correction.v1'


def bound(root, ref):
    if not isinstance(ref, dict) or set(ref) != {'path', 'sha256'}:
        raise ValueError('Source requires path and sha256')
    p = source_path(root, ref['path'])
    if hashlib.sha256(p.read_bytes()).hexdigest() != ref['sha256']:
        raise ValueError('Source hash mismatch: ' + ref['path'])
    return read(p)


def validate(root, request, state):
    if request.get('kind') != KIND:
        raise ValueError('Explicit engineering correction required; ordinary oversight ignored')
    c = state.get('current') or {}
    if c.get('id') != request['cycle_id'] or c.get('status') != 'needs_attention':
        raise ValueError('Correction requires matching needs_attention cycle')
    if request['decision'] != {'path': c['decision_path'], 'sha256': c['decision_sha256']}:
        raise ValueError('Decision binding mismatch')
    decision = bound(root, request['decision'])
    refs = request['sources']
    docs = {k: bound(root, v) for k, v in refs.items()}
    task, execution = docs['authorization'], docs['execution']
    completed, result, correction = docs['completion'], docs['result'], docs['correction']
    active = read(root / 'control/active-review.json', {})
    if (active.get('review_id') != execution.get('review_id')
            or active.get('session_id') != execution.get('session_id')
            or active.get('status') != 'running'
            or execution.get('execution_mode') != 'persistent-stage-resume'
            or execution.get('oversight_action_id') != task.get('id')
            or task.get('task_kind') != 'repair' or task.get('max_gpu_hours') != 0):
        raise ValueError('Not the authorized serialized primary repair boundary')
    review_id = completed.get('review_id')
    if (completed.get('status') != 'completed' or completed.get('task_kind') != 'repair'
            or completed.get('session_id') != execution.get('session_id')
            or task.get('expected_primary_review_id') != review_id
            or Path(refs['result']['path']).parent.name != review_id
            or Path(refs['completion']['path']).parent.name != review_id
            or completed.get('result') != result):
        raise ValueError('Completed source review/result binding mismatch')
    task_evidence = {(e['path'], e['sha256']) for e in task.get('evidence', [])}
    for key in ('result', 'correction'):
        if (refs[key]['path'], refs[key]['sha256']) not in task_evidence:
            raise ValueError('Source is not bound by delegated task')
    # Evidence links may be absolute in old UI results; normalize only links
    # under this root, then apply the unchanged private/holdout/escape guard.
    result_paths = set()
    for value in result.get('evidence_paths', []):
        p = Path(value)
        if p.is_absolute():
            try:
                value = str(p.relative_to(root.resolve()))
            except ValueError:
                raise ValueError('Result evidence escapes run')
        result_paths.add(str(source_path(root, value)))
    if str(source_path(root, refs['correction']['path'])) not in result_paths:
        raise ValueError('Completed review did not cite this correction')
    if (correction.get('job_id') != request['job_id']
            or correction.get('attempt') != request['attempt']
            or correction.get('previous_claim', {}).get('status') != 'RETRACTED_AS_UNSUPPORTED'
            or correction['previous_claim']['source'] != refs['superseded_diagnosis']['path']):
        raise ValueError('Correction job/attempt/supersession mismatch')
    rows = read(root / 'control/jobs.json', {})['jobs']
    jobs = []
    for job_id in (request['parent_job_id'], request['job_id']):
        matches = [j for j in rows if j.get('job_id') == job_id]
        if len(matches) != 1:
            raise ValueError('Ambiguous registered job')
        j = matches[0]
        if j.get('cycle_id') != c['id'] or j.get('status') != 'FAILED':
            raise ValueError('Job cycle or terminal status mismatch')
        if j.get('reserved_gpu_hours') != 0.25 or j.get('actual_gpu_hours') is not None:
            raise ValueError('Reservation/unknown actual usage mismatch')
        jobs.append(j)
    if (jobs[1].get('attempt') != request['attempt']
            or jobs[1].get('parent_job_id') != jobs[0]['job_id']
            or jobs[1].get('oversight_task_id') != request['recovery_task_id']):
        raise ValueError('Recovery job/task/parent binding mismatch')
    if docs['outcomes'].get('denominator') != 16 or docs['outcomes'].get('executed') != 0:
        raise ValueError('Expected preserved unrun denominator')
    outcomes = docs['outcomes'].get('outcomes', [])
    if len(outcomes) != 16 or any(not r.get('status', '').startswith('UNRUN_') for r in outcomes):
        raise ValueError('Outcome rows changed')
    if (docs['terminal'].get('job_id') != request['job_id']
            or docs['terminal'].get('status') != 'FAILED'):
        raise ValueError('Terminal receipt binding mismatch')
    # Null is deliberate: prior false/zero assertions are NOT proven by absent logs.
    facts = {
        'job_id': request['job_id'], 'attempt': request['attempt'],
        'parent_job_id': request['parent_job_id'], 'status': 'FAILED',
        'precise_failure': 'UNKNOWN', 'worker_import_crossed': None,
        'actual_provider_calls': None, 'recorded_provider_calls': 0,
        'actual_embedding_calls': None, 'recorded_embedding_calls': 0,
        'actual_native_calls': None, 'recorded_native_calls': 0,
        'call_evidence_limit': 'Zero recorded calls; absent worker evidence does not prove zero actual calls or failed import.',
        'planned_question_outcomes': 16, 'unrun_question_outcomes': 16,
        'reserved_gpu_hours_by_job': {str(j['job_id']): j['reserved_gpu_hours'] for j in jobs},
        'total_reserved_gpu_hours': sum(j['reserved_gpu_hours'] for j in jobs),
        'actual_gpu_hours': None,
        'validation_plan_incomplete': decision.get('validation_plan', '').rstrip().endswith('and,'),
        'scientific_condition': 'Original unfinished and, clause preserved; substantive criteria require Astra xhigh.',
        'experiment_outcome': None, 'promotion': False, 'new_execution_authorized': False,
        'next_owner': 'Original primary science owner, gpt-6-astra xhigh',
        'next_action': 'Review only the corrected UNKNOWN failure and missing worker evidence / incomplete scientific criterion; no experiment or retry authorized by this correction.',
    }
    return facts, execution['review_id']


def ingest(root, request):
    """No ordinary oversight dispatch hook: explicit typed request is mandatory."""
    root = Path(root).resolve()
    with locked(root):
        state_path = root / 'control/research-cycle-state.json'
        state = read(state_path)
        facts, owner_review = validate(root, request, state)
        digest = hashlib.sha256(json.dumps(request, sort_keys=True).encode()).hexdigest()
        key = str(request['job_id']) + ':' + request['sources']['correction']['sha256']
        c = state['current']
        records = c.setdefault('engineering_corrections', [])
        existing = next((r for r in records if r['key'] == key), None)
        target = root / 'control/reviews' / owner_review / 'repair/accepted-engineering-correction.json'
        if existing and existing['request_sha256'] != digest:
            raise ValueError('Correction key already bound to another request')
        record = existing or {
            'key': key, 'kind': KIND, 'cycle_id': c['id'], 'consumed_at': utc(),
            'request_sha256': digest, 'sources': request['sources'], 'decision': request['decision'],
            'facts': facts, 'prior_failure': c.get('failure'),
            'receipt_path': str(target.relative_to(root)),
        }
        # Restart-safe: an interrupted write can be reconciled by the same request.
        if not existing:
            if target.exists():
                previous = read(target)
                if previous['request_sha256'] != digest:
                    raise ValueError('Receipt path already bound')
                record = previous
            else:
                save(target, record)
            records.append(record)
            c['latest_engineering_correction'] = record
            c['failure'] = ('Job %s FAILED; precise cause UNKNOWN, worker import crossing and actual calls UNKNOWN; '
                '0 recorded calls, 16 UNRUN; 0.5 GPUh reservations retained, actual usage UNKNOWN; '
                'incomplete scientific criterion preserved. No new execution authorized.' % request['job_id'])
            c['next_owner'] = facts['next_owner']
            c['next_action'] = facts['next_action']
            save(state_path, state)
        index = research_knowledge(root, state)
        entries = index.setdefault('engineering_corrections', {}).setdefault(c['id'], {})
        if entries.get(key) != record:
            entries[key] = record
            save(root / 'control/research-knowledge.json', index)
    report = project(root)
    if report['current']['latest_engineering_correction']['key'] != key:
        raise RuntimeError('Research projection did not consume correction')
    return {'status': 'already_registered' if existing else 'registered', 'key': key,
            'receipt_path': record['receipt_path'], 'request_sha256': digest,
            'current_status': report['current']['status'], 'facts': facts,
            'loaded_source_sha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}


SCIENCE_KIND = 'research.scientific-disposition.v1'


def check_public_references(root, value):
    """Check explicit references only, never ingest private provenance as content."""
    if isinstance(value, dict):
        if set(value) == {'path', 'sha256'}:
            path = source_path(root, value['path'])
            if hashlib.sha256(path.read_bytes()).hexdigest() != value['sha256']:
                raise ValueError('Nested source hash mismatch: ' + value['path'])
        for key, item in value.items():
            if key == 'evidence_paths':
                for path in item:
                    source_path(root, path)
            else:
                check_public_references(root, item)
    elif isinstance(value, list):
        for item in value:
            check_public_references(root, item)


def validate_science(root, request, state):
    if request.get('kind') != SCIENCE_KIND:
        raise ValueError('Explicit scientific disposition required; ordinary oversight ignored')
    c = state.get('current') or {}
    if c.get('id') != request['cycle_id'] or c.get('status') != 'needs_attention':
        raise ValueError('Disposition requires matching needs_attention cycle')
    pending = read(root / 'control/research-cycle-request.json', {})
    if pending.get('event_id') and pending['event_id'] != state.get('consumed_request'):
        raise ValueError('Pending research request requires separate owner disposition')
    refs = request['sources']
    docs = {k: bound(root, v) for k, v in refs.items()}
    task, execution = docs['authorization'], docs['execution']
    active = read(root / 'control/active-review.json', {})
    owner = execution['review_id']
    if (refs['authorization']['path'] != f'control/reviews/{owner}/oversight-task.json'
            or refs['execution']['path'] != f'control/reviews/{owner}/execution.json'
            or active.get('review_id') != owner or active.get('status') != 'running'
            or active.get('session_id') != execution.get('session_id')
            or execution.get('execution_mode') != 'persistent-stage-resume'
            or execution.get('task_kind') != 'repair'
            or execution.get('oversight_action_id') != task.get('id')
            or task.get('task_kind') != 'repair' or task.get('max_gpu_hours') != 0):
        raise ValueError('Not the authorized serialized primary repair boundary')
    completed, result, science = docs['completion'], docs['result'], docs['disposition']
    previous = completed.get('review_id')
    if (completed.get('status') != 'completed' or completed.get('task_kind') != 'science'
            or completed.get('reasoning_effort') != 'xhigh'
            or completed.get('session_id') != execution.get('session_id')
            or completed.get('result') != result
            or task.get('expected_primary_review_id') != previous
            or refs['completion']['path'] != f'control/reviews/{previous}/completion.json'
            or refs['result']['path'] != f'control/reviews/{previous}/result.json'
            or refs['science_task']['path'] != f'control/reviews/{previous}/oversight-task.json'
            or completed.get('oversight_action_id') != docs['science_task'].get('id')
            or docs['science_task'].get('task_kind') != 'science'
            or docs['science_task'].get('max_gpu_hours') != 0
            or science.get('review_id') != previous or science.get('cycle_id') != c['id']
            or science.get('schema') != SCIENCE_KIND
            or science['authority']['task'] != refs['science_task']):
        raise ValueError('Completed science review/task/cycle binding mismatch')
    authorized = {(r['path'], r['sha256']) for r in task.get('evidence', [])}
    for key in ('result', 'disposition', 'retention', 'handoff'):
        if (refs[key]['path'], refs[key]['sha256']) not in authorized:
            raise ValueError('Scientific source not bound by delegated task')
        if key != 'result' and refs[key]['path'] not in result.get('evidence_paths', []):
            raise ValueError('Completed science review did not cite source')
    correction = docs['engineering_correction']
    if (refs['decision'] != {'path': c['decision_path'], 'sha256': c['decision_sha256']}
            or science['source_bindings']['original_decision'] != refs['decision']
            or science['source_bindings']['accepted_engineering_correction'] != refs['engineering_correction']
            or correction != c.get('latest_engineering_correction')
            or science['source_bindings']['correction_key'] != correction['key']
            or correction['cycle_id'] != c['id']):
        raise ValueError('Decision or accepted engineering correction binding mismatch')
    facts = correction['facts']
    if request['job_id'] != facts['job_id'] or request['parent_job_id'] != facts['parent_job_id']:
        raise ValueError('Disposition job binding mismatch')
    costs = science['cost_and_history']
    if (costs['regular_launches'] != c['launches']
            or costs['regular_max_launches'] != c['max_launches']
            or costs['reserved_gpu_hours_by_job'] != facts['reserved_gpu_hours_by_job']
            or costs['total_reserved_gpu_hours'] != facts['total_reserved_gpu_hours']
            or costs['actual_gpu_hours'] is not None):
        raise ValueError('Scientific cost/launch evidence mismatch')
    rows = read(root / 'control/jobs.json')['jobs']
    for job_id in (request['parent_job_id'], request['job_id']):
        matches = [j for j in rows if j.get('job_id') == job_id]
        if len(matches) != 1:
            raise ValueError('Ambiguous disposition job')
        job = matches[0]
        if (job.get('cycle_id') != c['id'] or job.get('status') != 'FAILED'
                or job.get('reserved_gpu_hours') != facts['reserved_gpu_hours_by_job'][str(job_id)]
                or job.get('actual_gpu_hours') is not None):
            raise ValueError('Disposition job/cost binding mismatch')
        if job_id == request['job_id'] and (job.get('parent_job_id') != request['parent_job_id']
                or job.get('attempt') != facts['attempt']):
            raise ValueError('Disposition attempt binding mismatch')
    retention, handoff = docs['retention'], docs['handoff']
    decision = science['decision']
    if (decision.get('scientific_outcome') != 'inconclusive'
            or decision.get('disposition') != 'STOP_CURRENT_CYCLE_VALIDATION_UNMEASURED'
            or decision.get('operational_state_to_preserve') != 'needs_attention'
            or decision.get('automatic_follow_on') is not False
            or decision.get('new_paid_execution_authorized') is not False
            or decision.get('new_scientific_specification') is not None
            or retention.get('cycle_id') != c['id'] or retention.get('binding') != refs['disposition']
            or any(retention.get(k) is not False for k in
                   ('default_promotion', 'routine_parent', 'cross_model_promotion', 'execution_authorized'))
            or handoff.get('cycle_id') != c['id'] or handoff.get('parent_review') != previous
            or handoff.get('source_disposition') != refs['disposition']
            or handoff.get('retention') != refs['retention']):
        raise ValueError('Only the authorized non-launching stop disposition is accepted')
    if (len(science.get('finding_updates', [])) != 6
            or not docs['decision']['validation_plan'].endswith(
                science['criterion_analysis']['verbatim_incomplete_positive_clause'])):
        raise ValueError('Finding sources or frozen criterion mismatch')
    for document in (science, retention, handoff, result):
        check_public_references(root, document)
    return docs, owner


def ingest_science(root, request):
    """Register completed science without completing implementation or dispatching work."""
    root = Path(root).resolve()
    with locked(root):
        path = root / 'control/research-cycle-state.json'
        state = read(path)
        docs, owner = validate_science(root, request, state)
        c = state['current']
        digest = hashlib.sha256(json.dumps(request, sort_keys=True).encode()).hexdigest()
        key = c['id'] + ':' + request['sources']['disposition']['sha256']
        records = c.setdefault('scientific_dispositions', [])
        existing = next((r for r in records if r['key'] == key), None)
        if existing and existing['request_sha256'] != digest:
            raise ValueError('Scientific disposition key already bound to another request')
        target = root / 'control/reviews' / owner / 'repair/accepted-scientific-disposition.json'
        science = docs['disposition']
        record = existing or {
            'key': key, 'kind': SCIENCE_KIND, 'cycle_id': c['id'], 'registered_at': utc(),
            'request_sha256': digest, 'sources': request['sources'],
            'scientific_decision': science['decision'], 'retention': docs['retention'],
            'finding_updates': science['finding_updates'],
            'engineering_facts': docs['engineering_correction']['facts'],
            'registration_status': 'REGISTERED',
            'source_status_note': 'Original disposition registration_status is historical; source remains immutable.',
            'receipt_path': str(target.relative_to(root)),
        }
        if not existing:
            if target.exists():
                record = read(target)
                if record['request_sha256'] != digest or record['key'] != key:
                    raise ValueError('Scientific receipt path already bound')
            else:
                save(target, record)
            records.append(record)
            c['latest_scientific_disposition'] = record
            c['next_owner'] = 'Original supervisor/oversight: disposition registered; no repeated review or registration due'
            c['next_action'] = ('Validation stopped inconclusive/unmeasured; scientific disposition and retention registered. '
                              'Keep needs_attention and candidate dormant. No automatic experiment, successor, '
                              'retry, budget reset, scientific re-review or repeated ingestion authorized.')
            save(path, state)
        index = research_knowledge(root, state)
        entries = index.setdefault('scientific_dispositions', {}).setdefault(c['id'], {})
        if entries.get(key) != record:
            entries[key] = record
            save(root / 'control/research-knowledge.json', index)
    report = project(root)
    current = report['current']
    if current['status'] != 'needs_attention' or current['latest_scientific_disposition'] != record:
        raise RuntimeError('Scientific disposition projection failed')
    return {'status': 'already_registered' if existing else 'registered', 'key': key,
            'receipt_path': record['receipt_path'], 'current_status': current['status'],
            'scientific_outcome': science['decision']['scientific_outcome'],
            'loaded_source_sha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}



REVIEW_OUTPUT_KIND = 'research.review-output-recovery.v1'


def ingest_review_output(root, request):
    """Recover a saved xhigh decision, never relabel the failed source review."""
    import copy
    import jsonschema
    from research_cycle import evidence_refs, packet, dispatch
    root = Path(root).resolve()
    if request.get('kind') != REVIEW_OUTPUT_KIND:
        raise ValueError('Explicit review-output recovery required')
    with locked(root):
        path = root / 'control/research-cycle-state.json'
        state = read(path)
        c = state['current']
        docs = {k: bound(root, v) for k, v in request['sources'].items()}
        task, owner, failed, execution, decision, review = [docs[k] for k in
            ('authorization', 'owner_execution', 'failed_completion', 'source_execution', 'decision', 'saved_review')]
        active = read(root / 'control/active-review.json', {})
        if (task.get('dedupe_key') != 'research-resume-073450-decision-salvage-r1'
                or task.get('task_kind') != 'repair' or task.get('max_gpu_hours') != 0
                or owner.get('oversight_action_id') != task.get('id')
                or active.get('review_id') != owner.get('review_id')
                or active.get('status') != 'running'
                or owner.get('session_id') != execution.get('session_id')
                or owner.get('model') != 'gpt-6-astra' or owner.get('reasoning_effort') != 'high'
                or owner.get('profile') != 'krill' or owner.get('model_provider') != 'krill'
                or owner.get('execution_mode') != 'persistent-stage-resume'):
            raise ValueError('Not authorized serialized repair boundary')
        if (request['cycle_id'] != c['id'] or decision['cycle_id'] != c['id']
                or failed.get('research_cycle_id') != c['id']
                or task.get('expected_primary_review_id') != failed.get('review_id')
                or execution.get('review_id') != failed.get('review_id')
                or failed.get('status') != 'failed' or failed.get('failure') != 'deadline_or_review_cap'
                or failed.get('research_phase') != 'review'
                or execution.get('model') != 'gpt-6-astra' or execution.get('reasoning_effort') != 'xhigh'
                or execution.get('model_provider') != 'krill' or execution.get('profile') != 'krill'
                or failed.get('observed_identity') != {'model_provider':'krill','model':'gpt-6-astra','effort':'xhigh'}):
            raise ValueError('Source cycle/review/identity mismatch')
        task_refs = {(x['path'],x['sha256']) for x in task['evidence']}
        for key in ('decision','saved_review','failed_completion'):
            ref = request['sources'][key]
            if (ref['path'],ref['sha256']) not in task_refs:
                raise ValueError('Source not hash-bound by authorization')
        jsonschema.validate(review, read(root / 'control/research-review-schema.json'))
        if review['research_decision'] != decision:
            raise ValueError('Saved review and decision differ')
        evidence_refs(root, decision['evidence_paths'])
        for f in decision['findings']:
            evidence_refs(root,f['evidence_paths'])
        if (decision['implementation_budget_gpu_hours'] > c['budget']['gpu_hours']
                or decision['implementation_budget_trials'] > c['budget']['max_trials']):
            raise ValueError('Decision exceeds existing cycle budget')
        key = failed['review_id'] + ':' + request['sources']['decision']['sha256']
        digest = hashlib.sha256(json.dumps(request,sort_keys=True).encode()).hexdigest()
        records = c.get('review_output_recoveries',[])
        existing = next((x for x in records if x['key']==key),None)
        if existing:
            if existing['request_sha256'] != digest:
                raise ValueError('Recovery key already bound')
            return {'status':'already_registered','record':existing,
                    'current_status':c['status'],'loaded_source_sha256':hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}
        if (c['status'] != 'needs_attention' or c['review_id'] != failed['review_id']
                or c['launches'] >= c['max_launches']):
            raise ValueError('Recovery requires failed current review with remaining implementation launch')
        target = root/'control/reviews'/owner['review_id']/'repair/accepted-research-decision.json'
        # Canonical save is byte-identical to the saved science artifact; no scientific edits.
        save(target,decision)
        accepted_hash = hashlib.sha256(target.read_bytes()).hexdigest()
        if accepted_hash != request['sources']['decision']['sha256']:
            raise ValueError('Accepted serialization differs from source')
        record = {'kind':REVIEW_OUTPUT_KIND,'key':key,'request_sha256':digest,
                  'sources':request['sources'],'registered_at':utc(),
                  'source_review_status':'failed_preserved','prior_failure':c.get('failure'),
                  'decision_path':str(target.relative_to(root)),'decision_sha256':accepted_hash,
                  'owner_review_id':owner['review_id'],'new_experiments':0}
        c.setdefault('review_output_recoveries',[]).append(record)
        c.update(status='pending_implementation',decision_path=record['decision_path'],
                 decision_sha256=accepted_hash,selected_mechanism=decision['selected_mechanism'],
                 latest_review_output_recovery=record,
                 next_owner='Original serialized primary Astra high via existing supervisor',
                 next_action='Implement exact recovered decision; CPU gate first, then bounded validation only if admitted')
        findings={f['id']:f for f in state.get('findings',[])}
        for f in decision['findings']:findings[f['id']]={**f,'cycle_id':c['id']}
        state['findings']=list(findings.values())
        save(path,state)
        knowledge=research_knowledge(root,state)
        knowledge.setdefault('review_output_recoveries',{}).setdefault(c['id'],{})[key]=record
        save(root/'control/research-knowledge.json',knowledge)
        save(target.parent/'accepted-review-output-recovery.json',record)
    report=project(root)
    if report['current']['decision_sha256'] != accepted_hash or report['current']['status']!='pending_implementation':
        raise RuntimeError('Recovery projection failed')
    request_next=dispatch(root)
    next_packet=packet(root,request_next)
    save(target.parent/'actual-implementation-packet.json',next_packet)
    return {'status':'registered','record':record,'current_status':report['current']['status'],
            'dispatch':request_next,'packet_path':str((target.parent/'actual-implementation-packet.json').relative_to(root)),
            'loaded_source_sha256':hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--input', required=True)
    args = parser.parse_args()
    request = read(source_path(args.root, args.input))
    handler = ingest_review_output if request.get('kind') == REVIEW_OUTPUT_KIND else ingest_science if request.get('kind') == SCIENCE_KIND else ingest
    print(json.dumps(handler(args.root, request), ensure_ascii=False))
