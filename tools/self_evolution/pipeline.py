"""Frozen baseline obligations and comparison facts on the existing task queue.

The opt-in policy separates runnable execution, exploration and one final
shortlist. No second scheduler, score threshold or additional model is involved.
"""
import hashlib
import json
import time

from .candidate_scope import conditions_snapshot, required_scopes, binding_for
from .store import dump, epoch

INACTIVE = {'paused', 'stopped', 'finished', 'completed', 'cancelled'}
DESIGN_KINDS = {'research', 'proposal', 'development', 'repair'}


def enabled(config):
    return config.get('pipeline', {}).get('enabled') is True


def _hash(value):
    return hashlib.sha256(dump(value).encode()).hexdigest()


def measurement_rows(store, config):
    """Annotate the same scientific validity for every reader; never mutate rows.

    Old non-pipeline records retain their historical missing-binding treatment.
    New campaigns require complete source/task/condition/cohort provenance.
    """
    tasks = {t['id']: t for t in store.tasks()}
    bindings = {(r['candidate_id'], r['scope']): dict(r) for r in
                store.db.execute('SELECT * FROM candidate_benchmarks')}
    strict = enabled(config)
    rows = []
    for original in store.evaluations():
        row = dict(original);task = tasks.get(row['task_id'], {})
        relation = bindings.get((row['candidate_id'], row['scope']))
        settings = config.get('search', {}).get('scopes', {}).get(row['scope'], {})
        spec = task.get('spec', {});binding = spec.get('algorithm_binding') or {}
        comparable = row.get('comparable') is not False
        if relation:
            frozen = json.loads(relation['conditions_json'])
            condition = hashlib.sha256(json.dumps(frozen, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode()).hexdigest()
            row['condition_id'] = condition
            if binding and binding.get('conditions_sha256') != condition:comparable = False
            if strict:
                options = settings if row['split'] == 'dev' else settings.get(row['split'], {})
                units = {u['episode_id']: u for u in options.get('episodes', [])}
                dispatched = {u['episode_id']: u for u in spec.get('units', [])}
                try:current = conditions_snapshot(config, row['scope'])
                except ValueError:current = None
                comparable = comparable and (current == frozen and task.get('kind') == 'evaluate'
                    and task.get('candidate_id') == row['candidate_id'] and task.get('scope') == row['scope']
                    and spec.get('model') == row['model'] == frozen['model']
                    and spec.get('split', 'dev') == row['split']
                    and row['episode_id'] in units and dispatched.get(row['episode_id']) == units[row['episode_id']]
                    and binding.get('candidate_id') == row['candidate_id'] and binding.get('scope') == row['scope']
                    and binding.get('conditions_sha256') == condition
                    and binding.get('artifact_sha256') == relation['artifact_sha256']
                    and binding.get('common_runtime_sha256') == frozen['common_runtime_sha256'])
        elif strict or config.get('algorithm', {}).get('mode') == 'shared':
            comparable = False
        row['comparable'] = bool(comparable)
        rows.append(row)
    return rows


def comparable_measurements(store, config):
    """First valid result per frozen sample, including measured failures."""
    first = {}
    for row in measurement_rows(store, config):
        if row['comparable'] and row['valid'] and type(row.get('success')) is bool:
            key = tuple(row.get(k) for k in ('candidate_id', 'scope', 'model', 'split', 'episode_id', 'condition_id'))
            first.setdefault(key, row)
    return list(first.values())


def baseline_coverage(store, config):
    from .algorithm_coverage import _candidate
    return _candidate(store, config, config['algorithm']['baseline_candidate_id'], required_scopes(config),
                      store.tasks(), measurement_rows(store, config), {c['id']: c for c in store.candidates()})


def require_design_open(store, config):
    if enabled(config) and store.meta('pipeline_shortlist'):
        raise ValueError('Final shortlist is frozen; selection cannot feed further design in this round')


def require_dispatch_admission(store, config, kind, candidate_id, scope, spec):
    """Common enqueue boundary, also called before stage sample reservation."""
    if not enabled(config):return
    if kind in DESIGN_KINDS | {'preflight', 'smoke', 'evaluate', 'deployment'}:
        if store.meta('status') in INACTIVE or (config.get('deadline') is not None and time.time() >= epoch(config['deadline'])):
            raise ValueError('Inactive or expired pipeline cannot dispatch experiment work')
    if kind in DESIGN_KINDS and spec.get('artifact_target') != 'runtime':require_design_open(store, config)
    if kind not in {'smoke', 'evaluate'}:return
    baseline = config['algorithm']['baseline_candidate_id']
    if kind == 'evaluate' and spec.get('units'):
        observed = {(r['scope'], r['split'], r['episode_id']) for r in comparable_measurements(store, config)
                    if r['candidate_id'] == candidate_id}
        if any((scope, spec.get('split', 'dev'), u['episode_id']) in observed for u in spec['units']):
            raise ValueError('Valid measurements cannot be replayed; recover only missing samples')
    if candidate_id == baseline:
        if kind == 'evaluate' and spec.get('split', 'dev') == 'selection' and not all(
                s['dev']['complete'] for s in baseline_coverage(store, config)['scopes']):
            raise ValueError('Baseline selection requires complete comparable DEV')
        return
    if store.meta('pipeline_shortlist') and kind == 'evaluate' and spec.get('split', 'dev') != 'selection':
        raise ValueError('Final shortlist is frozen; exploratory measurements are closed')
    if not baseline_coverage(store, config)['coverage_complete']:
        raise ValueError('Complete frozen baseline DEV and selection are required before candidate measurement')
    shortlist = store.meta('pipeline_shortlist', {})
    if shortlist and candidate_id not in shortlist.get('candidate_ids', []):
        raise ValueError('Final measurement is limited to the frozen shortlist')
    if kind == 'evaluate' and spec.get('split', 'dev') == 'selection':
        if candidate_id not in shortlist.get('candidate_ids', []):
            raise ValueError('Candidate selection requires a frozen final shortlist')
        if binding_for(store, candidate_id, scope, config) != shortlist['bindings'][candidate_id][scope]:
            raise ValueError('Final shortlist scientific binding changed')


def ensure_baseline(store, config):
    """Idempotent accepted obligations; failures remain gaps, never auto-retries."""
    if not enabled(config) or store.meta('status') in INACTIVE:return False
    if config.get('deadline') is not None and time.time() >= epoch(config['deadline']):return False
    from .algorithm_coverage import enqueue_stage
    baseline = config['algorithm']['baseline_candidate_id']
    # Verify every scope before creating the first accepted task.
    bindings = {scope: binding_for(store, baseline, scope, config) for scope in required_scopes(config)}
    identity = _hash(bindings)
    before = len(store.tasks())
    # B0's omitted target means each scope's entire own cohort, not a shared
    # count. Benchmarks may have different fixed denominators.
    enqueue_stage(store, config, baseline, 'pipeline-baseline-dev:' + identity, priority=20)
    coverage = baseline_coverage(store, config)
    if all(r['dev']['complete'] for r in coverage['scopes']):
        enqueue_stage(store, config, baseline, 'pipeline-baseline-selection:' + identity,
                      split='selection', priority=20)
    if coverage['coverage_complete']:
        shortlist = store.meta('pipeline_shortlist', {})
        for cid in shortlist.get('candidate_ids', []):
            enqueue_stage(store, config, cid, 'pipeline-final-selection:' + _hash(shortlist['bindings'][cid]),
                          split='selection', priority=10)
    if store.meta('pipeline_baseline_error') is not None:
        with store.transaction():store.set_meta('pipeline_baseline_error', None)
    return len(store.tasks()) != before


def comparisons(store, config):
    """Complete, same-condition paired receipts for DEV and final selection."""
    rows = comparable_measurements(store, config)
    baseline = config.get('algorithm', {}).get('baseline_candidate_id')
    if not baseline:return []
    relations = {(r['candidate_id'], r['scope']): dict(r) for r in store.db.execute('SELECT * FROM candidate_benchmarks')}
    output = []
    for candidate in store.candidates():
        cid = candidate['id']
        if cid == baseline:continue
        for scope in required_scopes(config):
            a = relations.get((baseline, scope));b = relations.get((cid, scope))
            same = bool(a and b and json.loads(a['conditions_json']) == json.loads(b['conditions_json']))
            settings = config['search']['scopes'][scope]
            for split in ('dev', 'selection'):
                options = settings if split == 'dev' else settings.get(split, {})
                expected = {u['episode_id'] for u in options.get('episodes', [])}
                control = {r['episode_id']: r for r in rows if r['candidate_id'] == baseline and r['scope'] == scope and r['split'] == split}
                treatment = {r['episode_id']: r for r in rows if r['candidate_id'] == cid and r['scope'] == scope and r['split'] == split}
                paired = expected & set(control) & set(treatment) if same else set()
                complete = bool(expected) and paired == expected
                a_sr = sum(control[i]['success'] for i in expected) / len(expected) if complete else None
                b_sr = sum(treatment[i]['success'] for i in expected) / len(expected) if complete else None
                output.append({'scope': scope, 'model': settings['model'], 'baseline_id': baseline, 'candidate_id': cid,
                    'split': split, 'comparable': same, 'complete': complete, 'planned_pairs': len(expected),
                    'valid_pairs': len(paired), 'baseline_sr': a_sr, 'candidate_sr': b_sr,
                    'delta_sr': b_sr-a_sr if complete else None,
                    'measurement_ids': {'baseline': [control[i]['id'] for i in sorted(paired)],
                                        'candidate': [treatment[i]['id'] for i in sorted(paired)]},
                    'basis': 'first valid same-condition fixed pairs; descriptive, not independent confirmation'})
    return output


def seal_selection(value, store, config):
    """Publish completion counts before nomination, never selection feedback."""
    if not enabled(config) or store.meta('pipeline_shortlist'):return value
    score_keys = {'success', 'successes', 'failures', 'sr', 'observed_success_rate',
                  'baseline_sr', 'candidate_sr', 'delta_sr', 'metrics', 'measurement_ids'}
    def visit(item, selection=False):
        if isinstance(item, list):return [visit(v, selection) for v in item]
        if not isinstance(item, dict):return item
        selection_task = isinstance(item.get('spec'), dict) and item['spec'].get('split') == 'selection'
        selection = selection or item.get('split') == 'selection' or selection_task
        result = {k:(None if selection and k in score_keys else visit(v, selection or k == 'selection'))
                  for k, v in item.items()}
        if selection_task:
            # A raw task result can contain trajectories or textual summaries
            # outside its evaluation rows. Counts and lifecycle are sufficient.
            result['result'] = {'outcome': (item.get('result') or {}).get('outcome'), 'sealed': True}
            result['spec'] = {k:v for k,v in result['spec'].items() if k not in {'units', 'prompt'}}
        if selection:result['sealed'] = True
        return result
    return visit(value)


def freeze_shortlist(store, config, candidate_ids, reason):
    if not enabled(config):raise ValueError('Final shortlist requires the baseline-first pipeline')
    if store.meta('status') in INACTIVE or (config.get('deadline') is not None and time.time() >= epoch(config['deadline'])):
        raise ValueError('Inactive run cannot nominate a final shortlist')
    ids = sorted(set(candidate_ids))
    if not ids or not reason.strip():raise ValueError('Final shortlist needs candidates and a reason')
    prior = store.meta('pipeline_shortlist')
    if prior:
        if prior['candidate_ids'] != ids:raise ValueError('Final shortlist is already frozen')
        return {**prior, 'deduplicated': True}
    if not baseline_coverage(store, config)['coverage_complete']:raise ValueError('Final shortlist requires a complete baseline')
    if any((t['kind'] in DESIGN_KINDS or t['kind'] == 'evaluate' and t['spec'].get('split', 'dev') == 'dev')
           and t['state'] in {'ready','running','waiting_external'}
           and t['spec'].get('artifact_target') != 'runtime' for t in store.tasks()):
        raise ValueError('Settle outstanding research and implementations before freezing selection')
    by_id = {c['id']: c for c in store.candidates()};receipts = comparisons(store, config)
    bindings = {}
    for cid in ids:
        if cid == config['algorithm']['baseline_candidate_id'] or cid not in by_id or by_id[cid]['status'] != 'active':
            raise ValueError('Final shortlist requires active non-baseline candidates')
        own = [r for r in receipts if r['candidate_id'] == cid and r['split'] == 'dev']
        if len(own) != len(required_scopes(config)) or not all(r['complete'] for r in own):
            raise ValueError('Final shortlist requires complete comparable DEV in every benchmark')
        bindings[cid] = {scope: binding_for(store, cid, scope, config) for scope in required_scopes(config)}
    result = {'candidate_ids': ids, 'reason': reason, 'at': time.time(), 'bindings': bindings,
              'design_closed': True, 'selection_feedback': 'final comparison only; no further same-round design'}
    with store.transaction():
        if store.meta('status') in INACTIVE:raise ValueError('Inactive run cannot nominate a final shortlist')
        existing = store.meta('pipeline_shortlist')
        if existing:
            if existing['candidate_ids'] != ids:raise ValueError('Final shortlist is already frozen')
            return {**existing, 'deduplicated': True}
        if any((t['kind'] in DESIGN_KINDS or t['kind'] == 'evaluate' and t['spec'].get('split', 'dev') == 'dev')
               and t['state'] in {'ready','running','waiting_external'} and t['spec'].get('artifact_target') != 'runtime'
               for t in store.tasks()):
            raise ValueError('Settle outstanding research and implementations before freezing selection')
        store.set_meta('pipeline_shortlist', result);store.event('pipeline_shortlist_frozen', **result)
    return {**result, 'deduplicated': False}


def projection(store, config):
    if not enabled(config):return {'enabled': False}
    from .algorithm_coverage import _candidate
    baseline = baseline_coverage(store, config);shortlist = store.meta('pipeline_shortlist')
    candidates = {c['id']: c for c in store.candidates()};tasks = store.tasks();rows = measurement_rows(store, config)
    nodes = []
    for cid in candidates:
        coverage = _candidate(store, config, cid, required_scopes(config), tasks, rows, candidates)
        nodes.append({'candidate_id': cid, 'dev_complete': all(s['dev']['complete'] for s in coverage['scopes']),
            'selection_required': cid == baseline['candidate_id'] or cid in (shortlist or {}).get('candidate_ids', []),
            'selection_complete': all(s['selection']['complete'] for s in coverage['scopes'])})
    complete = baseline['coverage_complete'];status = store.meta('status', 'ready')
    stage = 'baseline' if not complete else 'final_selection' if shortlist else 'exploration'
    pairs = comparisons(store, config)
    if shortlist and all(any(r['candidate_id'] == cid and r['scope'] == scope and r['split'] == 'selection' and r['complete']
                             for r in pairs) for cid in shortlist['candidate_ids'] for scope in required_scopes(config)):
        stage = 'complete'
    return seal_selection({'enabled': True, 'policy': 'baseline_first_v1', 'status': status if status in INACTIVE else stage,
        'phase': stage, 'run_status': status, 'baseline_id': baseline['candidate_id'], 'baseline_complete': complete,
        'candidate_measurement_allowed': complete and status not in INACTIVE, 'design_open': not bool(shortlist) and status not in INACTIVE,
        'shortlist': shortlist, 'baseline': baseline, 'candidates': nodes, 'comparisons': pairs}, store, config)
