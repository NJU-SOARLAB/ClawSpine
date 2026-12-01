"""One shared artifact across every configured benchmark; recorded coverage only."""
from collections import Counter
from copy import deepcopy
import hashlib
import json
import time

from .store import epoch
from .smoke import passed, connection_task
from .candidate_scope import binding_for, required_scopes
from .pipeline import measurement_rows, require_dispatch_admission, enabled as pipeline_enabled

ACTIVE = {'ready','running'}
BLOCKED = {'unavailable','failed','waiting_external','cancelled'}
CLOSED = {'rejected','superseded','retired'}


def _settings(config):
    algorithm=config.get('algorithm',{})
    if algorithm.get('mode')!='shared':return None,[]
    return algorithm,required_scopes(config)


def _split(settings,split,tasks,evaluations,model):
    units=settings.get('episodes',[]) if split=='dev' else settings.get('selection',{}).get('episodes',[])
    expected={unit['episode_id'] for unit in units}
    rows=[row for row in evaluations if row['model']==model and row['split']==split and row['episode_id'] in expected and row.get('comparable') is not False]
    first_valid={}
    for row in rows:
        if row['valid']:first_valid.setdefault(row['episode_id'],row)
    valid=set(first_valid)
    invalid={row['episode_id'] for row in rows if not row['valid']}-valid
    own=[task for task in tasks if task['kind']=='evaluate' and task['spec'].get('split','dev')==split]
    active=[task for task in own if task['state'] in ACTIVE]
    scheduled={unit['episode_id'] for task in own for unit in task['spec'].get('units',[]) if unit['episode_id'] in expected}
    successes=sum(row.get('success') is True for row in first_valid.values())
    return {'planned':len(expected),'valid':len(valid),'missing':len(expected-valid),'invalid':len(invalid),
        'scheduled':len(scheduled),'successes':successes,'observed_success_rate':successes/len(valid) if valid else None,
        'active':len(active),'task_ids':[task['id'] for task in own],
        'active_task_ids':[task['id'] for task in active],
        'complete':bool(expected) and valid==expected,
        'failed_task_ids':[task['id'] for task in own if task['state'] in BLOCKED
                           and any(u['episode_id'] in expected-valid for u in task['spec'].get('units', []))]}


