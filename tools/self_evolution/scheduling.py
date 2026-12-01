"""Capacity and time estimates, separate from failure timeouts and spending."""
import math


def resource_class(spec):
    return spec.get('resource_class') or ('gpu' if spec.get('gpus', 0) else
        'codex' if spec.get('kind') == 'codex' else 'local')


def expected_seconds(spec):
    if spec.get('estimated_seconds') is not None:
        return float(spec['estimated_seconds'])
    if spec.get('integration_smoke'):
        return float(spec['timeout_seconds'])
    cfg = spec.get('batch', {}).get('config', {})
    if cfg:
        parallel = spec.get('batch',{}).get('infra',{})
        if parallel.get('enabled'):
            count=max(1,len(spec.get('units',[])))
            active=max(1,int(parallel.get('max_active_episodes',1)))
            return (float(cfg.get('wall_seconds',120))+float(cfg.get('startup_seconds',120))+float(cfg.get('cleanup_seconds',30)))*math.ceil(count/active)+60
        return (float(cfg.get('wall_seconds', 120)) + float(cfg.get('startup_seconds', 120)) +
                float(cfg.get('cleanup_seconds', 30))) * max(1, len(spec.get('units', []))) + 60
    return float(spec.get('timeout_seconds') or (300 if spec.get('kind') == 'codex' else 600))


def duration_estimate(store, kind, scope, fallback, split=None):
    samples = []
    for task in store.tasks():
        if task['kind'] != kind or task['scope'] != scope or split and task['spec'].get('split') != split:
            continue
        for a in store.db.execute('SELECT started_at,ended_at FROM attempts WHERE task_id=? AND ended_at IS NOT NULL', (task['id'],)):
            samples.append(a['ended_at'] - a['started_at'])
    # Include slow observed attempts; a fault timeout is not an expected duration.
    return max(1, sorted(samples)[math.ceil(.9 * len(samples)) - 1] if samples else fallback)


def iteration_seconds(store, scope, settings):
    executor = settings['executor']
    native = bool(executor.get('batch'))
    proposal = duration_estimate(store, 'proposal', scope, settings.get('proposal_estimated_seconds', 300 if native else 1))
    dev = duration_estimate(store, 'evaluate', scope, expected_seconds({**executor, 'units': settings['episodes']}), 'dev')
    selection = settings.get('selection', {})
    sel = duration_estimate(store, 'evaluate', scope, expected_seconds({**executor, 'units': selection.get('episodes', [])}), 'selection') if selection else 0
    return proposal + dev + sel + float(settings.get('collection_margin_seconds', 30 if native else 0))
