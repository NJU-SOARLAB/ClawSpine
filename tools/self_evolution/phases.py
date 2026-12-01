"""Sequential burn-in and clean roots, using the ordinary controller exclusively.

Validation is read-only. Running this module with `run` is the explicit launch.
No secondary queue, agent loop, automatic source repair, or paid polling exists.
"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import time

from .controller import Controller, initialize
from .store import Store, epoch, utc, positive
from .worker import _atomic_json


def load_plan(path):
    path = Path(path).resolve()
    plan = json.loads(path.read_text())
    if plan.get('schema') != 'self-evolution.phases.v1':
        raise ValueError('Expected self-evolution.phases.v1')
    phases = plan.get('phases', [])
    if [p.get('id') for p in phases] not in [['burn_in', 'clean'], ['clean']]:
        raise ValueError('Use a clean campaign, optionally preceded by burn_in')
    positive(plan.get('duration_seconds'), 'duration_seconds')
    positive(phases[0].get('duration_seconds'), 'burn_in duration_seconds')
    if len(phases)>1 and phases[0]['duration_seconds'] >= plan['duration_seconds']:
        raise ValueError('Burn-in duration must be shorter than the experiment')
    roots = []
    for phase in phases:
        root = Path(phase['root']).expanduser().resolve()
        if root.exists() and not (path.parent / 'campaign.json').exists():
            raise ValueError('Phase roots must be fresh: ' + str(root))
        roots.append(root)
        config_path = (path.parent / phase['config']).resolve()
        config = json.loads(config_path.read_text())
        if config.get('deadline') is not None or any(k in config.get('limits', {}) for k in ('max_tokens', 'max_gpu_hours', 'max_cost_cny')):
            raise ValueError('Launch supplies the user deadline; templates must have no spending caps')
        scopes = config.get('search', {}).get('scopes', {})
        if not 1 <= len(scopes) <= 2:
            raise ValueError('Declare one or two benchmark scopes')
        for scope, settings in scopes.items():
            if not settings.get('model') or not settings.get('executor'):
                raise ValueError('Exact native model and verified executor required: ' + scope)
            dev = settings.get('episodes', [])
            selection = settings.get('selection', {}).get('episodes', [])
            if not dev or not selection or len({u['episode_id'] for u in dev + selection}) != len(dev + selection):
                raise ValueError('Each scope needs distinct nonempty DEV and selection units')
        if phase['id'] == 'clean':
            if config['search'].get('enabled') is not True or config['search'].get('paired_before_expand') is not True:
                raise ValueError('Clean phase requires search and paired_before_expand')
            if config['search'].get('policy', {}).get('max_candidates') is not None or any(s.get('max_expansions') is not None for s in scopes.values()):
                raise ValueError('Do not impose a candidate-count cutoff on this timed experiment')
        seeds = phase.get('seeds', [])
        if {seed['scope'] for seed in seeds} != set(scopes):
            raise ValueError('Each scope requires a fresh seed')
        for seed in seeds:
            artifact = (path.parent / seed['artifact']).resolve()
            if not artifact.is_dir() or not (artifact / 'prompt.md').is_file():
                raise ValueError('Missing fresh seed prompt: ' + str(artifact))
            if scopes[seed['scope']]['selection']['baseline_id'] != seed['id']:
                raise ValueError('Selection baseline must name this phase fresh seed')
    if len(roots)>1 and (roots[0] == roots[1] or roots[0] in roots[1].parents or roots[1] in roots[0].parents):
        raise ValueError('Phase roots must be disjoint')
    return path, plan


def release_pending(store):
    """Unknown remote release blocks handoff; local terminal facts remain intact."""
    pending = []
    for task in store.tasks():
        if task['state'] == 'running':
            pending.append(task['id'])
            continue
        if task['attempts'] and (task['spec'].get('kind') == 'mdak' or task['spec'].get('remote')):
            release = (task.get('result') or {}).get('release', {})
            if not (release.get('scheduler_released') or release.get('remote_release_confirmed') or release.get('execution_not_started')):
                pending.append(task['id'])
    return pending


def _callback(plan, journal_path, state, key, receipt_key, root):
    argv = plan.get(key)
    if not argv or state.get('callbacks', {}).get(receipt_key, {}).get('returncode') == 0:
        return
    values = {'campaign': str(journal_path.parent), 'root': str(root), 'phase': receipt_key}
    command = [part.format_map(values) for part in argv]
    try:
        result = subprocess.run(command, capture_output=True, timeout=60)
        receipt = {'at': utc(), 'returncode': result.returncode}
    except (OSError, subprocess.TimeoutExpired) as error:
        receipt = {'at': utc(), 'returncode': None, 'error': type(error).__name__}
    state.setdefault('callbacks', {})[receipt_key] = receipt
    _atomic_json(journal_path, state)


def _activate(plan, root):
    if plan.get('active_root_link'):
        link = Path(plan['active_root_link']).absolute()
        if link.exists() and not link.is_symlink():
            raise ValueError('active_root_link must be absent or a symlink')
        temporary = link.with_name(link.name + '.tmp-' + str(os.getpid()))
        temporary.symlink_to(root, target_is_directory=True)
        temporary.replace(link)
    # Explicit operator-owned argv only; no shell and no model-produced callback.
    if plan.get('phase_started_argv'):
        try:
            result = subprocess.run(plan['phase_started_argv'], capture_output=True, timeout=60)
            return {'at': utc(), 'returncode': result.returncode}
        except (OSError, subprocess.TimeoutExpired) as error:
            return {'at': utc(), 'returncode': None, 'error': type(error).__name__}
    return None


def run_plan(path):
    path = Path(path).resolve()
    with (path.parent / 'campaign.lock').open('a+') as lock:
        try:fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:raise RuntimeError('A controller already owns this campaign')
        result = _run_plan(path)
        plan = json.loads(path.read_text())
        if result.get('status') in {'finished', 'stopped', 'handoff_blocked'}:
            _callback(plan, path.parent / 'campaign.json', result, 'campaign_completed_argv', 'campaign', result.get('active_root', ''))
        return result


def _run_plan(path):
    path, plan = load_plan(path)
    journal_path = path.parent / 'campaign.json'
    identity = hashlib.sha256(json.dumps(plan, sort_keys=True).encode()).hexdigest()
    if journal_path.exists():
        state = json.loads(journal_path.read_text())
        if state['plan_sha256'] != identity:
            raise ValueError('Do not change the admitted phase plan or reset its clock')
        if state['status'] in {'finished', 'stopped'}:
            return state
    else:
        # Resolve deployment placeholders before starting the user clock.
        for phase in plan['phases']:
            if 'REPLACE_VERIFIED_' in (path.parent / phase['config']).read_text():
                raise ValueError('Verified renderer/foundation binding is still pending')
        started = time.time()
        state = {'schema': 'self-evolution.campaign.v1', 'plan_sha256': identity,
                 'started_at': utc(started), 'deadline': utc(started + plan['duration_seconds']),
                 'phase_index': 0, 'status': 'running'}
        _atomic_json(journal_path, state)
    started, end = epoch(state['started_at']), epoch(state['deadline'])
    for index in range(state['phase_index'], len(plan['phases'])):
        phase = plan['phases'][index]
        root = Path(phase['root']).expanduser().resolve()
        phase_end = started + plan['phases'][0]['duration_seconds'] if len(plan['phases'])>1 and index == 0 else end
        if not (root / 'evolution.json').exists():
            if time.time() >= phase_end:
                state.update(status='finished', reason='user_window_elapsed')
                _atomic_json(journal_path, state)
                return state
            # Future clean config may point to infrastructure repaired during burn-in.
            config = json.loads((path.parent / phase['config']).read_text())
            if 'REPLACE_VERIFIED_' in json.dumps(config):
                raise ValueError('Verified renderer/foundation binding is still pending')
            config['deadline'] = utc(phase_end)
            config['experiment_phase'] = {
                'id': phase['id'], 'sequence': index + 1, 'state': 'running',
                'history_links': [{'label': '上一轮 v2', 'port': 8897}, {'label': '历史 72h', 'port': 8896}] + ([{'label': '本次排障预演', 'port': 8898}] if index else []),
                'role': 'rehearsal_excluded_from_clean' if phase['id']=='burn_in' else 'scored_evolution',
                'started_at': utc(), 'scheduled_end': utc(phase_end), 'experiment_deadline': utc(end),
                'campaign': str(path.parent),
                'previous_root': plan['phases'][index - 1]['root'] if index else None,
                'next_root': plan['phases'][index + 1]['root'] if index + 1 < len(plan['phases']) else None,
                'integrity_reference': plan.get('integrity_reference'),
            }
            initialize(root, config)
        persisted_config = json.loads((root / 'evolution.json').read_text())
        if abs(epoch(persisted_config['deadline']) - phase_end) > .00001:
            raise ValueError('Admitted phase deadline differs from the durable campaign clock')
        store = Store(root)
        try:
            if store.meta('status') is None:
                if store.tasks():
                    raise ValueError('Incomplete phase admission contains tasks without run status')
                with store.transaction():
                    store.set_meta('status', 'ready')
                    store.event('phase_admission_recovered', phase=phase['id'])
            existing = {c['id'] for c in store.candidates()}
            for seed in phase['seeds']:
                if seed['id'] not in existing:
                    store.add_candidate(seed['id'], path.parent / seed['artifact'], scope=seed['scope'], proposal='Fresh ordinary navigation seed')
            if not store.meta('phase_started'):
                with store.transaction():
                    store.set_meta('phase_started', True)
                    store.event('phase_started', phase=phase['id'], experiment_deadline=utc(end))
            from .project import publish
            publish(store, json.loads((root / 'evolution.json').read_text()))
        finally:store.close()
        state.update(phase_index=index, active_root=str(root), status='running')
        _atomic_json(journal_path, state)
        activation = _activate(plan, root)
        if activation is not None:
            state.setdefault('callbacks', {})['activate_' + phase['id']] = activation
            _atomic_json(journal_path, state)
        controller = Controller(root)
        previous = signal.signal(signal.SIGTERM, lambda *_: controller.stop('operator'))
        previous_reload = signal.signal(signal.SIGUSR1, lambda *_: controller.request_reload())
        try:
            controller.run()
            pending = release_pending(controller.store)
            status = controller.store.meta('status')
            with controller.store.transaction():
                controller.store.set_meta('phase_handoff', {'state': 'blocked' if pending else ('ready' if status == 'finished' else 'stopped'),
                    'release_pending': pending, 'reason': 'release_unknown' if pending else ('operator_stop' if status != 'finished' else None)})
                controller.store.event('phase_closed', phase=phase['id'], release_pending=pending,
                                       next_phase_allowed=not pending and status == 'finished')
            from .project import publish
            publish(controller.store, controller.config)
            _callback(plan, journal_path, state, 'phase_completed_argv', phase['id'], root)
            if pending or status != 'finished':
                state.update(status='handoff_blocked' if pending else 'stopped', release_pending=pending,
                             reason='release_unknown' if pending else 'operator_stop')
                _atomic_json(journal_path, state)
                return state
        finally:
            signal.signal(signal.SIGTERM, previous)
            signal.signal(signal.SIGUSR1, previous_reload)
            controller.close()
        state.update(phase_index=index + 1, status='running')
        _atomic_json(journal_path, state)
    state.update(status='finished')
    _atomic_json(journal_path, state)
    return state


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['validate', 'run'])
    parser.add_argument('--plan', required=True)
    parser.add_argument('--serve-after-end', action='store_true')
    args = parser.parse_args(argv)
    if args.command == 'validate':
        path, plan = load_plan(args.plan)
        print(json.dumps({'status': 'prepared', 'plan': str(path), 'roots': [p['root'] for p in plan['phases']], 'duration_seconds': plan['duration_seconds']}))
    else:
        result = run_plan(args.plan)
        print(json.dumps(result), flush=True)
        if args.serve_after_end and result.get('active_root') and (Path(result['active_root']) / 'evolution.json').exists():
            controller = Controller(result['active_root'], conversation_only=True)
            previous = signal.signal(signal.SIGTERM, lambda *_: controller.stop('service_stop'))
            try:controller.run()
            finally:
                signal.signal(signal.SIGTERM, previous)
                controller.close()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
