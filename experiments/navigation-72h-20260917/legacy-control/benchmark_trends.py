"""Public complete-suite projection; candidate source is variation, never scope drift."""
from benchmark_cycle import bound, digest, save, stamp

REPORT = 'reports/integrated-benchmark-trends.json'

def publish_trends(root, state):
    groups = []; points = []; gaps = []
    for checkpoint in state['checkpoints']:
        if not checkpoint.get('freeze') or not checkpoint.get('collection'):
            continue
        try:
            frozen = bound(root, checkpoint['freeze']); collection = bound(root, checkpoint['collection'])
            inventory = bound(root, frozen['inventory'])
            if (collection.get('freeze_sha256') != digest(frozen) or frozen.get('scope') != 'selection'
                    or collection.get('checkpoint_id') != frozen['checkpoint_id']):
                raise ValueError('COLLECTION_FREEZE_BINDING')
            from navigation_benchmark import collect_events
            # Revalidate current public event chain, including contradictions/conflicts.
            if digest(collect_events(root, frozen)) != digest(collection):
                raise ValueError('COLLECTION_EVENT_BINDING')
            for suite in inventory['suites']:
                for model in inventory['models']:
                    originals = [r for r in inventory['rows'] if r['suite'] == suite['suite'] and r['model'] == model]
                    rows = [r for r in frozen['rows'] if r['suite'] == suite['suite'] and r['model'] == model]
                    results = [r for r in collection['rows'] if r['suite'] == suite['suite'] and r['model'] == model]
                    expected = {(r['row_id'], a) for r in originals for a in ('control', 'candidate')}
                    if (not originals or len(originals) != suite['selection'] or len(rows) != len(expected)
                            or len(results) != len(expected) or {(r['row_id'], r['arm']) for r in rows} != expected
                            or {(r['row_id'], r['arm']) for r in results} != expected
                            or any(r['status'] != 'valid' for r in results)):
                        continue
                    scopes = {}
                    for arm in ('control', 'candidate'):
                        scopes[arm] = sorted([{k:r[k] for k in ('row_id','unit_id','task_sha256','evaluator_sha256','observation_sha256','condition_sha256','wall_seconds')} for r in rows if r['arm'] == arm], key=lambda r:r['row_id'])
                    if scopes['control'] != scopes['candidate']: raise ValueError('PAIRED_SCOPE_MISMATCH')
                    if any(not any(o['row_id'] == r['row_id'] and all(o.get(k) == r.get(k) for k in ('unit_id','task_sha256','wall_seconds')) for o in originals) for r in rows):
                        raise ValueError('ORIGINAL_INVENTORY_SCOPE_MISMATCH')
                    scope = {'suite':suite['suite'], 'model':model, 'split':'selection', 'condition':frozen['condition'], 'tasks':scopes['control']}
                    scope_hash = digest(scope); gid = 'integrated-' + scope_hash[:24]
                    sources = [checkpoint['freeze'], checkpoint['collection'], frozen['inventory']]
                    binding = {'comparable_scope_sha256':scope_hash, 'evaluation_scope':scope,
                               'candidate_sources':{a:frozen['artifacts'][a]['sha256'] for a in ('control','candidate')},
                               'freeze_sha256':checkpoint['freeze']['sha256'], 'collection_sha256':checkpoint['collection']['sha256'],
                               'equivalence_basis':'exact frozen tasks/evaluator/observation/condition/trial budgets; integrated algorithm/source is candidate variation'}
                    # Pair availability is the latest actual terminal receipt, never publication/mtime.
                    at = max((r['available_at'] for r in results), key=stamp)
                    ids = {a:{r['candidate_id'] for r in rows if r['arm'] == a} for a in ('control','candidate')}
                    if any(len(v) != 1 for v in ids.values()): raise ValueError('MIXED_ARM_CANDIDATES')
                    ids = {a:next(iter(v)) for a,v in ids.items()}
                    if not any(g['id'] == gid for g in groups):
                        groups.append({'id':gid,'kind':'selection_comparison','suite':suite['suite'],'split':'selection',
                                       'condition':frozen['condition'].get('condition_id', scope_hash[:12]),'label':suite['suite']+' · integrated selection',
                                       'binding':binding,'sources':sources,'control_id':ids['control'],'candidate_id':ids['candidate']})
                    for arm in ('control','candidate'):
                        rr = [r for r in results if r['arm'] == arm]
                        metrics = {'sr':sum(r['success'] is True for r in rr)/len(rr)}
                        for key in ('spl','ndtw','ne'):
                            metrics[key] = sum(r['metrics'][key] for r in rr)/len(rr) if all(key in r['metrics'] for r in rr) else None
                        points.append({'id':checkpoint['id']+':'+gid+':'+arm,'group_id':gid,'candidate_id':ids[arm],
                            'lineage_id':ids[arm],'model':model,'suite':suite['suite'],'split':'selection','condition':frozen['condition'].get('condition_id', scope_hash[:12]),
                            'control':arm=='control','control_id':ids['control'],'ordinal':0 if arm=='control' else frozen['generation'],
                            'at':at,'time_basis':'latest real terminal receipt for complete paired suite/model',
                            'planned':len(rr),'terminal':len(rr),'valid':len(rr),'invalid':0,'metrics':metrics,
                            'eligible':True,'reasons':[],'formal_promotion':False,'source_kind':'integrated_selection',
                            'sources':sources,'binding':binding,'receipt_bindings':[{'trial_id':r['trial_id'],'receipt_sha256':r['receipt_sha256'],'event_id':r['event_id']} for r in rr]})
        except (ValueError, KeyError, TypeError, FileNotFoundError) as error:
            gaps.append({'checkpoint_id':checkpoint['id'],'issue':str(error)})
    value = {'schema':'benchmark.integrated-trends.v1','groups':groups,'points':points,'gaps':gaps,
             'holdout_sealed':True,'formal_promotion':False}
    save(root / REPORT, value)
    return value
