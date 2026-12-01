"""One read-only fact projection consumed by dashboard, reports and exports."""
from collections import defaultdict
import hashlib
import json
import os
import fcntl
import time
from pathlib import Path

from .store import dump, utc


_MEMORY_STATUS_CACHE = {}


def memory_status(settings):
    """Free health/file projection; bounded cache avoids network I/O per idle tick."""
    key = dump(settings)
    previous = _MEMORY_STATUS_CACHE.get(key)
    if previous and time.monotonic() - previous[0] < 60:return previous[1]
    try:
        from .memory_accounting import status_snapshot
        config = json.loads(Path(settings['config_file']).read_text()) if settings.get('config_file') else settings
        binding_file = settings.get('usage_binding_file') or config.get('usage_binding_file')
        binding = json.loads(Path(binding_file).read_text()) if binding_file else None
        value = status_snapshot(config, binding=binding)
    except Exception as error:
        value = {'backend':'hindsight', 'service':{'available':False,'error_type':type(error).__name__},
                 'limitations':['Memory status unavailable; experiment facts and Dashboard remain available.']}
    _MEMORY_STATUS_CACHE[key] = (time.monotonic(), value)
    return value


def phase_readiness(smoke_checks, config):
    """Display latest exact scope/model smoke facts; never an additional launch gate."""
    checks = []
    for scope, settings in config.get('search', {}).get('scopes', {}).items():
        matching = [row for row in smoke_checks if row['scope'] == scope and row.get('model') == settings['model']]
        current = max(matching, key=lambda row: row.get('updated_at') or '', default={})
        state = current.get('state', 'pending')
        # A finished task or elapsed phase window is not a Codex pass.
        if state == 'passed' and current.get('verdict') != 'pass':
            state = 'uncertain'
        checks.append({'id': scope, 'label': settings.get('benchmark', scope) + ' / ' + settings['model'],
                       'scope': scope, 'model': settings['model'], 'state': state,
                       'task_id': current.get('task_id'), 'verdict': current.get('verdict'),
                       'summary': current.get('summary'), 'updated_at': current.get('updated_at'),
                       'evidence': {'reviewer': current.get('reviewer', {}), 'checks': current.get('checks', {}),
                                    'artifacts': current.get('evidence', {})}})
    passed = sum(row['state'] == 'passed' for row in checks)
    state = ('not_configured' if not checks else 'ready' if passed == len(checks) else
             'blocked' if any(row['state'] in {'failed', 'uncertain', 'unavailable'} for row in checks) else
             'running' if any(row['state'] in {'running', 'codex_check'} for row in checks) else 'pending')
    return {'state': state, 'summary': f'{passed} / {len(checks)} 个配置范围的最新 Codex 冒烟检查通过；不代表完整迭代或成绩提升。',
            'updated_at': max((row['updated_at'] for row in checks if row['updated_at']), default=None),
            'source': 'latest controller smoke review per configured scope/model',
            'clock_implies_approval': False, 'controls_phase_transition': False, 'checks': checks}


