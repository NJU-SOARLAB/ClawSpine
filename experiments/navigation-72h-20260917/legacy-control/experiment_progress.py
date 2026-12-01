"""Deterministic native experiment progress, independent of outer CLI liveness.

Consumes explicit local collector summaries only. No network, model or job launch.
"""
from pathlib import Path
from continuation import read, save, stamp


def project(root, current, primary):
    root = Path(root)
    config = read(root / 'control/experiment-progress-config.json', {})
    if not config.get('enabled'):
        return None
    state_path = root / 'control/experiment-progress-state.json'
    state = read(state_path, {'review_windows': [], 'seen_reviews': []})
    rows, issues, observed = [], [], []
    ledger = read(root / 'control/jobs.json', {})
    jobs = {str(j.get('job_id')): j for j in ledger.get('jobs', [])}
    terminal = {'SUCCEEDED','FAILED','STOPPED','CANCELLED','CANCELED','COMPLETED','TERMINAL_SKIP'}
    for name in config.get('sources', []):
        p = Path(name)
        if p.is_absolute() or '..' in p.parts:
            issues.append('INVALID_SOURCE_PATH')
            continue
        value = read(root / p, {})
        if not isinstance(value.get('rows'), list):
            issues.append('MISSING_OR_INVALID_SOURCE')
            continue
        observed.append(stamp(value.get('at')))
        rows.extend({**r, '_observed_at': stamp(value.get('at'))} for r in value['rows'])
    def admitted_start(r):
        return stamp(r.get('native_admitted_at')) or (stamp(r.get('native_start_at')) if r.get('admitted') is True else 0)
    starts = [admitted_start(r) for r in rows if admitted_start(r)]
    ends = [stamp(r.get('native_completed_at')) for r in rows if r.get('native_completed_at') and admitted_start(r)]
    last_start = max(starts + [state.get('last_admitted_start_epoch', 0)])
    last_end = max(ends + [state.get('last_admitted_end_epoch', 0)])
    # A launch does not prove navigation success. Failed and unrun outcomes remain visible.
    observed_active = [r for r in rows if admitted_start(r) and not r.get('native_completed_at')]
    fresh = lambda r: current-r['_observed_at'] <= config.get('max_observation_age_seconds',300)
    active = [r['trial_id'] for r in observed_active if fresh(r) and str(jobs.get(str(r.get('job_id')),{}).get('status','')).upper() not in terminal]
    uncertain = [r['trial_id'] for r in observed_active if r['trial_id'] not in active]
    for r in observed_active:
        if str(jobs.get(str(r.get('job_id')),{}).get('status','')).upper() in terminal:
            issues.append('TERMINAL_JOB_MISSING_FINAL_NATIVE_RECEIPT:'+str(r['trial_id']))
    review_id = primary.get('review_id')
    if primary.get('status') in ('completed', 'failed') and review_id and review_id not in state['seen_reviews']:
        end = stamp(primary.get('ended_at'))
        begin = stamp(primary.get('started_at'))
        had_native_activity = bool(active or (begin <= last_start <= end and last_start) or (begin <= last_end <= end and last_end))
        if end >= stamp(config.get('enabled_at')):
            state['review_windows'].append({'review_id': review_id, 'ended_at_epoch': end, 'native_start_epoch': last_start, 'started_at_epoch': begin, 'had_native_activity': had_native_activity})
            state['seen_reviews'].append(review_id)
    windows = [w for w in state['review_windows'] if not w.get('had_native_activity') and w['ended_at_epoch'] > max(last_start,last_end) and not (w.get('started_at_epoch', 0) <= last_start <= w['ended_at_epoch'])]
    stalled = len(windows) > 2 and not active
    stale = bool(uncertain)
    blockers, historical_failures = [], []
    for r in rows:
        cause = r.get('current_blocker') or r.get('error') or (r.get('receipt_status') if r.get('native_completed_at') and r.get('receipt_status') != 'completed' else None)
        if not (cause or r.get('failed_stage')):
            continue
        item = {'trial_id': r.get('trial_id'), 'stage': r.get('failed_stage'), 'cause': cause}
        job_terminal = str(jobs.get(str(r.get('job_id')), {}).get('status', '')).upper() in terminal
        if r.get('native_completed_at') or job_terminal:
            historical_failures.append(item)
        else:
            # An unresolved current failure remains visible even when collection is stale.
            blockers.append(item)
    status = 'EXPERIMENT_STALLED' if stalled else 'NATIVE_ACTIVE' if active else 'EVIDENCE_STALE' if stale else 'AWAITING_NATIVE_START' if not last_start else 'NATIVE_TERMINAL'
    result = {'state': status, 'last_native_navigation_start_epoch': last_start or None,
              'last_native_navigation_completion_epoch': last_end or None,
              'active_native_trial_ids': active,
              'last_observed_active_native_trial_ids': [r['trial_id'] for r in observed_active],
              'uncertain_native_trial_ids': uncertain,
              'driver_started_unadmitted_trial_ids': [r['trial_id'] for r in rows if (r.get('native_start_at') or r.get('driver_started_at')) and not admitted_start(r)],
              'evidence_stale': stale, 'elapsed_no_experiment_seconds': 0 if active else max(0, current - max(last_start, last_end, stamp(config.get('enabled_at')))),
              'completed_reviews_without_native_start': len(windows), 'current_exact_blockers': blockers,
              'historical_terminal_failures': historical_failures,
              'source_issues': issues, 'coverage': 'Explicit registered collector summaries since enablement; no historical completeness claim',
              'next_action': 'Prioritize native execution or a cause-specific current runtime repair; historical inventory is deferred' if stalled else 'Collect the missing final receipt or refresh stale native evidence once; do not infer a retry or current activity' if uncertain or issues else None,
              'cli_liveness_is_experiment_progress': False}
    state.update(last_start_epoch=last_start, last_end_epoch=last_end, last_admitted_start_epoch=last_start, last_admitted_end_epoch=last_end,
                 review_windows=state['review_windows'][-100:], seen_reviews=state['seen_reviews'][-100:])
    save(state_path, state)
    save(root / 'reports/experiment-progress.json', result)
    return result
