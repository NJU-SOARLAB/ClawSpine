"""Durable shared-tree intent on the existing task store; no second controller."""
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import time

from .candidate_scope import SHARED_SCOPE, binding_for, is_shared, required_scopes
from .store import dump, epoch
from . import shared_search
from .pipeline import (measurement_rows, comparable_measurements, require_design_open,
                       require_dispatch_admission, enabled as pipeline_enabled)

POLICY = 'shared_tree_v1'
STATES = {'proposed', 'accepted', 'implementing', 'materialized', 'deferred', 'rejected', 'blocked'}
SCHEMA = (
    '''CREATE TABLE IF NOT EXISTS tree_proposals(
    id TEXT PRIMARY KEY,research_task_id TEXT NOT NULL,source_index INTEGER NOT NULL,
    parent_candidate_id TEXT,body TEXT NOT NULL,state TEXT NOT NULL,disposition_reason TEXT NOT NULL,
    implementation_task_id TEXT,candidate_id TEXT,created_at REAL NOT NULL,updated_at REAL NOT NULL,
    UNIQUE(research_task_id,source_index))''',
    '''CREATE TABLE IF NOT EXISTS tree_decisions(
    id TEXT PRIMARY KEY,request_key TEXT UNIQUE NOT NULL,decision_index INTEGER NOT NULL,
    facts_revision TEXT NOT NULL,plan TEXT NOT NULL,state TEXT NOT NULL,result TEXT,created_at REAL NOT NULL)''',
    '''CREATE TABLE IF NOT EXISTS tree_nodes(
    candidate_id TEXT PRIMARY KEY,state TEXT NOT NULL,reason TEXT NOT NULL,inspiration_ids TEXT NOT NULL,updated_at REAL NOT NULL)''',
    '''CREATE TABLE IF NOT EXISTS tree_measurements(
    candidate_id TEXT NOT NULL,scope TEXT NOT NULL,split TEXT NOT NULL,episode_id TEXT NOT NULL,
    plan_key TEXT NOT NULL,task_id TEXT,PRIMARY KEY(candidate_id,scope,split,episode_id))''',
)


def ensure_schema(store):
    # execute, rather than executescript, preserves an enclosing Store transaction.
    for statement in SCHEMA:store.db.execute(statement)


def enabled(config):
    return is_shared(config) and bool(config.get('tree_search', {}).get('enabled'))


def _active(store, config):
    if not enabled(config):raise ValueError('Shared tree search is not enabled')
    if store.meta('status') in {'paused', 'stopped', 'finished', 'completed', 'cancelled'}:raise ValueError('Inactive run cannot dispatch tree work')
    if config.get('deadline') is not None and time.time() >= epoch(config['deadline']):raise ValueError('Run deadline has elapsed')


def _hash(value):
    return hashlib.sha256(dump(value).encode()).hexdigest()


def proposals(store):
    ensure_schema(store)
    return [{**dict(row), 'body': json.loads(row['body']), 'title': json.loads(row['body']).get('title') or json.loads(row['body']).get('hypothesis', '')}
            for row in store.db.execute('SELECT * FROM tree_proposals ORDER BY created_at,id')]