def _candidate(store,config,candidate_id,scopes,tasks,evaluations,candidates):
    candidate=candidates.get(candidate_id);rows=[]
    mandatory = pipeline_enabled(config) and candidate_id == config.get('algorithm', {}).get('baseline_candidate_id')
    selection_required = mandatory or not pipeline_enabled(config) or candidate_id in store.meta('pipeline_shortlist', {}).get('candidate_ids', [])
    relations={row['scope']:dict(row) for row in store.db.execute('SELECT * FROM candidate_benchmarks WHERE candidate_id=?',(candidate_id,))} if candidate_id else {}
    own=[task for task in tasks if task.get('candidate_id')==candidate_id] if candidate_id else []
    for scope in scopes:
        settings=config['search']['scopes'][scope];model=settings['model']
        scoped=[task for task in own if task['scope']==scope]
        recorded=[row for row in evaluations if row['candidate_id']==candidate_id and row['scope']==scope]
        smokes=sorted([task for task in scoped if task['kind']=='smoke'],key=lambda task:(task['updated_at'],task['id']))
        latest=connection_task(smokes)
        okay=bool(latest and latest['state']=='done' and passed(latest.get('result') or {}))
        smoke={'state':'passed' if okay else latest['state'] if latest else 'unstarted',
            'task_id':latest['id'] if latest else None,'task_ids':[task['id'] for task in smokes],
            'verdict':((latest or {}).get('result') or {}).get('smoke_review',{}).get('verdict'),
            'failure_code':((latest or {}).get('failure') or {}).get('code')}
        dev=_split(settings,'dev',scoped,recorded,model);selection=_split(settings,'selection',scoped,recorded,model)
        issues=[]
        if not candidate:issues.append({'code':'CANDIDATE_NOT_REGISTERED'})
        elif scope not in relations:issues.append({'code':'BENCHMARK_NOT_REGISTERED'})
        if latest and not okay and latest['state'] in BLOCKED:issues.append({'code':smoke['failure_code'] or 'SMOKE_NOT_PASSED','task_id':latest['id']})
        for split,count in [('dev',dev),('selection',selection)]:
            if count['missing'] and count['failed_task_ids']:
                issues.append({'code':'MEASUREMENT_GAPS','split':split,'task_ids':count['failed_task_ids']})
        complete=scope in relations and okay and dev['complete'] and selection['complete']
        active=any(task['state'] in ACTIVE for task in scoped)
        closed=bool(candidate and candidate.get('status') in CLOSED)
        partial=bool(dev['valid'] or selection['valid'])
        state='closed' if closed else 'complete' if complete else 'running' if active else 'blocked' if issues else 'partial' if partial else 'unstarted'
        action=('Owner closed this candidate; preserve its status and original results' if closed else 'No further coverage required' if complete else
                'Register this shared artifact for the required benchmark' if scope not in relations else
                'Await current tasks and inspect their recorded results' if active else
                'Mandatory baseline gap: diagnose and recover only invalid or missing samples under the same conditions' if mandatory else
                'Owner must diagnose or explicitly dispose of this scope; do not retry failed trials automatically' if issues else
                'Continue or explicitly pause remaining DEV; selection is required only for the final shortlist' if partial else
                'Enqueue the fixed benchmark smoke and measurement batches')
        rows.append({'scope':scope,'model':model,'registered':scope in relations,
            'artifact_sha256':relations.get(scope,{}).get('artifact_sha256'),
            'smoke':smoke,'dev':dev,'selection':selection,'selection_required':selection_required,
            'state':state,'currentissues':issues,'required_action':action})
    complete=bool(rows) and all(row['registered'] and row['smoke']['state']=='passed' and row['dev']['complete'] and row['selection']['complete'] for row in rows)
    state='closed' if candidate and candidate.get('status') in CLOSED else 'complete' if complete else 'running' if any(row['state']=='running' for row in rows) else 'blocked' if any(row['state']=='blocked' for row in rows) else 'partial' if any(row['state']=='partial' for row in rows) else 'unstarted'
    return {'candidate_id':candidate_id,'artifact':(candidate or {}).get('artifact'),
        'artifact_sha256':(candidate or {}).get('artifact_sha256') or next((r['artifact_sha256'] for r in rows if r['artifact_sha256']),None),
        'state':state,'disposition':(candidate or {}).get('status'),'coverage_complete':complete,'scopes':rows,
        'selection_required':selection_required,'dev_complete':bool(rows) and all(r['dev']['complete'] for r in rows),
        'implementation_task_ids':[t['id'] for t in own if t['kind'] in {'proposal','development','repair'}]}


def projection(store,config):
    algorithm,scopes=_settings(config)
    if algorithm is None:return {'mode':'legacy'}
    tasks=store.tasks();evaluations=measurement_rows(store,config);candidates={row['id']:row for row in store.candidates()}
    current=store.meta('current_algorithm_candidate',algorithm.get('current_candidate_id'));baseline=algorithm.get('baseline_candidate_id')
    history=[task for task in tasks if task['kind']=='smoke' and task.get('candidate_id') not in {current,baseline}]
    counts=Counter(task['state'] for task in history)
    from .pipeline import seal_selection
    return seal_selection({'mode':'shared','current_candidate_id':current,'baseline_candidate_id':baseline,'required_scopes':scopes,
        'current':_candidate(store,config,current,scopes,tasks,evaluations,candidates),
        'baseline':_candidate(store,config,baseline,scopes,tasks,evaluations,candidates),
        'history':{'candidate_count':sum(cid not in {current,baseline} for cid in candidates),
            'smoke':{'task_count':len(history),'passed':sum(bool(passed(t.get('result') or {})) and t['state']=='done' for t in history),
                'failed':sum((t.get('result') or {}).get('smoke_review',{}).get('verdict')=='fail' for t in history),
                'unavailable':counts['unavailable'],'cancelled':counts['cancelled']},
            'scope_counts':dict(Counter(task['scope'] for task in history))}}, store, config)