def snapshot(store, config):
    from .ai_routes import effective_config
    from .candidate_scope import candidate_scopes, is_shared
    config = effective_config(config)
    # A transaction gives every view the same database revision.
    with store.transaction():
        tasks = store.tasks()
        candidates = store.candidates()
        if config.get('pipeline',{}).get('enabled'):
            from .pipeline import measurement_rows
            evaluations = measurement_rows(store,config)
        else:
            evaluations = store.evaluations()
        usage_rows = [dict(r) for r in store.db.execute('SELECT * FROM usage')]
        attempts = [dict(r) for r in store.db.execute('SELECT * FROM attempts')]
        events = [dict(r) for r in store.db.execute('SELECT * FROM events ORDER BY id DESC LIMIT 100')]
        status = store.meta('status', 'ready')
        decision = store.meta('last_search', {})
        handoff = store.meta('phase_handoff')
    groups = {}
    def group(candidate, scope, model, split):
        key = (candidate, scope, model, split)
        return groups.setdefault(key, {'candidate_id': candidate, 'scope': scope, 'model': model, 'split': split,
                                      'planned_ids': set(), 'attempted_ids': set(), 'pending_ids': set(),
                                      'terminal_ids': set(), 'cancelled_ids': set(),
                                      'valid_rows': {}, 'infra_failures': 0})
    for candidate in candidates:
        for scope in candidate_scopes(store, candidate):
            definition = config.get('search', {}).get('scopes', {}).get(scope)
            if definition:
                g = group(candidate['id'], scope, definition['model'], 'dev')
                g['planned_ids'].update(u['episode_id'] for u in definition['episodes'])
                if is_shared(config):
                    g = group(candidate['id'], scope, definition['model'], 'selection')
                    g['planned_ids'].update(u['episode_id'] for u in definition.get('selection',{}).get('episodes',[]))
    for task in tasks:
        spec = task['spec']
        if task['kind'] != 'evaluate':
            continue
        g = group(task['candidate_id'], task['scope'], spec.get('model', 'unknown'), spec.get('split', 'dev'))
        for unit in spec.get('units', []):
            g['planned_ids'].add(unit['episode_id'])
            if task['attempts']:
                g['attempted_ids'].add(unit['episode_id'])
            if task['state'] in {'ready', 'running'}:
                g['pending_ids'].add(unit['episode_id'])
            elif task['state'] in {'done', 'failed', 'unavailable', 'cancelled'}:
                g['terminal_ids'].add(unit['episode_id'])
                if task['state'] == 'cancelled':
                    g['cancelled_ids'].add(unit['episode_id'])
    for row in evaluations:
        g = group(row['candidate_id'], row['scope'], row['model'], row['split'])
        g['attempted_ids'].add(row['episode_id'])
        if row.get('comparable') is False:
            g['incomparable_results'] = g.get('incomparable_results',0) + 1
        elif row['valid']:
            # Earliest valid measurement wins; retries cannot turn a measured failure into a win.
            g['valid_rows'].setdefault(row['episode_id'], row)
        else:
            g['infra_failures'] += 1
    for attempt in attempts:
        task = next(t for t in tasks if t['id'] == attempt['task_id'])
        result = json.loads(attempt['result']) if attempt['result'] else {}
        if task['kind'] == 'evaluate' and result.get('outcome') == 'infra_error' and not result.get('evaluations'):
            spec = task['spec']
            group(task['candidate_id'], task['scope'], spec.get('model', 'unknown'), spec.get('split', 'dev'))['infra_failures'] += 1
    results = []
    for g in groups.values():
        valid = list(g.pop('valid_rows').values())
        planned = g.pop('planned_ids'); attempted = g.pop('attempted_ids'); pending = g.pop('pending_ids')
        valid_ids = {row['episode_id'] for row in valid}
        ended = (g.pop('terminal_ids') | valid_ids) - pending
        unmeasured = ended - valid_ids
        cancelled = g.pop('cancelled_ids') & unmeasured
        sealed = g['split'] == 'holdout' and not config.get('reveal_holdout', False)
        successes = sum(row['success'] for row in valid)
        results.append({**g, 'planned': len(planned), 'valid': len(valid), 'successes': None if sealed else successes,
                        'failures': None if sealed else len(valid) - successes,
                        'sr': successes / len(valid) if valid and not sealed else None,
                        'unrun': len(planned - attempted), 'pending': len(pending), 'sealed': sealed,
                        'terminal': len(ended), 'unmeasured_terminal': len(unmeasured),
                        'cancelled': len(cancelled), 'unavailable': len(unmeasured - cancelled),
                        'execution_complete': bool(planned) and ended == planned,
                        'complete': bool(planned) and len(valid) == len(planned)})
    comparisons = []
    for scope, setting in config.get('search', {}).get('scopes', {}).items():
        fixed = setting.get('selection', {})
        ids = {u['episode_id'] for u in fixed.get('episodes', [])}
        baseline = fixed.get('baseline_id')
        if not ids or not baseline:continue
        rows = [e for e in evaluations if e['scope'] == scope and e['model'] == setting['model'] and e['split'] == 'selection' and e['valid'] and e.get('comparable') is not False and e['episode_id'] in ids]
        by_candidate = defaultdict(dict)
        for row in rows:by_candidate[row['candidate_id']].setdefault(row['episode_id'], row)
        for candidate in candidates:
            if scope not in candidate_scopes(store,candidate) or candidate['id'] == baseline:continue
            control = by_candidate[baseline]; treatment = by_candidate[candidate['id']]
            paired = set(control) & set(treatment)
            complete = paired == ids
            control_sr = sum(control[i]['success'] for i in ids) / len(ids) if complete else None
            candidate_sr = sum(treatment[i]['success'] for i in ids) / len(ids) if complete else None
            comparisons.append({'scope': scope, 'model': setting['model'], 'baseline_id': baseline, 'candidate_id': candidate['id'],
                                'planned_pairs': len(ids), 'valid_pairs': len(paired), 'complete': complete,
                                'baseline_sr': control_sr, 'candidate_sr': candidate_sr,
                                'delta_sr': candidate_sr - control_sr if complete else None,
                                'promotion': False, 'basis': 'fixed selection; complete pairs only'})
    usage = {}
    for row in usage_rows:
        key = (row['provider'], row['model'])
        g = usage.setdefault(key, {'provider': key[0], 'model': key[1], 'input_tokens': 0, 'output_tokens': 0,
                                  'cached_input_tokens': 0, 'cost_cny': 0, 'unknown_requests': 0, 'unpriced_requests': 0, 'requests': 0,
                                  'missing_input_tokens_requests': 0, 'missing_output_tokens_requests': 0, 'missing_cached_input_tokens_requests': 0})
        g['requests'] += 1
        if row['input_tokens'] is None or row['output_tokens'] is None:
            g['unknown_requests'] += 1
        for field in ['input_tokens', 'output_tokens', 'cached_input_tokens']:
            g[field] += row[field] or 0
            if row[field] is None:g['missing_' + field + '_requests'] += 1
        if row['cost_cny'] is None:
            g['unpriced_requests'] += 1
        else:
            g['cost_cny'] += row['cost_cny']
    for g in usage.values():
        for field in ['input_tokens', 'output_tokens', 'cached_input_tokens']:
            if g['missing_' + field + '_requests'] == g['requests']:g[field] = None
        g['known_cost_cny'] = g['cost_cny']
        if g['unpriced_requests']:
            g['cost_cny'] = None
    projected_tasks = []
    warnings = []
    smoke_checks = []
    preflight_checks = []
    for task in tasks:
        state = task['state']; spec = task['spec']
        retry_active = state in {'ready', 'running'}
        failure = None if retry_active else task['failure']
        blocked = [dep for dep in task['dependencies'] if next(t for t in tasks if t['id'] == dep)['state'] != 'done'] if state == 'ready' else []
        reason = ('Waiting for ' + ', '.join(blocked)) if blocked else (failure or {}).get('message')
        projected_tasks.append({k: task[k] for k in ['id', 'kind', 'scope', 'state', 'attempts', 'max_attempts', 'candidate_id']} |
                               {'model': spec.get('model'), 'provider': spec.get('provider'), 'blocked_reason': reason,
                                'failure': failure, 'previous_failure': task['failure'] if retry_active else None,
                                'updated_at': utc(task['updated_at'])})
        reconciliation = store.meta('remote_reconciliation:' + task['id'] + '-' + str(task['attempts']))
        if reconciliation:projected_tasks[-1]['remote_reconciliation'] = reconciliation
        if (task.get('result') or {}).get('workload_diagnostic'):
            projected_tasks[-1]['workload_diagnostic'] = task['result']['workload_diagnostic']
        if task['kind'] == 'preflight':
            result = task.get('result') or {}
            preflight_checks.append({'task_id': task['id'], 'scope': task['scope'],
                'fingerprint': spec.get('preflight_fingerprint'),
                'state': 'passed' if state == 'done' and result.get('outcome') == 'completed' else
                         'failed' if state in {'unavailable', 'cancelled', 'waiting_external'} else state,
                'checks': result.get('resource_preflight', {}).get('checks', {}),
                'failure': task['failure'], 'evidence': result.get('artifacts', {}),
                'blocks_smoke': state != 'done', 'updated_at': utc(task['updated_at'])})
        if task['kind'] == 'smoke' and spec.get('integration_smoke'):
            result = {} if retry_active else (task['result'] or {});review = result.get('smoke_review', {})
            attempt = next((a for a in reversed(attempts) if a['task_id'] == task['id']), {})
            identity = json.loads(attempt['process']) if attempt.get('process') else {}
            phase = identity.get('smoke_phase', 'body')
            displayed = ('codex_check' if phase == 'codex_check' else 'running') if state == 'running' else 'pending'
            verdict = review.get('verdict')
            if state in {'done', 'unavailable', 'cancelled', 'failed', 'waiting_external'}:
                displayed = 'passed' if state == 'done' and verdict == 'pass' else 'failed' if verdict == 'fail' else 'uncertain' if verdict == 'uncertain' else 'unavailable'
            evidence = result.get('smoke_evidence') or []
            if isinstance(evidence, dict):evidence = [evidence]
            frame = evidence[0].get('observation', {}) if evidence else {}
            scope_settings = config.get('search', {}).get('scopes', {}).get(task['scope'], {})
            smoke_checks.append({'task_id': task['id'], 'scope': task['scope'], 'benchmark': scope_settings.get('benchmark', task['scope']),
                'model': spec.get('model'), 'candidate_id': task['candidate_id'], 'state': displayed, 'verdict': verdict,
                'summary': review.get('summary') or (failure or {}).get('message'), 'checks': review.get('checks', {}),
                'reviewer': review.get('reviewer', {}), 'evidence': {**frame,
                    'bundle_file': result.get('artifacts', {}).get('smoke_evidence'), 'review_file': result.get('artifacts', {}).get('codex_check')},
                'blocks_baseline': displayed != 'passed', 'updated_at': utc(task['updated_at'])})
        if state == 'waiting_external':
            warnings.append({'task_id': task['id'], 'code': (failure or {}).get('code', 'EXTERNAL_DEPENDENCY'),
                             'message': reason, 'action': (failure or {}).get('action', 'Restore this dependency, then resume this task')})
    gpu_attempts = [a for a in attempts if a['reserved_gpu_hours'] > 0]
    for scope, settings in config.get('search', {}).get('scopes', {}).items():
        if not any(c['scope'] == scope for c in smoke_checks):
            smoke_checks.append({'task_id': None, 'scope': scope, 'benchmark': settings.get('benchmark', scope),
                'model': settings['model'], 'candidate_id': settings.get('selection', {}).get('baseline_id'),
                'state': 'pending', 'verdict': None, 'summary': '等待执行小型冒烟测试，并由外层 Codex 检查',
                'checks': {}, 'reviewer': {}, 'evidence': {}, 'blocks_baseline': True, 'updated_at': None})
    from .smoke import preflight_config
    current_preflight = []
    for scope, settings in config.get('search', {}).get('scopes', {}).items():
        configured = preflight_config(settings)
        if configured is None:continue
        fingerprint = configured[1]
        current_preflight.append(next((c for c in preflight_checks if c['scope'] == scope and c['fingerprint'] == fingerprint),
            {'task_id': None, 'scope': scope, 'fingerprint': fingerprint, 'state': 'pending',
             'checks': {}, 'evidence': {}, 'blocks_smoke': True, 'updated_at': None}))
    baseline_ids = {s.get('selection', {}).get('baseline_id') for s in config.get('search', {}).get('scopes', {}).values()}
    active_smoke = any(c['state'] in {'pending', 'running', 'codex_check'} for c in smoke_checks)
    unresolved_smoke = any(not any(c['scope']==scope and c['state']=='passed' for c in smoke_checks)
                           for scope in config.get('search', {}).get('scopes', {}))
    evaluating = [t for t in tasks if t['kind']=='evaluate' and t['state'] in {'ready','running'}]
    phase = ('finished' if status in {'finished','stopped','completed','cancelled'} else
             'resource_preflight' if any(c['blocks_smoke'] for c in current_preflight) else
             'smoke' if active_smoke or (unresolved_smoke and not evaluating) else
             'evolution' if any(t['candidate_id'] not in baseline_ids for t in evaluating) else
             'baseline' if evaluating else 'evolution' if any(t['kind'] in {'proposal','repair'} for t in tasks) else 'idle')
    payload = {'schema': 'self-evolution.v2', 'run': {'id': config['id'], 'status': status, 'deadline': config.get('deadline'), 'limits': dict(config['limits'])},
               'tasks': projected_tasks, 'candidates': candidates, 'results': sorted(results, key=lambda x: (x['scope'], x['candidate_id'], x['split'])),
               'usage': list(usage.values()), 'resources': {
                   'reserved_gpu_hours': sum(a['reserved_gpu_hours'] for a in gpu_attempts if a['ended_at'] is None),
                   'unsettled_gpu_hours_upper': sum(a['reserved_gpu_hours'] for a in gpu_attempts if a['ended_at'] is not None and a['measured_gpu_hours'] is None),
                   'measured_gpu_hours': sum(a['measured_gpu_hours'] or 0 for a in gpu_attempts),
                   'unknown_gpu_attempts': sum(a['measured_gpu_hours'] is None for a in gpu_attempts)},
               'events': [{**e, 'at': utc(e['at']), 'detail': json.loads(e['detail'])} for e in reversed(events)],
               'search': decision, 'comparisons': comparisons, 'warnings': warnings,
               'resource_preflight': {'checks': current_preflight, 'history': preflight_checks},
               'smoke_checks': smoke_checks, 'stage': {'id': phase, 'label': {'resource_preflight': '资源与数据预检', 'smoke': '基线前冒烟测试', 'baseline': '基线／固定评测', 'evolution': '进化', 'idle': '待运行','finished':'实验已结束'}[phase]}}
    if isinstance(config.get('experiment_phase'), dict):
        # The scheduler keeps meta.status=ready while it dispatches; active
        # experiment tasks provide the factual running state. Chat alone does not.
        phase_state = 'running' if status == 'ready' and any(t['state'] == 'running' and t['kind'] not in {'conversation', 'integrity'} for t in tasks) else status
        payload['experiment_phase'] = {**config['experiment_phase'], 'state': phase_state,
                                       'controller_status': status,
                                       'state_source': 'controller meta.status and running experiment tasks'}
        payload['phase_readiness'] = phase_readiness(smoke_checks, config)
        if isinstance(handoff, dict):
            payload['phase_handoff'] = handoff
            payload['phase_readiness']['handoff'] = handoff
            if handoff.get('state') == 'blocked':
                payload['phase_readiness']['state'] = 'blocked'
                payload['phase_readiness']['summary'] = '阶段交接受阻：' + str(handoff.get('reason') or '资源释放尚未确认') + '；' + payload['phase_readiness']['summary']
                payload['phase_readiness']['checks'].append({'id': 'phase_handoff', 'label': '阶段交接 / 资源释放',
                                                            'state': 'blocked', 'evidence': handoff})
                payload['warnings'].append({'code': 'PHASE_HANDOFF_BLOCKED', 'message': handoff.get('reason') or '资源释放尚未确认',
                                            'task_id': 'phase_handoff', 'action': '核验记录中的资源释放回执；不能由运行结束推断释放'})
    if config.get('billing_config'):payload['billing_config']=config['billing_config']
    if isinstance(config.get('integrity_monitor'),dict):
        payload['integrity_matching']={key:config['integrity_monitor'][key] for key in ('accepted_models','min_match_probability') if key in config['integrity_monitor']}
    from .conversation import messages
    payload['conversation'] = messages(store)
    if config.get('memory'):payload['memory'] = memory_status(config['memory'])
    from .research import projection as research_projection
    payload['controller_research'] = research_projection(store, config)
    from .heartbeat import projection as heartbeat_projection
    payload['controller_heartbeat'] = heartbeat_projection(store, config)
    if is_shared(config):
        from .algorithm_coverage import projection as algorithm_projection
        payload['algorithm_coverage'] = algorithm_projection(store, config)
    if config.get('agent_native', {}).get('enabled'):
        payload['native_controller'] = store.meta('native_controller', {})
        from .recovery import projection as recovery_projection
        payload['controller_recovery'] = recovery_projection(store, config)
        if payload['native_controller'].get('status') == 'blocked':
            error = payload['native_controller'].get('last_error') or {}
            payload['warnings'].append({'task_id':'native-controller', 'code':error.get('code', 'CONTROLLER_BLOCKED'),
                'message':error.get('message'), 'action':'New evidence or operator message wakes the same responsible session'})
    payload['task_specs'] = [{'id':t['id'],'split':t['spec'].get('split'),'units_count':len(t['spec'].get('units',[]))} for t in tasks]
    sessions = {}
    for a in attempts:
        process = json.loads(a['process']) if a.get('process') else {}
        result = json.loads(a['result']) if a.get('result') else {}
        for binding in [process, result.get('execution_model', {}),result.get('smoke_review', {}).get('reviewer',{})]:
            if binding.get('session_id'):sessions[binding['session_id']] = {**binding,'task_id':a['task_id'],'attempt_id':a['id']}
    payload['session_bindings'] = list(sessions.values())
    complete_pairs = [p for p in comparisons if p['complete']]
    payload['outcomes'] = {'loop_demonstrated': bool(complete_pairs),
        'coverage_complete': bool(results) and all(r['complete'] for r in results),
        'improvement_verified': None, 'observed_positive_pairs': sum(p['delta_sr'] > 0 for p in complete_pairs),
        'basis': 'Repeated independent confirmation is required for verified improvement; local selection is descriptive'}
    if config.get('tree_search',{}).get('enabled'):
        from . import tree_search, resource_policy, infra_state
        payload['tree_search'] = tree_search.projection(store,config)
        payload['resource_policy'] = resource_policy.snapshot(store.root,config)
        from .capacity_policy import projection as capacity_projection
        payload['execution_capacity'] = capacity_projection(store, config)
        # Report the same user-controlled ceiling read by admission. The frozen
        # config retains its historical value and must not be mutated here.
        if payload['resource_policy'].get('max_gpus') is not None:
            payload['run']['limits']['max_gpus'] = payload['resource_policy']['max_gpus']
        payload['infra'] = infra_state.projection(store,config)
    if config.get('pipeline',{}).get('enabled'):
        from .pipeline import projection as pipeline_projection, seal_selection, comparisons as paired_comparisons
        pipeline = pipeline_projection(store,config)
        pairs = [{**row,'promotion':False} for row in paired_comparisons(store,config) if row['split']=='selection']
        payload['pipeline'] = pipeline
        payload['comparisons'] = pairs
        complete_pairs = [row for row in pairs if row['complete']]
        payload['outcomes'].update(loop_demonstrated=pipeline['phase']=='complete',
            coverage_complete=pipeline['phase']=='complete',
            observed_positive_pairs=sum(row['delta_sr']>0 for row in complete_pairs) if store.meta('pipeline_shortlist') else None)
        payload = seal_selection(payload,store,config)
    payload['snapshot_id'] = hashlib.sha256(dump(payload).encode()).hexdigest()[:20]
    payload['generated_at'] = utc(events[0]['at']) if events else utc(0)
    return payload