def import_review(store, config, task_id):
    """Hook after a research result was validated and durably finished."""
    ensure_schema(store)
    if not enabled(config):return {'enabled': False, 'proposal_ids': []}
    task = store.task(task_id)
    review = (task or {}).get('result') or {}
    if not task or task['kind'] != 'research' or task['state'] != 'done' or review.get('outcome') != 'completed':
        raise ValueError('Import requires a completed research result')
    items = (review.get('research_review') or {}).get('proposals')
    if not isinstance(items, list):raise ValueError('Research result has no proposal list')
    nodes = {c['id'] for c in store.candidates()};required = set(required_scopes(config));prepared = []
    for index, body in enumerate(items):
        if not isinstance(body, dict) or set(body.get('benchmark_scopes', [])) != required:raise ValueError('A tree proposal must cover all configured benchmarks')
        if any(not isinstance(body.get(k), str) or not body[k].strip() for k in ('hypothesis', 'implementation_outline', 'validation', 'falsification')):
            raise ValueError('Proposal needs a mechanism, implementation and falsifiable validation')
        parent = body.get('parent_candidate_id', body.get('parent_id'))
        if parent is not None and parent not in nodes:raise ValueError('Proposal names an unknown source parent')
        references = body.get('inspiration_ids', [])
        if not isinstance(references, list) or any(cid not in nodes for cid in references):raise ValueError('Unknown inspiration candidate')
        identifier = 'p-' + _hash([task_id, index, body])[:24]
        prepared.append((identifier, index, parent, body))
    with store.transaction():
        for identifier, index, parent, body in prepared:
            old = store.db.execute('SELECT * FROM tree_proposals WHERE research_task_id=? AND source_index=?', (task_id, index)).fetchone()
            if old:
                if old['id'] != identifier:raise ValueError('A completed proposal source changed; retain the original report')
                continue
            now = time.time()
            store.db.execute('INSERT INTO tree_proposals VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                (identifier, task_id, index, parent, dump(body), 'proposed', 'Awaiting owner decision' if parent else 'Owner must select an explicit source parent', None, None, now, now))
            store.event('tree_proposal_imported', task_id, proposal_id=identifier, parent_candidate_id=parent)
    return {'proposal_ids': [p[0] for p in prepared], 'research_task_id': task_id}


def set_proposal(store, config, proposal_id, state, reason, parent_candidate_id=None):
    ensure_schema(store)
    if state not in {'proposed', 'accepted', 'deferred', 'rejected', 'blocked'} or not reason.strip():raise ValueError('Proposal disposition needs a state and reason')
    with store.transaction():
        row = store.db.execute('SELECT * FROM tree_proposals WHERE id=?', (proposal_id,)).fetchone()
        if not row:raise ValueError('Unknown proposal')
        if row['state'] in {'implementing', 'materialized'}:raise ValueError('An implemented proposal keeps its source and task identity')
        parent = parent_candidate_id or row['parent_candidate_id']
        if parent and not any(c['id'] == parent and c['scope'] == SHARED_SCOPE for c in store.candidates()):raise ValueError('Unknown shared parent')
        if state == 'accepted' and not parent:raise ValueError('Choose an explicit parent before accepting a proposal')
        store.db.execute('UPDATE tree_proposals SET state=?,disposition_reason=?,parent_candidate_id=?,updated_at=? WHERE id=?',
                         (state, reason, parent, time.time(), proposal_id))
        store.event('tree_proposal_disposition', proposal_id=proposal_id, state=state, reason=reason, parent_candidate_id=parent)
    return next(p for p in proposals(store) if p['id'] == proposal_id)


def implement(store, config, proposal_id, reason='Owner accepted this proposal'):
    ensure_schema(store);_active(store, config)
    require_design_open(store, config)
    with store.transaction():
        row = store.db.execute('SELECT * FROM tree_proposals WHERE id=?', (proposal_id,)).fetchone()
        if not row:raise ValueError('Unknown proposal')
        if row['implementation_task_id']:
            return {'proposal_id': proposal_id, 'task_id': row['implementation_task_id'], 'state': row['state'], 'deduplicated': True}
        if row['state'] not in {'proposed', 'accepted'}:raise ValueError('Resume or accept this proposal before implementation')
        parent = next((c for c in store.candidates() if c['id'] == row['parent_candidate_id']), None)
        if not parent or parent['status'] != 'active':raise ValueError('Implementation requires an explicit open shared parent')
        for scope in required_scopes(config):binding_for(store, parent['id'], scope, config)
        body = json.loads(row['body']);settings = config.get('tree_search', {})
        route = settings.get('implementation') or config.get('agent_native', {})
        route = {k: route[k] for k in ('provider','profile','model','reasoning_effort') if k in route}
        if any(not isinstance(route.get(k), str) or not route[k] for k in ('provider','profile','model','reasoning_effort')):
            raise ValueError('Implementation requires an explicit outer model route')
        prompt = Path(__file__).with_name('proposal.md').read_text()
        prompt += '\nAccepted shared-tree proposal (one code parent; references supply experience):\n' + dump({
            'proposal_id': proposal_id, 'parent_candidate_id': parent['id'], 'proposal': body,
            'required_benchmarks': required_scopes(config)})
        spec = {**route, 'kind': 'codex', 'prompt': prompt, 'gpus': 0, 'timeout_seconds': None,
                'resource_class': 'implementation', 'resource_key': 'tree-proposal:' + proposal_id,
                'tree_proposal_id': proposal_id, 'research': True, 'web_search': True,
                'final_response_file': True, 'estimated_seconds': settings.get('implementation_estimated_seconds', 300)}
        binary = config.get('agent_native', {}).get('codex_binary')
        if binary:spec['codex_binary'] = binary
        from .task_profile import bind
        spec = bind(spec, config)
        task_id = store._enqueue_record('proposal', spec, scope=SHARED_SCOPE, candidate_id=parent['id'],
            dedupe_key='tree-implementation:' + proposal_id, max_attempts=1)
        store.db.execute("UPDATE tree_proposals SET state='implementing',implementation_task_id=?,disposition_reason=?,updated_at=? WHERE id=?",
                         (task_id, reason, time.time(), proposal_id))
        store.event('tree_implementation_enqueued', task_id, proposal_id=proposal_id, parent_candidate_id=parent['id'])
    return {'proposal_id': proposal_id, 'task_id': task_id, 'state': 'implementing', 'deduplicated': False}


def resume_implementation_route(store, config, task_id, reason):
    """Explicitly continue a released owner-cancelled local task on its current role route."""
    ensure_schema(store);_active(store, config)
    if not isinstance(reason,str) or not reason.strip():raise ValueError('Supply a route continuation reason')
    task=store.task(task_id)
    if not task or task['kind']!='proposal' or not task['spec'].get('tree_proposal_id'):
        raise ValueError('Expected an existing tree implementation')
    from .ai_routes import ROUTE_FIELDS
    route=config.get('tree_search',{}).get('implementation') or config.get('agent_native',{})
    route={k:route[k] for k in ROUTE_FIELDS if k in route}
    if task['state'] in {'ready','running'} and all(task['spec'].get(k)==route.get(k) for k in ROUTE_FIELDS):
        return {'task_id':task_id,'state':task['state'],'route':route,'deduplicated':True}
    store.resume(task_id,implementation_route=route,reason=reason)
    return {'task_id':task_id,'state':'ready','route':route,'deduplicated':False}


def mark_implementation_resumed(store, task_id, reason='Original implementation resumed; prior attempts retained'):
    """Reconcile the durable proposal with its same ready/running task atomically."""
    if not store.db.in_transaction:raise ValueError('Implementation reconciliation requires a transaction')
    task=store.task(task_id)
    if not task or task['kind']!='proposal' or not task['spec'].get('tree_proposal_id'):return None
    if task['state'] not in {'ready','running'}:return None
    identifier=task['spec']['tree_proposal_id']
    if not store.db.execute("SELECT 1 FROM sqlite_master WHERE name='tree_proposals'").fetchone():
        raise ValueError('Tree proposal state is missing')
    proposal=store.db.execute('SELECT * FROM tree_proposals WHERE id=?',(identifier,)).fetchone()
    if (not proposal or proposal['implementation_task_id']!=task_id or
            proposal['parent_candidate_id']!=task['candidate_id']):
        raise ValueError('Resumed implementation does not match its proposal/source parent')
    if proposal['state']=='materialized':raise ValueError('A materialized proposal cannot rerun its original implementation')
    if proposal['state']!='blocked':return None
    store.db.execute("UPDATE tree_proposals SET state='implementing',disposition_reason=?,updated_at=? WHERE id=?",
        (reason,time.time(),identifier))
    receipt={'proposal_id':identifier,'implementation_task_id':task_id,'parent_candidate_id':task['candidate_id'],
        'task_state':task['state'],'recorded_attempts':task['attempts'],'previous_state':proposal['state'],
        'previous_reason':proposal['disposition_reason'],'reason':reason}
    store.event('tree_implementation_resumed',task_id,**receipt)
    return receipt


def materialize(store, config, task_id):
    """Hook after Store.finish; candidate registration remains Store's job."""
    ensure_schema(store)
    task = store.task(task_id)
    if not task or not task['spec'].get('tree_proposal_id'):return None
    if task['state'] in {'ready', 'running'}:return None
    identifier = task['spec']['tree_proposal_id'];result = task.get('result') or {};cid = result.get('candidate_id')
    with store.transaction():
        row = store.db.execute('SELECT * FROM tree_proposals WHERE id=?', (identifier,)).fetchone()
        if not row or row['implementation_task_id'] != task_id:raise ValueError('Implementation identity does not match proposal')
        if row['state'] == 'materialized':return {'proposal_id': identifier, 'candidate_id': row['candidate_id'], 'deduplicated': True}
        state = 'materialized' if task['state'] == 'done' and cid else 'blocked'
        if state == 'materialized':
            candidate = next((c for c in store.candidates() if c['id'] == cid), None)
            if not candidate:raise ValueError('Materialization must refer to a registered candidate')
            if candidate['parent_id'] != row['parent_candidate_id'] and not result.get('candidate_reused'):
                raise ValueError('Materialized candidate has another source parent')
            body = json.loads(row['body']);refs = body.get('inspiration_ids', [])
            store.db.execute('INSERT OR IGNORE INTO tree_nodes VALUES(?,?,?,?,?)', (cid, 'active', 'New shared candidate awaits measurement', dump(refs), time.time()))
        reason = 'Frozen candidate registered' if state == 'materialized' else (task.get('failure') or {}).get('code', 'Implementation did not produce a candidate')
        store.db.execute('UPDATE tree_proposals SET state=?,candidate_id=?,disposition_reason=?,updated_at=? WHERE id=?',
                         (state, cid, reason, time.time(), identifier))
        store.event('tree_proposal_materialized' if cid else 'tree_proposal_blocked', task_id, proposal_id=identifier, candidate_id=cid, reason=reason)
    return {'proposal_id': identifier, 'candidate_id': cid, 'state': state}


def _facts(store, config):
    ensure_schema(store)
    candidates = store.candidates();tasks = store.tasks();evaluations = measurement_rows(store, config)
    scoped = {s: config['search']['scopes'][s] for s in required_scopes(config)}
    by_task = {t['id']: t for t in tasks};node_states = {r['candidate_id']: dict(r) for r in store.db.execute('SELECT * FROM tree_nodes')}
    stats = shared_search.summarize(candidates, evaluations, scoped)
    initial = config.get('tree_search', {}).get('initial_batch_size')
    increment = config.get('tree_search', {}).get('batch_size')
    for cidrow in candidates:
        cid = cidrow['id'];own = [t for t in tasks if t.get('candidate_id') == cid]
        from .capacity_policy import plan as capacity_plan
        capacity = capacity_plan(store, config, cid)
        window = capacity['dev_measurement_window'] if capacity else None
        state = node_states.get(cid, {})
        cidrow.update(tree_state=state.get('state', 'active'), tree_reason=state.get('reason', ''), inspiration_ids=json.loads(state.get('inspiration_ids', '[]')))
        covered = {};scheduled = {};first = {}
        for scope, settings in scoped.items():
            expected = [u['episode_id'] for u in settings.get('episodes', [])]
            count = window or initial or settings.get('batch_size', 6)
            if type(count) is not int or count < 1:raise ValueError('Initial batch size must be positive')
            first[scope] = min(count, len(expected))
            valid = {r['episode_id'] for r in evaluations if r['candidate_id'] == cid and r['scope'] == scope and r['split'] == 'dev'
                     and r['model'] == settings['model'] and r['valid'] and r.get('comparable') is not False}
            covered[scope] = sum(ep in valid for ep in expected)
            committed = {u['episode_id'] for t in own if t['kind'] == 'evaluate' and t['scope'] == scope and t['spec'].get('split','dev') == 'dev' for u in t['spec'].get('units', [])}
            committed.update(r['episode_id'] for r in store.db.execute("SELECT episode_id FROM tree_measurements WHERE candidate_id=? AND scope=? AND split='dev'", (cid, scope)))
            scheduled[scope] = sum(ep in committed or ep in valid for ep in expected)
        cidrow['initial_complete'] = all(covered[s] >= first[s] for s in scoped)
        cidrow['remaining'] = any(scheduled[s] < len(scoped[s].get('episodes', [])) for s in scoped)
        superseded = set(store.meta('superseded_tasks', []))
        unresolved = []
        for task in own:
            if task['id'] in superseded or task['state'] not in {'unavailable','failed','waiting_external'}:continue
            if task['kind'] == 'smoke':
                from .smoke import passed
                if any(t['kind'] == 'smoke' and t['scope'] == task['scope'] and t['state'] == 'done'
                       and t['updated_at'] >= task['updated_at'] and passed(t.get('result') or {}) for t in own):continue
                unresolved.append(task['id'])
            elif task['kind'] == 'evaluate' and task['spec'].get('split', 'dev') == 'dev':
                valid = {r['episode_id'] for r in evaluations if r['candidate_id'] == cid and r['scope'] == task['scope']
                    and r['model'] == task['spec'].get('model') and r['split'] == 'dev' and r['valid'] and r.get('comparable') is not False}
                if any(u['episode_id'] not in valid for u in task['spec'].get('units', [])):unresolved.append(task['id'])
        cidrow['measurement_blocked'] = bool(unresolved)
        cidrow['unresolved_task_ids'] = unresolved
        stage = min((scheduled[s] for s in scoped if scheduled[s] < len(scoped[s].get('episodes', []))), default=0)
        step = window or increment or min((s.get('batch_size', 6) for s in scoped.values()), default=6)
        if type(step) is not int or step < 1:raise ValueError('Tree batch size must be positive')
        cidrow['target_count'] = min(max((len(s.get('episodes', [])) for s in scoped.values()), default=0),
            max(first.values(), default=step) if not cidrow['initial_complete'] else stage + step)
        latest = max([t['updated_at'] for t in own if t['kind'] == 'evaluate'] or [cidrow['created_at']])
        cidrow['starved'] = time.time() - latest > config.get('tree_search', {}).get('starvation_seconds', 1800)
        cidrow['dev_coverage'] = {s: {'valid': covered[s], 'scheduled': scheduled[s], 'planned': len(scoped[s].get('episodes', [])),
            'successes': stats['own'][cid][s]['success']} for s in scoped}
    return candidates, tasks, evaluations, scoped, stats


def facts_revision(store, config):
    candidates, tasks, evaluations, scoped, _ = _facts(store, config)
    from .capacity_policy import reference as capacity_reference, KEY as capacity_key, COVERAGE_POLICY
    capacity = {'coverage_policy': COVERAGE_POLICY, 'reference': capacity_reference(store.root, config),
                'decisions': {c['id']:store.meta(capacity_key + c['id']) for c in candidates}}
    # UI/heartbeat/model-detection events must not move the random sequence.
    return _hash({'policy': config.get('tree_search', {}), 'execution_capacity': capacity,
        'candidates': [{k:c.get(k) for k in ('id','parent_id','status','artifact_sha256','tree_state')} for c in candidates],
        'tasks': [{k:t.get(k) for k in ('id','state','candidate_id','kind')} for t in tasks if t['kind'] in {'proposal','repair','evaluate','smoke'}],
        'evaluations': [{k:r.get(k) for k in ('id','valid','success','condition_id')} for r in evaluations if r['split'] == 'dev'],
        'proposals': [{k:p.get(k) for k in ('id','state','parent_candidate_id','implementation_task_id')} for p in proposals(store)],
        'index': store.meta('tree_decision_index', 0),
        'reservations': [dict(r) for r in store.db.execute('SELECT * FROM tree_measurements ORDER BY candidate_id,scope,split,episode_id')]})


def plan(store, config, max_actions=2):
    ensure_schema(store);_active(store, config)
    if type(max_actions) is not int or not 1 <= max_actions <= 64:raise ValueError('Plan action count must be between 1 and 64')
    candidates, tasks, evaluations, scopes, _ = _facts(store, config)
    if pipeline_enabled(config):
        from .pipeline import baseline_coverage
        baseline = config['algorithm']['baseline_candidate_id']
        ready = baseline_coverage(store, config)['coverage_complete']
        for candidate in candidates:
            if candidate['id'] == baseline or not ready:candidate['remaining'] = False
        if store.meta('pipeline_shortlist'):
            return {'policy_version': config.get('tree_search', {}).get('policy_version', POLICY),
                    'decision_index': store.meta('tree_decision_index', 0),
                    'facts_revision': facts_revision(store, config), 'actions': [], 'reason': 'final_shortlist_frozen'}
    proposal_rows = proposals(store)
    pending = [{'action':'evaluate','candidate_id':t['candidate_id']} for t in tasks if t['kind'] in {'evaluate','smoke'} and t['state'] in {'ready','running','waiting_external'}]
    pending += [{'action':'expand','proposal_id':p['id'],'candidate_id':p['parent_candidate_id']} for p in proposal_rows if p['state'] == 'implementing']
    index = store.meta('tree_decision_index', 0);policy = config.get('tree_search', {}).get('policy_version', POLICY)
    expansion_index = sum(p['state'] in {'implementing','materialized'} for p in proposal_rows)
    actions = []
    for offset in range(max_actions):
        choice = shared_search.choose(candidates, evaluations, scopes, proposal_rows,
            seed=f'{config.get("id")}:{policy}:{index}:{offset}', pending=pending,
            options={**config.get('tree_search', {}), 'expansion_index': expansion_index,
                     'allow_partial_parents': pipeline_enabled(config)})
        if choice is None:break
        if choice['action'] == 'evaluate':
            from .capacity_policy import plan as capacity_plan
            capacity = capacity_plan(store, config, choice['candidate_id'])
            if capacity:
                choice.update({key:capacity['effective'][key] for key in
                               ('gpus_per_job', 'batch_size', 'active_episodes')})
        actions.append(choice);pending.append(choice)
        if choice['action'] == 'expand':expansion_index += 1
    return {'policy_version': policy, 'decision_index': index, 'facts_revision': facts_revision(store, config), 'actions': actions}


def accept_plan(store, config, proposed, key, reason):
    ensure_schema(store);_active(store, config)
    if not isinstance(key, str) or not key.strip() or not reason.strip():raise ValueError('Plan acceptance needs a stable key and reason')
    if not isinstance(proposed, dict) or not isinstance(proposed.get('actions'), list):raise ValueError('Invalid tree plan')
    for action in proposed['actions']:
        if action.get('action') not in {'evaluate','expand'}:raise ValueError('Unsupported tree action')
    with store.transaction():
        prior = store.db.execute('SELECT * FROM tree_decisions WHERE request_key=?', (key,)).fetchone()
        if prior:
            if json.loads(prior['plan']) != proposed:raise ValueError('Plan key already names another decision')
            if prior['state'] == 'accepted':return {**json.loads(prior['result']), 'deduplicated': True}
            identifier = prior['id']
        else:
            if proposed.get('facts_revision') != facts_revision(store, config) or proposed.get('decision_index') != store.meta('tree_decision_index', 0):
                raise ValueError('Tree plan is stale; inspect current facts and plan again')
            identifier = 'd-' + _hash([config.get('id'), key])[:24]
            store.db.execute('INSERT INTO tree_decisions VALUES(?,?,?,?,?,?,?,?)',
                (identifier, key, proposed['decision_index'], proposed['facts_revision'], dump(proposed), 'preparing', None, time.time()))
            store.set_meta('tree_decision_index', proposed['decision_index'] + 1)
            store.event('tree_plan_reserved', decision_id=identifier, reason=reason, actions=proposed['actions'])
    # Each intent is durable before creating tasks. Resume this same decision
    # after interruption; per-proposal and per-measurement identities prevent
    # duplicate execution. Store.enqueue owns its own preparation transactions.
    receipts = []
    from .algorithm_coverage import enqueue_stage
    for offset, action in enumerate(proposed['actions']):
        if action['action'] == 'expand':receipts.append(implement(store, config, action['proposal_id'], reason))
        else:receipts.append(enqueue_stage(store, config, action['candidate_id'], identifier + ':' + str(offset),
                                         split=action.get('split','dev'), target_count=action.get('target_count'),
                                         gpus_per_job=action.get('gpus_per_job'), batch_size=action.get('batch_size'),
                                         active_episodes=action.get('active_episodes')))
    result = {'decision_id': identifier, 'actions': proposed['actions'], 'receipts': receipts, 'reason': reason}
    with store.transaction():
        store.db.execute("UPDATE tree_decisions SET state='accepted',result=? WHERE id=?", (dump(result), identifier))
        store.event('tree_plan_accepted', decision_id=identifier, reason=reason)
    return {**result, 'deduplicated': False}


def set_node(store, config, candidate_id, state, reason):
    ensure_schema(store)
    if state not in {'active','dormant'} or not reason.strip():raise ValueError('Node state needs active/dormant and a reason')
    candidate = next((c for c in store.candidates() if c['id'] == candidate_id), None)
    if not candidate or candidate['status'] != 'active':raise ValueError('Unknown or closed candidate')
    if pipeline_enabled(config) and candidate_id == config['algorithm']['baseline_candidate_id'] and state != 'active':
        raise ValueError('Baseline is a mandatory measurement obligation, not a dormant search branch')
    if state == 'dormant' and any(t['candidate_id'] == candidate_id and t['state'] in {'ready','running'} for t in store.tasks()):
        raise ValueError('Settle accepted work before making a branch dormant')
    with store.transaction():
        store.db.execute("INSERT INTO tree_nodes VALUES(?,?,?,?,?) ON CONFLICT(candidate_id) DO UPDATE SET state=excluded.state,reason=excluded.reason,updated_at=excluded.updated_at",
                         (candidate_id, state, reason, '[]', time.time()))
        store.event('tree_node_disposition', candidate_id=candidate_id, state=state, reason=reason)
    return {'candidate_id': candidate_id, 'state': state, 'reason': reason}


def set_champion(store, config, candidate_id, reason):
    from .algorithm_coverage import _candidate
    ensure_schema(store)
    if not reason.strip():raise ValueError('Champion choice needs a comparison reason')
    candidates, tasks, evaluations, scopes, _ = _facts(store, config)
    nodes = {c['id']: c for c in candidates}
    row = _candidate(store, config, candidate_id, list(scopes), tasks, evaluations, nodes)
    if not row['coverage_complete'] or nodes[candidate_id]['status'] != 'active':raise ValueError('Champion requires complete comparable DEV and selection with passed smoke')
    receipt = None
    if pipeline_enabled(config):
        from .pipeline import comparisons, baseline_coverage
        shortlist = store.meta('pipeline_shortlist', {})
        if candidate_id not in shortlist.get('candidate_ids', []):raise ValueError('Champion requires a frozen final shortlist')
        if not baseline_coverage(store, config)['coverage_complete']:raise ValueError('Champion requires a complete baseline')
        receipt = [r for r in comparisons(store, config) if r['candidate_id'] == candidate_id and r['split'] == 'selection']
        if len(receipt) != len(scopes) or not all(r['complete'] and r['comparable'] for r in receipt):
            raise ValueError('Champion requires complete same-condition baseline pairs')
        for scope in scopes:require_dispatch_admission(store, config, 'evaluate', candidate_id, scope, {'split': 'selection'})
    with store.transaction():
        store.set_meta('tree_champion', {'candidate_id': candidate_id, 'reason': reason, 'at': time.time(),
                                       **({'comparison_receipt': receipt} if receipt is not None else {})})
        store.event('tree_champion_selected', candidate_id=candidate_id, reason=reason)
    return {'candidate_id': candidate_id, 'reason': reason}


def projection(store, config):
    if not enabled(config):return {'enabled': False}
    candidates, tasks, evaluations, scopes, stats = _facts(store, config)
    from .algorithm_coverage import _candidate
    by_id = {c['id']:c for c in candidates};nodes = []
    for candidate in candidates:
        cid = candidate['id'];coverage = _candidate(store, config, cid, list(scopes), tasks, evaluations, by_id)
        state = 'closed' if candidate['status'] != 'active' else candidate['tree_state']
        if state == 'active':state = 'running' if any(t['candidate_id'] == cid and t['state'] in {'ready','running'} for t in tasks) else 'blocked' if candidate['measurement_blocked'] else 'measured' if candidate['initial_complete'] else 'unstarted'
        nodes.append({'candidate_id': cid, 'parent_id': candidate['parent_id'], 'state': state, 'reason': candidate['tree_reason'],
            'inspiration_ids': candidate['inspiration_ids'], 'coverage': coverage, 'dev_coverage': candidate['dev_coverage'],
            'own': stats['own'][cid], 'clade': stats['clade'][cid], 'selection_nominated': bool(store.meta('tree_selection_nomination:' + cid)),
            'initial_complete': candidate['initial_complete'], 'remaining': candidate['remaining'],
            'unresolved_task_ids': candidate['unresolved_task_ids']})
    rows = proposals(store)
    from .pipeline import seal_selection
    return seal_selection({'enabled': True, 'policy_version': config.get('tree_search', {}).get('policy_version', POLICY),
        'champion_id': store.meta('tree_champion', {}).get('candidate_id'), 'champion': store.meta('tree_champion'),
        'baseline_id': config.get('algorithm', {}).get('baseline_candidate_id'),
        'frontier': [n for n in nodes if n['state'] not in {'dormant','closed'}], 'nodes': nodes,
        'proposals': [{k:p[k] for k in ('id','parent_candidate_id','title','state','disposition_reason','implementation_task_id','candidate_id','research_task_id')} for p in rows],
        'decision_index': store.meta('tree_decision_index', 0),
        'missing_recoveries': [json.loads(r[0]) for r in store.db.execute("SELECT value FROM meta WHERE key LIKE 'tree_missing_retry:%' ORDER BY key")],
        'unfinished_decisions': [dict(r) for r in store.db.execute("SELECT id,request_key,state FROM tree_decisions WHERE state<>'accepted' ORDER BY created_at")],
        'statistics': {k:v for k,v in stats.items() if k not in {'own','clade'}}}, store, config)


def adopt(store, config, proposal_id, reason):
    """Recover a released implementation's source with real CPU preparation.

    The source identity comes only from the proposal's original finished attempt.
    Original task/failure/result records remain untouched; no paid generation or
    navigation execution is repeated.
    """
    from .candidate import manifest
    from .native_contract import prepare_candidate
    ensure_schema(store)
    if not enabled(config) or not reason.strip():raise ValueError('Tree adoption requires an enabled tree and a concrete reason')
    proposal = next((p for p in proposals(store) if p['id'] == proposal_id), None)
    if not proposal or not proposal.get('implementation_task_id'):raise ValueError('Proposal has no recorded implementation')
    receipt_key = 'tree_adoption:' + proposal_id
    previous = store.meta(receipt_key)
    if previous:
        from .recovery import supersede_adopted_work, verified_tree_adoption
        original=store.task(proposal['implementation_task_id'])
        if not verified_tree_adoption(store,original):raise ValueError('Recorded adoption no longer has a matching candidate and validation receipt')
        with store.transaction():supersede_adopted_work(store,original)
        return {**previous, 'deduplicated': True}
    if proposal['state'] == 'materialized':
        return {'proposal_id': proposal_id, 'candidate_id': proposal['candidate_id'], 'deduplicated': True}
    task = store.task(proposal['implementation_task_id'])
    if (not task or task['kind'] != 'proposal' or task['spec'].get('tree_proposal_id') != proposal_id
            or task['candidate_id'] != proposal['parent_candidate_id']):raise ValueError('Proposal and implementation source identities disagree')
    if task['state'] not in {'done','failed','unavailable','cancelled'}:raise ValueError('Implementation must be terminal before adoption')
    raw = store.db.execute('SELECT * FROM attempts WHERE task_id=? ORDER BY number DESC LIMIT 1', (task['id'],)).fetchone()
    if not raw or raw['ended_at'] is None:raise ValueError('Implementation attempt is still active or missing')
    result = json.loads(raw['result'] or '{}');release = result.get('release') or {}
    if not any(release.get(k) is True for k in ('process_group_released','local_process_group_released')):
        raise ValueError('Implementation process release must be confirmed before adoption')
    source = store.root / 'attempts' / raw['id'] / 'source'
    if not source.is_dir() or source.resolve() != source:raise ValueError('Original attempt source is missing or redirected')
    captured = manifest(source);scopes = required_scopes(config)
    for scope in scopes:binding_for(store, proposal['parent_candidate_id'], scope, config)
    preparation = config['search']['scopes'][scopes[0]].get('candidate_preparation', {})
    directory = store.root / 'reports' / 'tree-adoptions' / proposal_id
    directory.mkdir(parents=True, exist_ok=True)
    validation = prepare_candidate(source, directory, **preparation)
    if validation is None:
        validation = {'status':'passed','kind':'prompt_only_manifest','candidate_sha256':captured['sha256'],
                      'model_calls':0,'gpu_submissions':0,'note':'No native plugins to register'}
        (directory/'candidate-preparation.json').write_text(json.dumps(validation,indent=2)+'\n')
    if manifest(source)['sha256'] != captured['sha256']:raise ValueError('Implementation source changed during CPU validation')
    existing = store.db.execute('SELECT candidate_id FROM candidate_benchmarks WHERE artifact_sha256=? LIMIT 1', (captured['sha256'],)).fetchone()
    candidate_id = existing[0] if existing else 'c-' + task['id'].removeprefix('t-')
    if not existing:
        store.add_candidate(candidate_id, source, parent_id=proposal['parent_candidate_id'], proposal=proposal['body']['hypothesis'])
    validation_path = directory/'candidate-preparation.json'
    receipt = {'proposal_id':proposal_id,'implementation_task_id':task['id'],'attempt_id':raw['id'],
        'candidate_id':candidate_id,'candidate_reused':bool(existing),'source':str(source),
        'source_sha256':captured['sha256'],'validation_receipt':str(validation_path),
        'validation_receipt_sha256':hashlib.sha256(validation_path.read_bytes()).hexdigest(),
        'original_failure':(task.get('failure') or {}).get('code'),'reason':reason,'adopted_at':time.time()}
    with store.transaction():
        prior = store.meta(receipt_key)
        if prior:return {**prior,'deduplicated':True}
        current = store.db.execute('SELECT implementation_task_id FROM tree_proposals WHERE id=?', (proposal_id,)).fetchone()
        if current[0] != task['id']:raise ValueError('Proposal implementation changed during adoption')
        store.db.execute("UPDATE tree_proposals SET state='materialized',candidate_id=?,disposition_reason=?,updated_at=? WHERE id=?",
            (candidate_id, 'Recovered existing engineering artifact: '+reason, time.time(), proposal_id))
        store.db.execute('INSERT OR IGNORE INTO tree_nodes VALUES(?,?,?,?,?)',
            (candidate_id,'active','Recovered implementation awaits its own smoke/DEV',dump(proposal['body'].get('inspiration_ids',[])),time.time()))
        store.set_meta(receipt_key,receipt)
        store.event('tree_artifact_adopted',task['id'],**receipt)
        from .recovery import supersede_adopted_work
        supersede_adopted_work(store,task)
    return {**receipt,'deduplicated':False}



def restore_unstarted(store, config, task_id, reason):
    """Restore a cancelled measurement before its first execution, by same ID.

    Preserve the spec, cohort reservations and cancellation journal. Only an
    already-passed equivalent smoke may replace a cancelled prerequisite.
    Actual attempts, recorded samples and failed smokes cannot use this path.
    """
    from .smoke import connection_task, passed, runtime_identity
    ensure_schema(store);_active(store, config)
    if not isinstance(reason, str) or not reason.strip():raise ValueError('Restoration requires a concrete reason')
    with store.transaction():
        _active(store, config)
        task = store.task(task_id)
        if not task or task['kind'] != 'evaluate' or task['spec'].get('kind') != 'mdak':
            raise ValueError('Restoration requires an md_ai_kit evaluation')
        key = 'tree_unstarted_restoration:' + task_id
        previous = store.meta(key)
        if previous:
            if previous['spec_sha256'] != _hash(task['spec']):raise ValueError('Restored scientific spec changed')
            return {**previous, 'state': task['state'], 'deduplicated': True}
        if task['state'] != 'cancelled' or task['attempts'] != 0 or task.get('result') is not None:
            raise ValueError('Only cancelled measurements with no execution can be restored')
        if store.db.execute('SELECT 1 FROM attempts WHERE task_id=?', (task_id,)).fetchone():
            raise ValueError('An execution attempt already exists; preserve it')
        candidate = next((c for c in store.candidates() if c['id'] == task['candidate_id']), None)
        if not candidate or candidate['status'] != 'active':raise ValueError('Closed candidates cannot be restored')
        binding = binding_for(store, task['candidate_id'], task['scope'], config, task['spec'])
        if binding != task['spec'].get('algorithm_binding'):raise ValueError('Scientific binding changed')
        spec = task['spec'];split = spec.get('split', 'dev')
        settings = config['search']['scopes'][task['scope']]
        options = settings if split == 'dev' else settings.get('selection', {})
        if split == 'selection':
            for scope in required_scopes(config):
                required = {u['episode_id'] for u in config['search']['scopes'][scope].get('episodes', [])}
                valid = {r['episode_id'] for r in comparable_measurements(store, config) if r['candidate_id'] == task['candidate_id']
                         and r['scope'] == scope and r['model'] == config['search']['scopes'][scope]['model']
                         and r['split'] == 'dev' and r['valid'] and r.get('comparable') is not False}
                if not required or not required.issubset(valid):raise ValueError('Selection requires complete comparable DEV')
        frozen = {u['episode_id']:u for u in options.get('episodes', [])}
        expected = {u['episode_id'] for u in spec['units']}
        if any(frozen.get(u['episode_id']) != u for u in spec['units']):raise ValueError('Frozen cohort changed')
        recorded = [r for r in store.evaluations() if r['candidate_id'] == task['candidate_id']
                    and r['scope'] == task['scope'] and r['model'] == spec['model'] and r['split'] == split
                    and r['episode_id'] in expected]
        if recorded:raise ValueError('Recorded samples cannot be restored as unstarted')
        for other in store.tasks():
            if other['id'] == task_id or other['kind'] != 'evaluate':continue
            if (other['candidate_id'] == task['candidate_id'] and other['scope'] == task['scope']
                    and other['spec'].get('model') == spec['model'] and other['spec'].get('split','dev') == split
                    and expected.intersection(u['episode_id'] for u in other['spec'].get('units', []))):
                raise ValueError('Another task already owns overlapping samples')
        dependencies = [];replacements = [];smokes = 0
        for identifier in task['dependencies']:
            dep = store.task(identifier)
            if not dep:raise ValueError('Original prerequisite is missing')
            if dep['kind'] != 'smoke':
                if dep['state'] != 'done':raise ValueError('Original prerequisites are not satisfied')
                dependencies.append(identifier);continue
            if dep['candidate_id'] != task['candidate_id'] or dep['scope'] != task['scope']:
                raise ValueError('Original smoke is bound to another candidate or scope')
            signature = runtime_identity(dep['scope'], dep['spec'])
            matching = [t for t in store.tasks() if t['kind'] == 'smoke' and t['candidate_id'] == dep['candidate_id']
                        and t['scope'] == dep['scope'] and runtime_identity(t['scope'],t['spec']) == signature]
            authoritative = connection_task(matching)
            if not authoritative or authoritative['state'] != 'done' or not passed(authoritative.get('result')):
                raise ValueError('Original equivalent smoke has not passed; do not rerun its failure')
            if authoritative['id'] != identifier and dep['state'] != 'cancelled':
                raise ValueError('Only a cancelled duplicate prerequisite can be replaced')
            dependencies.append(authoritative['id']);smokes += 1
            if authoritative['id'] != identifier:replacements.append({'original':identifier,'restored':authoritative['id']})
        if not smokes:raise ValueError('Restoration must retain an independently passed smoke')
        now = time.time()
        receipt = {'task_id':task_id,'candidate_id':task['candidate_id'],'scope':task['scope'],
                   'spec_sha256':_hash(spec),'previous_dependencies':task['dependencies'],
                   'dependencies':list(dict.fromkeys(dependencies)),'replacements':replacements,
                   'reason':reason,'at':now,'same_task_id':True,'attempts':0,'original_reservations_preserved':True}
        store.db.execute("UPDATE tasks SET state='ready',dependencies=?,available_at=?,updated_at=? WHERE id=?",
                         (dump(receipt['dependencies']),now,now,task_id))
        store.set_meta(key,receipt)
        store.event('tree_unstarted_measurement_restored',task_id,**{k:v for k,v in receipt.items() if k!='task_id'})
        return {**receipt,'state':'ready','deduplicated':False}


def retry_missing(store, config, task_id, reason):
    """Explicitly queue only absent valid samples under the original conditions.

    This operation does not execute a worker, change the original task/attempt,
    free its sample reservation, or transplant results into another foundation.
    """
    ensure_schema(store);_active(store, config)
    if not isinstance(reason,str) or not reason.strip():raise ValueError('Missing-sample recovery needs a concrete reason')
    with store.transaction():
        _active(store, config)
        task = store.task(task_id)
        if not task or task['kind'] != 'evaluate' or task['spec'].get('kind') != 'mdak':
            raise ValueError('Missing-sample recovery requires an md_ai_kit evaluation task')
        if task['state'] not in {'unavailable','failed'} or (task.get('result') or {}).get('outcome') != 'infra_error':
            raise ValueError('Only a finished infrastructure-failed evaluation can recover missing samples')
        if (task.get('failure') or {}).get('code')=='RESULT_COLLECTION_FAILED':
            raise ValueError('Recover the original collected result first; a collection failure does not prove native samples were missing')
        if pipeline_enabled(config):
            chain = set();cursor = task
            while cursor['spec'].get('tree_missing_recovery'):
                if cursor['id'] in chain:raise ValueError('Missing-sample recovery lineage cycle')
                chain.add(cursor['id'])
                cursor = store.task(cursor['spec']['tree_missing_recovery']['source_task_id'])
                if not cursor:raise ValueError('Missing-sample recovery source is missing')
            if len(chain) >= config.get('pipeline', {}).get('max_missing_recoveries', 2):
                raise ValueError('Missing-sample recovery chain exhausted; diagnose and record the unresolved gap')
        raw = store.db.execute('SELECT * FROM attempts WHERE task_id=? ORDER BY number DESC LIMIT 1', (task_id,)).fetchone()
        if not raw or raw['ended_at'] is None:raise ValueError('The source evaluation attempt must have ended')
        result = json.loads(raw['result'] or '{}')
        reconciled = store.meta('remote_reconciliation:' + raw['id'], {})
        if not (result.get('release', {}).get('scheduler_released') is True or reconciled.get('terminal') is True):
            raise ValueError('Confirm the original scheduler allocation is released before recovering samples')
        candidate = next((c for c in store.candidates() if c['id'] == task['candidate_id']), None)
        if not candidate or candidate['status'] != 'active':raise ValueError('Unknown or closed candidate cannot recover measurements')
        # This checks the original model, source, cohort, runtime/foundation and
        # scientific executor against the still-frozen benchmark binding.
        binding = binding_for(store, task['candidate_id'], task['scope'], config, task['spec'])
        if task['spec'].get('algorithm_binding') != binding:raise ValueError('Original scientific binding is missing or changed')
        key = 'tree_missing_retry:' + task_id + ':' + raw['id']
        def in_flight(other):
            if not other:return False
            if other['state'] in {'ready','running','waiting_external'}:return True
            if other['spec'].get('kind')!='mdak' or not other['attempts']:return False
            attempt=store.db.execute('SELECT id,result FROM attempts WHERE task_id=? AND number=?',
                (other['id'],other['attempts'])).fetchone()
            if not attempt:return True
            release=json.loads(attempt['result'] or '{}').get('release',{})
            return not (release.get('scheduler_released') is True or release.get('execution_not_started') is True
                or store.meta('remote_reconciliation:'+attempt['id'],{}).get('terminal') is True)
        previous = store.meta(key)
        if previous:
            if previous.get('source_spec_sha256')!=_hash(task['spec']) or previous.get('source_result_sha256')!=hashlib.sha256(raw['result'].encode()).hexdigest():
                raise ValueError('Original recovery source facts changed')
            recovered = store.task(previous['recovery_task_id']) if previous.get('recovery_task_id') else None
            if previous.get('recovery_task_id'):
                if not recovered or recovered['spec'].get('tree_missing_recovery', {}).get('source_attempt_id') != raw['id']:
                    raise ValueError('Recorded missing-sample recovery task is missing or mismatched')
                return {**previous,'deduplicated':True,'recovery_state':recovered['state']}
            waiting = [identifier for identifier in previous.get('active_recovery_task_ids', [])
                if in_flight(store.task(identifier))]
            if waiting or not previous.get('excluded_active_episode_ids'):
                return {**previous,'deduplicated':True,
                    'recovery_state':'waiting_existing_recovery' if waiting else 'nothing_to_queue'}
            # No task was created while another attempt owned the missing work.
            # Once it settles, recompute coverage instead of retaining a stale
            # wait forever. The earlier wait remains in the event journal.
        spec = deepcopy(task['spec']);units = spec.get('units') or []
        if not units:raise ValueError('Original evaluation has no frozen units')
        split = spec.get('split', 'dev');expected = {unit['episode_id'] for unit in units}
        valid = {row['episode_id'] for row in comparable_measurements(store, config) if row['candidate_id'] == task['candidate_id']
            and row['scope'] == task['scope'] and row['model'] == spec['model'] and row['split'] == split and row['valid']}
        active = set();active_tasks = []
        for other in store.tasks():
            if (other['kind'] == 'evaluate' and in_flight(other)
                    and other['candidate_id'] == task['candidate_id'] and other['scope'] == task['scope']
                    and other['spec'].get('model') == spec['model'] and other['spec'].get('split','dev') == split
                    and other['spec'].get('algorithm_binding') == binding):
                overlap = expected.intersection(u['episode_id'] for u in other['spec'].get('units', []))
                if overlap:active.update(overlap);active_tasks.append(other['id'])
        missing = [unit for unit in units if unit['episode_id'] not in valid and unit['episode_id'] not in active]
        receipt = {'source_task_id':task_id,'source_attempt_id':raw['id'],'candidate_id':task['candidate_id'],
            'scope':task['scope'],'model':spec['model'],'split':split,'scientific_binding':binding,
            'missing_episode_ids':[unit['episode_id'] for unit in missing],
            'excluded_valid_episode_ids':sorted(expected & valid),'excluded_active_episode_ids':sorted(expected & active),
            'active_recovery_task_ids':active_tasks,'reason':reason,'created_at':time.time(),
            'source_result_sha256':hashlib.sha256(raw['result'].encode()).hexdigest(),
            'source_spec_sha256':_hash(task['spec']),'original_reservation_preserved':True,'recovery_task_id':None,
            'recomputed_after_wait':bool(previous)}
        if missing:
            if spec.get('run_id') or spec.get('job_id') or raw['id'] in dump(spec):
                raise ValueError('Original spec has a fixed execution identity; a new attempt must use the frozen identity placeholders')
            dependencies = list(task['dependencies'])
            if any((store.task(dep) or {}).get('state') != 'done' for dep in dependencies):
                raise ValueError('The original smoke/preflight dependencies are not satisfied')
            spec['units'] = missing
            spec['tree_missing_recovery'] = {k:receipt[k] for k in ('source_task_id','source_attempt_id','source_result_sha256','reason')}
            binding_for(store, task['candidate_id'], task['scope'], config, spec)
            identifier = store._enqueue_record('evaluate', spec, scope=task['scope'],candidate_id=task['candidate_id'],
                dependencies=dependencies,dedupe_key=key,max_attempts=1,priority=task['priority'])
            receipt['recovery_task_id'] = identifier
        store.set_meta(key,receipt)
        store.event('tree_missing_samples_recovery',task_id,**receipt)
        return {**receipt,'deduplicated':False,'recovery_state':'ready' if missing else 'waiting_existing_recovery' if active else 'nothing_to_queue'}