def enqueue_evaluations(store,config,candidate_id,key):
    algorithm,scopes=_settings(config)
    if algorithm is None:raise ValueError('Shared algorithm mode is required')
    if pipeline_enabled(config):raise ValueError('Baseline-first pipeline uses partial DEV stages and a frozen final shortlist')
    if not isinstance(key,str) or not key.strip():raise ValueError('A stable evaluation key is required')
    candidates={row['id']:row for row in store.candidates()};candidate=candidates.get(candidate_id)
    if not candidate:raise ValueError('Unknown shared candidate')
    if candidate.get('status') in CLOSED:raise ValueError('Closed candidate cannot be evaluated')
    registered={row['scope'] for row in store.db.execute('SELECT scope FROM candidate_benchmarks WHERE candidate_id=?',(candidate_id,))}
    if not set(scopes).issubset(registered):raise ValueError('Shared candidate is missing required benchmark registrations')
    plan=[]
    for scope in scopes:
        settings=config['search']['scopes'][scope]
        # Validate every benchmark before creating the first smoke or batch.
        binding_for(store,candidate_id,scope,config)
        for split in ('dev','selection'):
            options=settings if split=='dev' else settings.get('selection',{})
            units=options.get('episodes',[])
            if not units or len({u['episode_id'] for u in units})!=len(units):raise ValueError('Fixed split needs distinct configured episodes')
            size=options.get('batch_size',settings.get('batch_size',6))
            if type(size) is not int or size<1:raise ValueError('Batch size must be a positive integer')
            for start in range(0,len(units),size):
                spec=deepcopy(settings['executor']);spec.update(model=settings['model'],split=split,units=deepcopy(units[start:start+size]))
                if split=='selection' and options.get('timeout_seconds') is not None:spec['timeout_seconds']=options['timeout_seconds']
                if 'argv' in spec:spec['argv']=[str(value).replace('{job_file}','{attempt_dir}/job.json') for value in spec['argv']]
                spec.pop('max_attempts',None)
                plan.append((scope,split,start//size,spec))
    fingerprint=hashlib.sha256(json.dumps({'candidate_id':candidate_id,'artifact_sha256':candidate.get('artifact_sha256'),'plan':plan},sort_keys=True,separators=(',',':')).encode()).hexdigest()
    receipt_key='algorithm-evaluations:'+hashlib.sha256(key.encode()).hexdigest()
    previous=store.meta(receipt_key)
    if previous and previous['fingerprint']!=fingerprint:raise ValueError('Evaluation key already names another frozen plan')
    if previous and previous.get('complete'):return {**previous,'deduplicated':True}
    if store.meta('status') in {'paused','stopped','finished','completed','cancelled'}:raise ValueError('Inactive run cannot enqueue evaluations')
    if config.get('deadline') is not None and time.time()>=epoch(config['deadline']):raise ValueError('Run deadline has elapsed')
    with store.transaction():
        existing=store.meta(receipt_key)
        if existing and existing['fingerprint']!=fingerprint:raise ValueError('Evaluation key already names another frozen plan')
        store.set_meta(receipt_key,{'candidate_id':candidate_id,'fingerprint':fingerprint,'complete':False,'tasks':[]})
    tasks=[];dev_ids={scope:[] for scope in scopes}
    for scope,split,index,spec in plan:
        if store.meta('status') in {'paused','stopped','finished','completed','cancelled'}:raise ValueError('Run stopped while preparing evaluations')
        if config.get('deadline') is not None and time.time()>=epoch(config['deadline']):raise ValueError('Run deadline elapsed while preparing evaluations')
        identifier=store.enqueue('evaluate',spec,scope=scope,candidate_id=candidate_id,
            dependencies=dev_ids[scope] if split=='selection' else [],
            dedupe_key=f'algorithm-plan:{fingerprint}:{scope}:{split}:{index}',max_attempts=1)
        tasks.append({'id':identifier,'scope':scope,'split':split})
        if split=='dev':dev_ids[scope].append(identifier)
    receipt={'candidate_id':candidate_id,'fingerprint':fingerprint,'complete':True,'tasks':tasks}
    with store.transaction():store.set_meta(receipt_key,receipt)
    return {**receipt,'deduplicated':bool(previous)}


def enqueue_stage(store, config, candidate_id, key, *, split='dev', target_count=None,
                  gpus_per_job=None, batch_size=None, active_episodes=None, scope=None, priority=0):
    """Persist a fixed-cohort prefix, then resume its idempotent task creation.

    Measurement identities are reserved independently of physical batch size.
    A crash between reservation and enqueue is resumed with the same key; a new
    key never authorizes replaying previously accepted or failed samples.
    """
    from .tree_search import ensure_schema
    ensure_schema(store)
    algorithm, scopes = _settings(config)
    if algorithm is None:raise ValueError('Shared algorithm mode is required')
    from . import capacity_policy
    capacity = capacity_policy.plan(store, config, candidate_id)
    capacity_values = None
    if capacity:
        capacity_values = dict(capacity['effective'])
        for name, value in (('gpus_per_job', gpus_per_job), ('batch_size', batch_size),
                            ('active_episodes', active_episodes)):
            if value is not None:capacity_values[name] = value
        gpus_per_job, batch_size, active_episodes = (
            capacity_values[name] for name in ('gpus_per_job', 'batch_size', 'active_episodes'))
    if split not in {'dev', 'selection'}:raise ValueError('Tree stages support DEV or explicitly nominated selection')
    if scope is not None and scope not in scopes:raise ValueError('Stage scope must be a required benchmark')
    if scope is not None and split != 'dev':raise ValueError('Selection nomination must cover every required benchmark')
    if not isinstance(key, str) or not key.strip():raise ValueError('A stable stage key is required')
    if target_count is not None and (type(target_count) is not int or target_count < 1):raise ValueError('Stage target must be positive')
    scheduling = {'gpus_per_job': gpus_per_job, 'batch_size': batch_size, 'active_episodes': active_episodes}
    for label, value in scheduling.items():
        if value is not None and (type(value) is not int or value < 1):raise ValueError(label + ' must be positive')
    if gpus_per_job is not None or active_episodes is not None:
        from .candidate_scope import tree_conditions
        if not tree_conditions(config):raise ValueError('Dynamic placement requires a new tree scientific conditions epoch')
    if gpus_per_job is not None:
        from .resource_policy import snapshot
        ceiling = snapshot(store.root, config).get('max_gpus')
        if ceiling is None or gpus_per_job > ceiling:raise ValueError('Job request exceeds the user GPU ceiling')
    scheduling_revision = hashlib.sha256(json.dumps(scheduling, sort_keys=True).encode()).hexdigest()
    candidate = next((c for c in store.candidates() if c['id'] == candidate_id), None)
    if not candidate or candidate['status'] in CLOSED:raise ValueError('Unknown or closed shared candidate')
    requested_scope = scope
    bindings = {};plans = [];coverage = {}
    tasks = store.tasks();evaluations = measurement_rows(store, config)
    for scope in scopes:
        settings = config['search']['scopes'][scope]
        bindings[scope] = binding_for(store, candidate_id, scope, config)
        require_dispatch_admission(store, config, 'evaluate', candidate_id, scope, {'split': split})
        options = settings if split == 'dev' else settings.get('selection', {})
        units = options.get('episodes', [])
        if not units or len({u['episode_id'] for u in units}) != len(units):raise ValueError('Fixed stage needs distinct configured episodes')
        default_target = config.get('tree_search', {}).get('initial_batch_size', settings.get('batch_size', 6))
        target = (min(default_target, len(units)) if pipeline_enabled(config) and split == 'dev'
                  and candidate_id != algorithm['baseline_candidate_id'] else len(units)) if target_count is None else min(target_count, len(units))
        window = capacity_policy.measurement_window(capacity_values) if capacity_values else None
        mode = 'explicit' if target_count is not None else 'configured'
        if target_count is None and window is not None and split == 'dev' and candidate_id != algorithm['baseline_candidate_id']:
            # Grow from the already committed prefix, not from the old fixed
            # six-item seed. Failed/cancelled measurements are not replayed.
            committed = {u['episode_id'] for t in tasks if t['kind'] == 'evaluate' and t['candidate_id'] == candidate_id
                and t['scope'] == scope and t['spec'].get('split', 'dev') == split for u in t['spec'].get('units', [])}
            committed.update(r['episode_id'] for r in evaluations if r['candidate_id'] == candidate_id and r['scope'] == scope and r['split'] == split)
            committed.update(r['episode_id'] for r in store.db.execute('SELECT episode_id FROM tree_measurements WHERE candidate_id=? AND scope=? AND split=?', (candidate_id, scope, split)))
            frontier = max((i + 1 for i, u in enumerate(units) if u['episode_id'] in committed), default=0)
            target = min(len(units), frontier + window)
            mode = capacity_policy.COVERAGE_POLICY
        coverage[scope] = {'mode': mode, 'target_count': target,
                           'planned': len(units), 'execution_window': window}
        size = batch_size or config.get('tree_search', {}).get('batch_size', options.get('batch_size', settings.get('batch_size', 6)))
        if type(size) is not int or size < 1:raise ValueError('Batch size must be positive')
        if split == 'selection':
            expected = {u['episode_id'] for u in settings.get('episodes', [])}
            valid = {r['episode_id'] for r in evaluations if r['candidate_id'] == candidate_id and r['scope'] == scope
                     and r['model'] == settings['model'] and r['split'] == 'dev' and r['valid'] and r['comparable']}
            if not expected or not expected.issubset(valid):raise ValueError('Selection requires complete comparable DEV in every benchmark')
        plans.append((scope, settings, options, units[:target], size))
    # Validate all scientific bindings even when only one DEV prerequisite is
    # available. A scope selects dispatch, never a separate algorithm lineage.
    fingerprint_body = {'candidate': candidate_id, 'split': split, 'target': target_count,
        'bindings': bindings, 'scheduling': scheduling, **({'priority': priority} if priority else {})}
    if requested_scope is not None:
        plans = [plan for plan in plans if plan[0] == requested_scope]
        fingerprint_body['scope'] = requested_scope
    fingerprint = hashlib.sha256(json.dumps(fingerprint_body, sort_keys=True).encode()).hexdigest()
    receipt_key = 'tree-stage:' + hashlib.sha256(key.encode()).hexdigest()
    with store.transaction():
        previous = store.meta(receipt_key)
        if previous and previous['fingerprint'] != fingerprint:raise ValueError('Stage key already names another frozen measurement')
        if previous and previous.get('complete'):return {k:v for k,v in {**previous, 'deduplicated': True}.items() if k != 'descriptors'}
        if store.meta('status') in {'paused','stopped','finished','completed','cancelled'}:raise ValueError('Inactive run cannot enqueue a stage')
        if config.get('deadline') is not None and time.time() >= epoch(config['deadline']):raise ValueError('Run deadline has elapsed')
        if not previous:
            descriptors = []
            for scope, settings, options, units, size in plans:
                # Existing legacy tasks are also durable commitments, including
                # unavailable attempts. Changing a caller key cannot rerun them.
                committed = {u['episode_id'] for t in tasks if t['kind'] == 'evaluate' and t['candidate_id'] == candidate_id
                    and t['scope'] == scope and t['spec'].get('split', 'dev') == split for u in t['spec'].get('units', [])}
                committed.update(r['episode_id'] for r in evaluations if r['candidate_id'] == candidate_id and r['scope'] == scope and r['split'] == split)
                committed.update(r['episode_id'] for r in store.db.execute('SELECT episode_id FROM tree_measurements WHERE candidate_id=? AND scope=? AND split=?', (candidate_id, scope, split)))
                fresh = [u for u in units if u['episode_id'] not in committed]
                for start in range(0, len(fresh), size):
                    batch = deepcopy(fresh[start:start + size]);spec = deepcopy(settings['executor'])
                    spec.update(model=settings['model'], split=split, units=batch)
                    if gpus_per_job is not None:
                        if spec.get('kind') != 'mdak':raise ValueError('GPU placement requires an md_ai_kit executor')
                        spec['gpus'] = gpus_per_job;spec.setdefault('job', {})['num_gpus'] = gpus_per_job
                    if active_episodes is not None:
                        if not spec.get('batch', {}).get('infra', {}).get('enabled'):raise ValueError('Active episode capacity requires the native infra bridge')
                        spec['batch']['infra']['max_active_episodes'] = active_episodes
                    actual_plan = {'gpus_per_job': spec.get('gpus', 0), 'batch_size': size,
                                   'infra': deepcopy(spec.get('batch', {}).get('infra', {}))}
                    if capacity_values:
                        actual_plan = capacity_policy.apply(spec, capacity_values, size)
                        actual_plan['capacity_reference_revision'] = capacity['reference']['revision']
                        actual_plan['capacity_decision'] = capacity['decision']
                        actual_plan['capacity_review_due'] = capacity['review_due']
                        actual_plan['planned_units'] = len(batch)
                        actual_plan['runnable_window'] = min(active_episodes, len(batch))
                    spec['scheduling_plan'] = actual_plan
                    spec['scheduling_plan']['coverage'] = coverage[scope]
                    spec['scheduling_plan_revision'] = hashlib.sha256(json.dumps(actual_plan, sort_keys=True).encode()).hexdigest()
                    if split == 'selection' and options.get('timeout_seconds') is not None:spec['timeout_seconds'] = options['timeout_seconds']
                    if 'argv' in spec:spec['argv'] = [str(v).replace('{job_file}', '{attempt_dir}/job.json') for v in spec['argv']]
                    spec.pop('max_attempts', None)
                    identity = hashlib.sha256(json.dumps([candidate_id, bindings[scope], split, batch], sort_keys=True).encode()).hexdigest()
                    descriptors.append({'scope': scope, 'split': split, 'spec': spec, 'key': 'tree-measurement:' + identity})
                    for unit in batch:
                        store.db.execute('INSERT INTO tree_measurements(candidate_id,scope,split,episode_id,plan_key,task_id) VALUES(?,?,?,?,?,NULL)',
                                         (candidate_id, scope, split, unit['episode_id'], receipt_key))
            previous = {'candidate_id': candidate_id, 'split': split, 'target_count': target_count, 'fingerprint': fingerprint,
                        'complete': False, 'descriptors': descriptors, 'tasks': [], 'key': receipt_key,
                        'scheduling_plan': scheduling, 'scheduling_plan_revision': scheduling_revision,
                        'coverage': coverage}
            if requested_scope is not None:previous['scope'] = requested_scope
            store.set_meta(receipt_key, previous)
            store.event('tree_stage_reserved', candidate_id=candidate_id, split=split, target_count=target_count, plan_key=receipt_key)
            if split == 'selection':store.set_meta('tree_selection_nomination:' + candidate_id, {'key': receipt_key, 'at': time.time()})
    created = []
    for descriptor in previous['descriptors']:
        if store.meta('status') in {'paused','stopped','finished','completed','cancelled'}:raise ValueError('Run stopped while preparing stage')
        if config.get('deadline') is not None and time.time() >= epoch(config['deadline']):raise ValueError('Run deadline elapsed while preparing stage')
        tid = store.enqueue('evaluate', descriptor['spec'], scope=descriptor['scope'], candidate_id=candidate_id,
                            dedupe_key=descriptor['key'], max_attempts=1, priority=priority)
        created.append({'id': tid, 'scope': descriptor['scope'], 'split': split})
        with store.transaction():
            for unit in descriptor['spec']['units']:
                store.db.execute('UPDATE tree_measurements SET task_id=? WHERE candidate_id=? AND scope=? AND split=? AND episode_id=? AND plan_key=?',
                                 (tid, candidate_id, descriptor['scope'], split, unit['episode_id'], receipt_key))
    receipt = {**previous, 'complete': True, 'tasks': created}
    with store.transaction():
        store.set_meta(receipt_key, receipt)
        store.event('tree_stage_enqueued', candidate_id=candidate_id, split=split, task_ids=[r['id'] for r in created])
    return {k:v for k,v in {**receipt, 'deduplicated': False}.items() if k != 'descriptors'}