def publish(store, config):
    # CLI message submission and the controller can request projection together.
    # Serialize snapshot + replace, so an older snapshot cannot overwrite a newer one.
    with (store.root / 'projection.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        try:return _publish(store,config)
        finally:fcntl.flock(lock,fcntl.LOCK_UN)


def _publish(store, config):
    data = snapshot(store, config)
    directory = store.root / 'reports'
    directory.mkdir(exist_ok=True)
    target = directory / 'evolution.json'
    content = json.dumps(data, ensure_ascii=False, indent=2) + '\n'
    if target.exists() and target.read_text() == content:
        return data  # Idle ticks do not change files, snapshots or call models.
    temporary = target.with_suffix('.tmp')
    temporary.write_text(content); os.replace(temporary, target)
    lines = [f"# {data['run']['id']}", '', f"状态：{data['run']['status']}；快照：{data['snapshot_id']}", '',
             '| scope / model | candidate | split | valid/planned | terminal/planned | unmeasured terminal | SR | infra attempts |', '|---|---|---|---:|---:|---:|---:|---:|']
    for row in data['results']:
        score = '未测/封存' if row['sr'] is None else f"{row['sr']:.1%}"
        lines.append(f"| {row['scope']} / {row['model']} | {row['candidate_id']} | {row['split']} | {row['valid']}/{row['planned']} | {row['terminal']}/{row['planned']} | {row['unmeasured_terminal']} | {score} | {row['infra_failures']} |")
    lines += ['', '任务终态与导航成功分别记录；部分评测不宣称完整提升；基础设施失败不计入二项导航分数。', '']
    if data['smoke_checks']:
        lines += ['## 基线前冒烟测试（外层 Codex 检查）', '', '| Benchmark / model | 状态 | Codex 原因 |', '|---|---|---|']
        for check in data['smoke_checks']:
            lines.append(f"| {check['benchmark']} / {check['model']} | {check['state']} | {str(check['summary'] or '').replace('|', '/')} |")
    for warning in data['warnings']:
        lines.append(f"- {warning['task_id']}：{warning['message']}；{warning['action']}")
    tmp = directory / 'evolution.md.tmp';tmp.write_text('\n'.join(lines) + '\n');os.replace(tmp, directory / 'evolution.md')
    return data
