"""One event-driven controller. Idle polling never invokes an LLM."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import random
import shutil
import signal
import socket
import sys
import time
import uuid
from copy import deepcopy

from .project import publish
from .search import choose
from .store import Store, epoch, utc, positive
from .worker import Execution
from .ai_routes import effective_config


def execution_factory(spec, workdir, deadline_epoch):
    if spec.get('kind') == 'mdak':
        from .attempt_service import RemoteAttempt
        return RemoteAttempt(spec, workdir, deadline_epoch)
    if spec.get('integration_smoke', {}).get('enabled'):
        from .smoke import SmokeExecution
        return SmokeExecution(spec, workdir, deadline_epoch)
    return Execution(spec, workdir, deadline_epoch)

ROUTES = {'proposal': ('engineering', 'gpt-6-astra', 'high'),
          'development': ('engineering', 'gpt-6-astra', 'high'),
          'repair': ('engineering', 'gpt-6-astra', 'high'),
          'analysis': ('statistics', 'gpt-5.6-terra', 'high'),
          'coordination': ('coordination', 'gpt-5.6-sol', 'medium')}


def routed_spec(kind, spec, config):
    """Bind future ordinary Codex tasks without replacing an explicit AI route."""
    spec = dict(spec)
    if kind not in ROUTES or spec.get('kind') != 'codex':return spec
    category, model, effort = ROUTES[kind]
    spec.setdefault('category', category)
    route = ((config.get('tree_search', {}).get('implementation') or
              config.get('agent_native', {})) if category == 'engineering' else {})
    fields = ('provider', 'model', 'profile', 'reasoning_effort')
    if any(field in route for field in fields):
        if not all(isinstance(route.get(field), str) and route[field].strip() and
                   not any(c in route[field] for c in ('\r', '\n', '\x00')) for field in fields):
            raise ValueError('Configured ordinary AI route needs provider, model, profile and reasoning effort')
        for field in fields:spec.setdefault(field, route[field])
    defaults = dict(provider='krill', model=model, profile='krill', reasoning_effort=effort)
    for field in fields:
        spec.setdefault(field, defaults[field])
        if not isinstance(spec[field], str) or not spec[field].strip() or any(c in spec[field] for c in ('\r', '\n', '\x00')):
            raise ValueError('Ordinary AI route fields must be nonempty IDs')
    if spec['reasoning_effort'] not in {'low', 'medium', 'high', 'xhigh', 'max', 'ultra'}:
        raise ValueError('Unsupported ordinary AI reasoning effort')
    return spec


def initialize(root, config):
    root = Path(root).resolve()
    if (root / 'evolution.json').exists() or (root / 'state.sqlite').exists():
        raise ValueError('Run already exists; resume it instead of resetting history')
    if not config.get('id') or (config.get('deadline') is not None and epoch(config['deadline']) <= time.time()):
        raise ValueError('New run needs an id; an optional deadline must be in the future')
    from .candidate_scope import is_shared, required_scopes, conditions_snapshot
    if config.get('pipeline', {}).get('enabled'):
        if not is_shared(config) or not config.get('tree_search', {}).get('enabled'):
            raise ValueError('Baseline-first pipeline requires the shared native tree')
        baseline = config['algorithm'].get('baseline_candidate_id')
        if not baseline:raise ValueError('Baseline-first pipeline requires one baseline identity')
        for scope in required_scopes(config):
            configured = config['search']['scopes'][scope].get('selection', {}).get('baseline_id')
            if configured is not None and configured != baseline:
                raise ValueError('Selection baseline must match the shared baseline identity')
    if is_shared(config):
        if not config.get('agent_native',{}).get('enabled'):
            raise ValueError('Shared algorithm evolution requires the native owner')
        if config.get('search',{}).get('enabled'):
            raise ValueError('Per-benchmark automatic search cannot manage shared algorithm versions')
        for scope in required_scopes(config):conditions_snapshot(config,scope)
    limits = config.setdefault('limits', {})
    for key, default in [('max_workers', 2), ('max_gpus', 0)]:
        positive(limits.setdefault(key, default), key, key != 'max_workers')
    limits.setdefault('resource_classes', {'codex': 1, 'gpu': max(1, limits['max_gpus']), 'local': limits['max_workers']})
    for value in limits['resource_classes'].values():positive(value, 'resource_class_capacity')
    if 'max_tokens' in limits:
        positive(limits['max_tokens'], 'max_tokens')
    config['schema'] = 'self-evolution.v2'
    config.setdefault('controller_command', {'python': sys.executable, 'cwd': str(Path(__file__).resolve().parents[2]), 'module':'tools.self_evolution'})
    config.setdefault('search', {'enabled': False})
    for settings in config['search'].get('scopes', {}).values():
        from .smoke import preflight_config
        preflight_config(settings)
        if isinstance(settings.get('smoke', {}), dict):settings.setdefault('smoke', {}).setdefault('max_attempts', 2)
        repeats = settings.get('repetitions', 1)
        if type(repeats) is not int or repeats < 1:raise ValueError('repetitions must be a positive integer')
        if repeats > 1:
            for target in [settings, settings.get('selection', {}),settings.get('holdout', {})]:
                if target.get('episodes'):
                    target['episodes'] = [{**u,'source_episode_id':u.get('source_episode_id',u['episode_id']),
                        'episode_id':u['episode_id']+'::repeat-'+str(i),'repeat_index':i}
                        for u in target['episodes'] for i in range(repeats)]
    if config.get('agent_native', {}).get('enabled'):
        config['limits']['resource_classes'].setdefault('controller', 1)
        config['limits']['resource_classes'].setdefault('side', 1)
        config['search']['enabled'] = False
        config['repair'] = {'enabled': False}
    config.setdefault('repair', {'enabled': any(s.get('runtime_source') for s in config['search'].get('scopes', {}).values())})
    from .task_profile import snapshot as task_profile_snapshot
    task_profile_snapshot(config)
    root.mkdir(parents=True, exist_ok=True)
    (root / 'evolution.json').write_text(json.dumps(config, ensure_ascii=False, indent=2) + '\n')
    store = Store(root)
    with store.transaction():
        store.set_meta('status', 'ready')
        store.event('run_created', run_id=config['id'])
    publish(store, config)
    store.close()


def process_alive(identity):
    if not identity or identity.get('hostname') != socket.gethostname() or not identity.get('start_ticks'):
        return None
    try:
        fields = Path(f"/proc/{int(identity['pid'])}/stat").read_text().rsplit(')', 1)[1].split()
        return fields[0] != 'Z' and int(fields[19]) == identity['start_ticks']
    except FileNotFoundError:
        return False
    except (ValueError, OSError, IndexError):
        return None


def terminate_owned(identity):
    """Never kill by PID alone. The independent watchdog uses the same identity."""
    alive = process_alive(identity)
    if alive is not True:
        # Leader absence alone is not proof that its descendants have gone.
        if alive is None:return False
        try:os.killpg(identity['pgid'], 0)
        except ProcessLookupError:return True
        except PermissionError:return False
        return False
    os.killpg(identity['pgid'], signal.SIGTERM)
    end = time.monotonic() + 2
    while time.monotonic() < end and process_alive(identity):
        time.sleep(.05)
    try:os.killpg(identity['pgid'], signal.SIGKILL)
    except ProcessLookupError:pass
    return True


class Controller:
    def __init__(self, root, execution_factory=execution_factory, *, conversation_only=False):
        self.root = Path(root).resolve()
        self.config = effective_config(json.loads((self.root / 'evolution.json').read_text()))
        from .task_profile import snapshot as task_profile_snapshot
        task_profile_snapshot(self.config)
        if self.config.get('schema') != 'self-evolution.v2':
            raise ValueError('Not a v2 run; old experiment history is read-only')
        self.deadline = epoch(self.config['deadline']) if self.config.get('deadline') is not None else None
        self.conversation_only = conversation_only
        self.service_stopping = False
        self.publication_restart = False
        self.store = Store(self.root)
        if self.config.get('tree_search',{}).get('enabled'):
            from .infra_state import ensure_schema
            ensure_schema(self.store)
        self.owner = socket.gethostname() + ':' + str(os.getpid()) + ':' + uuid.uuid4().hex[:8]
        self.factory = execution_factory
        self.running = {}
        self.reconciling = {}
        self.reload_requested = False
        self.pending_stop_reason = None
        self.native = None
        self.lock = (self.root / 'controller.lock').open('a+')
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            self.store.close(); self.lock.close()
            raise RuntimeError('A controller already owns this run')
        if self.config.get('agent_native', {}).get('enabled'):
            from .native_controller import NativeOwner
            self.native = NativeOwner(self)

    def close(self):
        for _, execution in self.reconciling.values():
            if execution.command:execution.command.cancel('controller_closed')
        self.store.close()
        fcntl.flock(self.lock, fcntl.LOCK_UN)
        self.lock.close()

    def request_stop(self, reason='signal'):
        # Signal callbacks must never acquire store/projection locks or cancel jobs.
        if self.pending_stop_reason is None:self.pending_stop_reason = reason

    def _apply_pending_stop(self):
        reason = self.pending_stop_reason
        if reason is None:return False
        self.pending_stop_reason = None
        self.stop(reason)
        return True

    def request_reload(self):
        """Signal-safe request; all I/O and validation happen on the next tick."""
        self.reload_requested = True

    def extend(self, deadline, *, reason, max_gpu_hours=None, max_tokens=None,
               max_workers=None, disable_search=False):
        """Record an explicitly authorized continuation without rewriting attempts."""
        if self.store.meta('status') not in {'stopped', 'finished'}:
            raise ValueError('Stop the run before extending its authorization')
        if any(t['state'] == 'running' for t in self.store.tasks()):
            raise ValueError('Reconcile running attempts before extending the run')
        new_deadline = epoch(deadline)
        if new_deadline <= max(time.time(), self.deadline or 0) or not reason.strip():
            raise ValueError('Extension requires a later future deadline and authorization reason')
        updated = deepcopy(self.config)
        updated['deadline'] = deadline
        for key, value in [('max_gpu_hours', max_gpu_hours), ('max_tokens', max_tokens),
                           ('max_workers', max_workers)]:
            if value is not None:
                positive(value, key, key == 'max_gpu_hours')
                updated['limits'][key] = value
        # Only future JobSpecs inherit the new global deadline. Existing tasks
        # and attempts remain immutable and must be explicitly re-enqueued.
        for settings in updated.get('search', {}).get('scopes', {}).values():
            config = settings.get('executor', {}).get('batch', {}).get('config', {})
            if config.get('deadline_epoch') == self.deadline:
                config['deadline_epoch'] = new_deadline
        if disable_search:updated.setdefault('search', {})['enabled'] = False
        snapshot = self.root / 'authorizations' / (uuid.uuid4().hex + '.json')
        snapshot.parent.mkdir(exist_ok=True)
        snapshot.write_text(json.dumps({'recorded_at': utc(), 'reason': reason,
            'previous_config': self.config, 'continued_config': updated}, ensure_ascii=False, indent=2) + '\n')
        from .worker import _atomic_json
        with self.store.transaction():
            self.store.event('run_extended', reason=reason, previous_deadline=self.config.get('deadline'),
                             deadline=deadline, limits=updated['limits'], snapshot=str(snapshot))
            _atomic_json(self.root / 'evolution.json', updated)
            self.store.set_meta('status', 'ready')
        self.config = updated
        self.deadline = new_deadline
        publish(self.store, self.config)
        return {'deadline': deadline, 'limits': updated['limits'], 'snapshot': str(snapshot)}

    def disable_budgets(self, *, reason):
        """Remove future spending gates, preserving old JobSpecs and run status."""
        if not reason.strip():
            raise ValueError('A migration reason is required')
        updated = deepcopy(self.config)
        updated.pop('deadline', None)
        for key in ('max_gpu_hours', 'max_tokens', 'max_cost_cny', 'max_runtime_seconds'):
            updated.setdefault('limits', {}).pop(key, None)
        for settings in updated.get('search', {}).get('scopes', {}).values():
            settings.pop('proposal_token_budget', None)
            settings.pop('proposal_seconds', None)
            settings.get('executor', {}).pop('token_budget', None)
            settings.get('executor', {}).get('batch', {}).get('config', {}).pop('deadline_epoch', None)
            settings.get('selection', {}).pop('token_budget', None)
            smoke = settings.get('smoke')
            if isinstance(smoke, dict):
                smoke.pop('token_budget', None)
                smoke.pop('review_token_budget', None)
        updated.get('repair', {}).pop('token_budget', None)
        updated.get('repair', {}).pop('seconds', None)
        snapshot = self.root / 'authorizations' / (uuid.uuid4().hex + '.json')
        snapshot.parent.mkdir(exist_ok=True)
        snapshot.write_text(json.dumps({'recorded_at': utc(), 'reason': reason,
            'previous_config': self.config, 'future_config': updated}, ensure_ascii=False, indent=2) + '\n')
        from .worker import _atomic_json
        with self.store.transaction():
            self.store.event('budgets_disabled', reason=reason, snapshot=str(snapshot),
                             status_preserved=self.store.meta('status'), effect='future_policy_only')
            _atomic_json(self.root / 'evolution.json', updated)
        self.config, self.deadline = updated, None
        publish(self.store, self.config)
        return {'status': self.store.meta('status'), 'limits': updated['limits'],
                'deadline': None, 'snapshot': str(snapshot)}

    def reload_config(self):
        """Reload future planning only; queued and running JobSpecs are immutable."""
        updated = effective_config(json.loads((self.root / 'evolution.json').read_text()))
        from .task_profile import snapshot as task_profile_snapshot
        task_profile_snapshot(updated)
        if updated.get('schema') != self.config['schema'] or updated.get('id') != self.config['id']:
            raise ValueError('Config reload cannot change run identity or schema')
        if (epoch(updated['deadline']) if updated.get('deadline') is not None else None) != self.deadline:
            raise ValueError('Config reload cannot change the frozen deadline')
        limits = updated.get('limits', {})
        for key in ('max_workers', 'max_gpus', 'max_gpu_hours', 'max_tokens'):
            old = self.config['limits'].get(key)
            value = limits.get(key)
            if key in {'max_workers', 'max_gpus'} or value is not None:
                positive(value, key, key in {'max_gpus', 'max_gpu_hours'})
            if old is not None and (value is None or value > old):
                raise ValueError('Config reload cannot expand ' + key)
        old_scopes = self.config.get('search', {}).get('scopes', {})
        new_scopes = updated.get('search', {}).get('scopes', {})
        if old_scopes.keys() != new_scopes.keys():
            raise ValueError('Config reload cannot change benchmark scopes')
        for scope, old in old_scopes.items():
            new = new_scopes[scope]
            if any(new.get(key) != old.get(key) for key in ('model', 'episodes')) or (
                (new.get('selection') or {}).get('episodes') != (old.get('selection') or {}).get('episodes')):
                raise ValueError('Config reload cannot change frozen models or cohorts')
        with self.store.transaction():
            self.store.event('config_reloaded', scopes=list(new_scopes), effect='future_tasks_only')
        self.config = updated
        if self.native:
            self.native.refresh_execution()
        return True

    def enqueue(self, kind, spec, **kwargs):
        spec = dict(spec)
        if kind == 'evaluate' and kwargs.get('scope') not in self.config.get('search', {}).get('scopes', {}):
            raise ValueError('Configure the benchmark scope and its smoke before evaluating')
        spec = routed_spec(kind, spec, self.config)
        if kind in {'proposal', 'repair', 'development', 'analysis', 'research'} and spec.get('kind') == 'codex':
            from .task_profile import bind
            spec = bind(spec, self.config)
        return self.store.enqueue(kind, spec, **kwargs)

    def _complete(self, task, result):
        try:
            if task['kind'] == 'research':
                from .research import validate_result
                result = validate_result(task, result)
            finished = self.store.finish(task['id'], task['attempt_id'], result, owner=self.owner)
            if self.config.get('tree_search',{}).get('enabled'):
                from . import tree_search
                try:
                    if task['kind']=='research' and finished['state']=='done':
                        tree_search.import_review(self.store,self.config,task['id'])
                    if task['spec'].get('tree_proposal_id'):
                        tree_search.materialize(self.store,self.config,task['id'])
                except (ValueError,KeyError,TypeError) as error:
                    self.store.event('tree_import_error',task['id'],message=str(error)[:1000])
                    self.store.event('native_wake',reason='Tree intent needs reconciliation after '+task['id'])
            if self.native:self.native.completed(finished)
            return finished
        except (ValueError, KeyError, TypeError) as error:
            # Preserve the original process failure. Invalid collector output cannot
            # erase the attempt, crash the loop, or generate a free-text audit task.
            failure = {'code': 'INVALID_WORKER_RESULT', 'message': str(error)[:2000], 'retryable': False}
            repaired = {'outcome': 'infra_error', 'failure': failure,
                        'first_error': result.get('first_error') or result.get('failure') or failure,
                        'process': result.get('process'), 'release': result.get('release', {}),
                        'original_result_path': str(self.root / 'attempts' / task['attempt_id'] / 'invalid-result.json')}
            for usage in result.get('usage', []) if isinstance(result.get('usage'), list) else []:
                try:
                    self.store._validate_result({**task, 'kind': 'analysis'}, {'outcome': 'completed', 'usage': [usage]})
                    repaired.setdefault('usage', []).append(usage)
                except (ValueError, TypeError, KeyError):pass
            try:
                if result.get('gpu_hours') is not None:
                    positive(result['gpu_hours'], 'gpu_hours', True);repaired['gpu_hours'] = result['gpu_hours']
            except (ValueError, TypeError):pass
            p = Path(repaired['original_result_path']);p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(json.dumps(result, ensure_ascii=False, indent=2, default=str) + '\n');p.chmod(0o600)
            return self.store.finish(task['id'], task['attempt_id'], repaired, owner=self.owner)

    def recover(self):
        """On restart collect durable results; otherwise stop old owned local work.

        Remote work is never blindly resubmitted after losing its submitter. It
        waits for the explicit scheduler reconciliation result instead.
        """
        for task in self.store.tasks():
            if task['spec'].get('native_message'):
                continue  # Message state belongs to its native owner turn, no independent attempt.
            if self.conversation_only and task['kind'] not in {'conversation', 'integrity', 'controller'}:
                continue
            if task['state'] != 'running' or task['lease_owner'] == self.owner:
                continue
            attempt_id = task['id'] + '-' + str(task['attempts'])
            spec_path = self.root / 'attempts' / attempt_id / 'job.json'
            spec = json.loads(spec_path.read_text()) if spec_path.exists() else task['spec']
            path = self.root / 'attempts' / attempt_id / 'completion.json'
            if not path.exists():
                path = self.root / 'attempts' / attempt_id / 'execution.json'
            row = self.store.db.execute('SELECT process FROM attempts WHERE id=?', (attempt_id,)).fetchone()
            identity = json.loads(row[0]) if row and row[0] else None
            if (self.root / 'attempts' / attempt_id / 'attempt-service/request.json').exists():
                # The old executor owns its original code, CLI and cloud job.
                # Reattach its observer; never terminate or re-submit that work.
                from .attempt_service import RemoteAttempt
                execution = RemoteAttempt(spec, self.root / 'attempts' / attempt_id, self.deadline).start()
                with self.store.transaction():
                    self.store.db.execute('UPDATE tasks SET lease_owner=? WHERE id=?', (self.owner, task['id']))
                    self.store.event('attempt_service_attached',task['id'],attempt_id=attempt_id,
                                     previous_owner=task['lease_owner'],owner=self.owner,executor=execution.identity)
                task.update(attempt_id=attempt_id,lease_owner=self.owner)
                self.running[task['id']]=(task,execution)
                self.store.heartbeat(task['id'],self.owner,execution.identity)
                continue
            elif path.exists():
                try:result = json.loads(path.read_text())
                except (ValueError, OSError):
                    result = {'outcome': 'infra_error', 'failure': {'code': 'INVALID_DURABLE_RESULT', 'message': str(path), 'retryable': False}}
            elif task['spec'].get('integration_smoke', {}).get('enabled'):
                from .smoke import SmokeExecution
                # Inspect/resume phases, never mistake raw body completion for
                # an outer Codex pass. An interrupted paid check is not rerun.
                if identity and identity.get('kind') != 'mdak':terminate_owned(identity)
                stopped = self.store.meta('status') in {'stopped','finished'} or (self.deadline is not None and time.time()>=self.deadline)
                execution = SmokeExecution(spec, self.root / 'attempts' / attempt_id, self.deadline,
                    stop_before_review='run_stopped' if stopped else None).start()
                with self.store.transaction():
                    self.store.db.execute('UPDATE tasks SET lease_owner=? WHERE id=?', (self.owner, task['id']))
                task.update(attempt_id=attempt_id, lease_owner=self.owner)
                self.running[task['id']] = (task, execution)
                self.store.heartbeat(task['id'], self.owner, execution.identity)
                continue
            elif task['spec'].get('kind') == 'mdak':
                # Attach the persisted scheduler job; no second submission.
                from .scheduler import MdAkExecution
                execution = MdAkExecution(spec, self.root / 'attempts' / attempt_id, self.deadline).start()
                with self.store.transaction():
                    self.store.db.execute('UPDATE tasks SET lease_owner=? WHERE id=?', (self.owner, task['id']))
                task.update(attempt_id=attempt_id, lease_owner=self.owner)
                self.running[task['id']] = (task, execution)
                self.store.heartbeat(task['id'], self.owner, execution.identity)
                continue
            elif task['spec'].get('remote', False):
                result = {'outcome': 'external_blocked', 'failure': {'code': 'REMOTE_RECONCILIATION_REQUIRED',
                          'message': 'Lost submitter; reconcile or cancel the recorded scheduler job before retrying', 'action': 'Collect remote job result, or confirm cancellation and resume this task'}}
            else:
                confirmed = terminate_owned(identity) if identity else False
                result = {'outcome': 'infra_error' if confirmed else 'external_blocked',
                          'failure': {'code': 'CONTROLLER_RESTART', 'message': 'Prior local attempt interrupted; old process identity ' + ('released' if confirmed else 'unknown'), 'retryable': confirmed},
                          'release': {'local_process_group_released': confirmed}, 'process': identity}
                checkpoint = self.root / 'attempts' / attempt_id / 'usage-checkpoint.json'
                if checkpoint.is_file():
                    saved = json.loads(checkpoint.read_text())
                    result['session_id'] = saved.get('session_id') or (identity or {}).get('session_id')
                    if saved.get('source'):
                        result['usage'] = [{'id': 'codex-checkpoint', 'provider': saved['provider'], 'model': saved['model'], **saved['usage']}]
                elif (identity or {}).get('session_id'):
                    result['session_id'] = identity['session_id']
            with self.store.transaction():
                self.store.db.execute('UPDATE tasks SET lease_owner=? WHERE id=?', (self.owner, task['id']))
            task.update(attempt_id=attempt_id, lease_owner=self.owner)
            self._complete(task, result)

    def _spec(self, task):
        spec = dict(task['spec'])
        if task['kind'] in {'evaluate','smoke'} and spec.get('algorithm_binding'):
            from .candidate_scope import binding_for
            if binding_for(self.store,task['candidate_id'],task['scope'],self.config,spec) != spec['algorithm_binding']:
                raise ValueError('Shared algorithm binding changed before launch')
        if task['kind'] == 'controller' and self.native:
            spec = self.native.execution_spec(task)
        if task['kind'] == 'conversation':
            from .conversation import execution_spec
            spec = execution_spec(self.store, self.config, task)
        candidate = next((c for c in self.store.candidates() if c['id'] == task['candidate_id']), None)
        attempt_dir = self.root / 'attempts' / task['attempt_id']
        if task['kind'] in {'proposal', 'repair'} and candidate:
            source = attempt_dir / 'source'
            source.parent.mkdir(parents=True, exist_ok=True)
            settings = self.config.get('search', {}).get('scopes', {}).get(task['scope'], {})
            if task['scope'] == '__shared__' and self.config.get('tree_search',{}).get('enabled'):
                settings = next(iter(self.config.get('search',{}).get('scopes',{}).values()),{})
            origin = settings.get('runtime_source') if spec.get('artifact_target') == 'runtime' else candidate['artifact']
            if not origin:raise ValueError('Runtime engineering repair needs runtime_source, never a prompt-only candidate')
            shutil.copytree(origin, source,
                            ignore=shutil.ignore_patterns('.git', 'node_modules', '__pycache__', '.pytest_cache', 'state.sqlite*', 'logs', 'private', 'dist'),
                            symlinks=True)
            # Candidate writes stay in this isolated copy; retain every completed
            # source tree even when its immediate score is low.
            spec['cwd'] = str(source)
            if task['kind'] == 'proposal' and spec.get('research'):
                from .evidence import export_dev
                evidence_rewrites=[]
                for index, path in enumerate(spec.get('dev_evidence_paths', [])):
                    public_path = export_dev(path, attempt_dir / 'evidence' / str(index))
                    spec['prompt'] = spec['prompt'].replace(path, str(public_path))
                    evidence_rewrites.append((path,str(public_path)))
                spec['hide_paths'] = [self.config.get('experiment_phase', {}).get('campaign') or str(self.root)]
                # The worker hides the whole run then rebinds only this attempt.
                # Export the accepted public research projection into that visible
                # attempt; never unhide the database/evaluator or copy raw reports.
                if spec.get('tree_proposal_id'):
                    proposal = self.store.db.execute('SELECT * FROM tree_proposals WHERE id=?',
                        (spec['tree_proposal_id'],)).fetchone()
                    if not proposal:raise ValueError('TREE_PROPOSAL_CONTEXT_UNAVAILABLE: proposal is not recorded')
                    research_task = self.store.task(proposal['research_task_id'])
                    if not research_task:raise ValueError('TREE_PROPOSAL_CONTEXT_UNAVAILABLE: research task is missing')
                    research_result = research_task.get('result') or {}
                    review = research_result.get('research_review') or {}
                    evidence_dir = attempt_dir / 'evidence' / 'research'
                    evidence_dir.mkdir(parents=True, exist_ok=True)
                    facts_path = Path(research_task['spec'].get('research_facts_file', ''))
                    facts = json.loads(facts_path.read_text()) if facts_path.is_file() else {}
                    def pick(value, keys):
                        return {key:value[key] for key in keys if isinstance(value,dict) and key in value}
                    public_facts = {'schema':'self-evolution.public-research-context.v1',
                        'run':pick(facts.get('run',{}),('id','goal','deadline')),
                        'scopes':facts.get('scopes',[]),
                        'task_context':{scope:{'benchmark':item.get('benchmark'),
                            'public_dev_goal_examples':[pick(example,('instruction','truncated'))
                                for example in item.get('public_dev_goal_examples',[])]}
                            for scope,item in facts.get('task_context',facts.get('navigation_context',{})).items()},
                        'algorithm_versions':{'rows':[pick(row,('id','parent_id','scopes','status','proposal'))
                            for row in facts.get('algorithm_versions',{}).get('rows',[])]},
                        'history_by_scope':{scope:{'results':{'rows':[pick(row,('candidate_id','scope','model','split','recorded_count','valid_count','successes','last_measurement_at'))
                            for row in item.get('results',{}).get('rows',[]) if row.get('split')=='dev']}}
                            for scope,item in facts.get('history_by_scope',{}).items()}}
                    if facts.get('task_objective'):
                        public_facts['task_objective'] = facts['task_objective']
                    body = json.loads(proposal['body'])
                    public_report = {'schema':'self-evolution.accepted-research-projection.v1',
                        'summary':review.get('summary'),
                        'findings':[pick(row,('claim','evidence_refs','status')) for row in review.get('findings',[])],
                        'accepted_proposal':pick(body,('title','parent_candidate_id','inspiration_ids','benchmark_scopes',
                            'hypothesis','evidence_refs','implementation_outline','validation','falsification')),
                        'source_task_id':research_task['id'], 'proposal_id':proposal['id'],
                        'note':'Public validated report projection; raw reports/evaluator files remain hidden.'}
                    exported_facts = evidence_dir / 'facts.json';exported_report = evidence_dir / 'report.json'
                    source_report = (research_result.get('artifacts') or {}).get('report')
                    replacements=[*evidence_rewrites,(str(facts_path),str(exported_facts)),
                        (source_report,str(exported_report)),(str(candidate['artifact']),str(source))]
                    def rewrite_public(value):
                        if isinstance(value,str):
                            for original,replacement in replacements:
                                if original and original != '.':value=value.replace(original,replacement)
                        elif isinstance(value,dict):value={k:rewrite_public(v) for k,v in value.items()}
                        elif isinstance(value,list):value=[rewrite_public(v) for v in value]
                        return value
                    exported_facts.write_text(json.dumps(rewrite_public(public_facts),ensure_ascii=False,indent=2)+'\n')
                    exported_report.write_text(json.dumps(rewrite_public(public_report),ensure_ascii=False,indent=2)+'\n')
                    provenance = {'research_task_id':research_task['id'],'proposal_id':proposal['id'],
                        'facts_source':str(facts_path),'facts_source_sha256':hashlib.sha256(facts_path.read_bytes()).hexdigest() if facts_path.is_file() else None,
                        'report_source':source_report,
                        'report_source_sha256':hashlib.sha256(Path(source_report).read_bytes()).hexdigest() if source_report and Path(source_report).is_file() else None,
                        'exported_facts':str(exported_facts),'exported_report':str(exported_report),
                        'exported_facts_sha256':hashlib.sha256(exported_facts.read_bytes()).hexdigest(),
                        'exported_report_sha256':hashlib.sha256(exported_report.read_bytes()).hexdigest()}
                    (evidence_dir/'provenance.json').write_text(json.dumps(provenance,indent=2)+'\n')
                    for original,replacement in replacements:
                        if original and original != '.':spec['prompt']=spec['prompt'].replace(original,replacement)
                    spec['public_research_context']=provenance
                    spec['prompt'] += ('\nAccepted public research facts: '+str(exported_facts)+
                        '\nAccepted research report projection: '+str(exported_report)+
                        '\nThese exported files are readable in this attempt; original research and private evaluation directories stay hidden.')
            spec['prompt'] += ('\nOnly modify this copied candidate source: ' + str(source) +
                               '\nReturn top-level candidate={artifact:' + json.dumps(str(source)) +
                               ',proposal:<short falsifiable mechanism and prediction>} in result JSON. ' +
                               ('Do not edit the parent, evaluator or hidden tasks. This is an engineering worker: you may repair orchestration in this source and return a publishable revision; the responsible Codex owner will deploy and verify it. ' if self.native and spec.get('artifact_target') == 'runtime' else
                                'Do not edit the parent, evaluator, hidden tasks or outer controller. ') +
                               'Do not launch cloud jobs or call tested navigation models; evaluation is queued separately.')
            if spec.get('artifact_target') != 'runtime':
                preparation = settings.get('candidate_preparation', {})
                validator = Path(__file__).parent / 'validate_candidate.mjs'
                dependency_root = Path(preparation.get('dependency_root', str(Path(__file__).resolve().parents[2]))).resolve()
                node = preparation.get('node', 'node')
                if spec.get('hide_paths'):
                    import subprocess
                    hidden = [Path('/tmp'), *[Path(path).resolve() for path in spec['hide_paths']]]
                    def visible(path):
                        resolved = Path(path).resolve()
                        return not any(resolved == root or resolved.is_relative_to(root) for root in hidden)
                    node_path=shutil.which(node)
                    if not node_path or not visible(node_path):raise ValueError('VALIDATOR_VISIBILITY: Node is hidden or unavailable')
                    original_validator = validator.resolve()
                    validator_sha = hashlib.sha256(original_validator.read_bytes()).hexdigest()
                    workspace = Path(self.config.get('agent_native',{}).get('workspace',Path(__file__).resolve().parents[2])).resolve()
                    choices = (original_validator, workspace/'validate_candidate.mjs',
                        workspace/'tools/self_evolution/validate_candidate.mjs',
                        dependency_root/'tools/self_evolution/validate_candidate.mjs')
                    validator = next((path for path in choices if path.is_file() and visible(path)
                        and hashlib.sha256(path.read_bytes()).hexdigest()==validator_sha),None)
                    if validator is None:
                        raise ValueError('VALIDATOR_VISIBILITY: no readable validator matches the loaded revision')
                    resolver = ("const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');"
                        "const req=require('node:module').createRequire(path.resolve(process.argv[1],'packages/dsh-runtime/package.json'));"
                        "console.log(JSON.stringify(['@deepseek-ai/cordis','@deepseek-ai/dsh-system-prompt','@deepseek-ai/dsh-tools'].map(name=>{"
                        "const file=fs.realpathSync(req.resolve(name));return {name,path:file,sha256:crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')};})))")
                    def modules(root):
                        command=[node,'-e',resolver,str(root)]
                        result=subprocess.run(command,capture_output=True,text=True,timeout=20,check=True)
                        return json.loads(result.stdout.strip())
                    try:
                        expected_modules=modules(dependency_root)
                        original_dependency_root=dependency_root
                        expected_hashes={row['name']:row['sha256'] for row in expected_modules}
                        compatible=[]
                        for root in dict.fromkeys((dependency_root,workspace)):
                            if not visible(root):continue
                            try:rows=modules(root)
                            except (OSError,ValueError,subprocess.SubprocessError):continue
                            if ({row['name']:row['sha256'] for row in rows}==expected_hashes and
                                    all(visible(row['path']) for row in rows)):
                                compatible.append((root,rows));break
                        if not compatible:raise ValueError('no visible matching DSH dependencies')
                        dependency_root,resolved_modules=compatible[0]
                    except (OSError,ValueError,subprocess.SubprocessError) as error:
                        raise ValueError('VALIDATOR_DEPENDENCY_VISIBILITY: '+str(error)[:500]) from error
                    spec['candidate_validation_provenance']={'original_validator':str(original_validator),
                        'validator':str(validator),'validator_sha256':validator_sha,
                        'original_dependency_root':str(original_dependency_root),'dependency_root':str(dependency_root),
                        'modules':resolved_modules,'visibility':'outside_hidden_roots; read-only filesystem mount'}
                    evidence_dir=attempt_dir/'evidence';evidence_dir.mkdir(parents=True,exist_ok=True)
                    (evidence_dir/'validator-provenance.json').write_text(json.dumps(spec['candidate_validation_provenance'],indent=2)+'\n')
                spec['prompt'] += ('\nNative DSH contract preparation (CPU only): ' + json.dumps([
                    node, str(validator), str(source), str(dependency_root)]) +
                    '\nRun this real ToolRuntime registration validator; fake register unit tests do not establish native compatibility. ' +
                    'DSH output schemas require a single type string; nullable types use oneOf:[{type:<type>},{type:"null"}], never type arrays. ' +
                    'Do not combine type and oneOf. Supported structural keywords are properties, required, additionalProperties, items, enum, const; unsupported schema constraints must stay in existing execution checks.')
        values = {'run_root': str(self.root), 'attempt_dir': str(attempt_dir), 'attempt_id': task['attempt_id'],
                  'artifact': candidate['artifact'] if candidate else '', 'candidate_id': task['candidate_id'] or ''}
        def expand(value):
            if isinstance(value, str):
                for key, replacement in values.items():
                    value = value.replace('{' + key + '}', replacement)
                return value
            if isinstance(value, list):return [expand(x) for x in value]
            if isinstance(value, dict):return {k: expand(v) for k, v in value.items()}
            return value
        spec = expand(spec)
        attempt_dir.mkdir(parents=True, exist_ok=True)
        if task['kind'] in {'evaluate', 'smoke'} and candidate:
            from .native_contract import prepare_candidate
            preparation = self.config.get('search', {}).get('scopes', {}).get(task['scope'], {}).get('candidate_preparation', {})
            prepare_candidate(candidate['artifact'], attempt_dir, **preparation)
        if spec.get('batch'):
            batch = {**spec['batch'], 'tasks': spec.get('units', []),
                     'config': {**spec['batch'].get('config', {}), 'artifact': spec.get('deployed_artifact', values['artifact']),
                                'candidate_id': task['candidate_id'], 'model': spec.get('model'),
                                'split': spec.get('split', 'dev')}}
            if spec.get('algorithm_binding'):
                batch['algorithm_binding'] = spec['algorithm_binding']
                batch['config']['algorithm_binding'] = spec['algorithm_binding']
            # The transport validates the scheduled consumer against its foundation
            # receipt. Preserve top-level execution bindings in the actual batch.
            for key in ('consumer', 'runtime_publication'):
                if key in spec:
                    if key in batch and batch[key] != spec[key]:
                        raise ValueError('BATCH_EXECUTION_BINDING_MISMATCH: ' + key)
                    batch[key] = deepcopy(spec[key])
            if spec.get('integration_smoke'):
                batch['config']['integration_smoke'] = spec['integration_smoke']
            argv = spec.get('job', {}).get('argv', [])
            if len(argv)>1 and str(argv[1]).endswith('/bootstrap.py'):
                batch['runtime_foundation'] = str(Path(argv[1]).parent)
            (attempt_dir / 'batch.json').write_text(json.dumps(batch, ensure_ascii=False, indent=2) + '\n')
        (attempt_dir / 'job.json').write_text(json.dumps(spec, ensure_ascii=False, indent=2) + '\n')
        return spec

    def plan(self):
        from .scheduling import iteration_seconds
        search = self.config.get('search', {})
        if not search.get('enabled') or self.store.meta('status') not in {'ready', 'running'}:
            return 0
        tasks = self.store.tasks()
        if not self.config['limits'].get('resource_classes') and self.queued_capacity(tasks) >= self.config['limits']['max_workers']:
            return 0
        scopes = search.get('scopes', {})
        items = list(scopes.items())
        cursor = self.store.meta('scope_cursor', 0) % max(1, len(items))
        for offset in range(len(items)):
            index = (cursor + offset) % len(items)
            scope, settings = items[index]
            current = [t for t in tasks if t['scope'] == scope]
            version = self.store.meta('search_decision_index', 0)
            rng = random.Random(str(search.get('seed', 0)) + ':' + scope + ':' + str(version))
            pending = [{'candidate_id': t['candidate_id'], 'scope': scope,
                        'action': 'expand' if t['kind'] in {'proposal', 'repair'} else 'evaluate'}
                       for t in current if t['kind'] in {'evaluate', 'proposal', 'repair'} and t['state'] in {'ready', 'running', 'waiting_external'}]
            population = self.store.candidates()
            # Exhausted infra attempts freeze only this node for autonomous work;
            # a human repair/resume or a new version can make it eligible again.
            superseded = set(self.store.meta('superseded_tasks', []))
            unavailable = {t['candidate_id'] for t in current if t['state'] == 'unavailable' and t['id'] not in superseded}
            population = [{**c, 'status': 'retired'} if c['id'] in unavailable else c for c in population]
            options = {**search.get('policy', {}), 'model': settings['model'],
                       'max_evaluations_per_candidate': len(settings['episodes'])}
            limit = settings.get('max_expansions')
            if limit is not None and sum(t['kind'] == 'proposal' for t in current) >= limit:
                options['max_candidates'] = max(1, sum(c['scope'] == scope for c in population))
            if search.get('paired_before_expand'):
                # Finish each new candidate's DEV and paired selection before
                # opening another branch in this scope. Failed nodes are skipped.
                unfinished = [c for c in population if c['scope'] == scope and c['parent_id']
                              and c['status'] == 'active' and not any(
                                  t['candidate_id'] == c['id'] and t['kind'] == 'evaluate'
                                  and t['spec'].get('split') == 'selection' and t['state'] == 'done'
                                  for t in current)]
                if unfinished or any(t['kind'] == 'proposal' and t['state'] in {'ready','running'} for t in current):
                    options['max_candidates'] = max(1, sum(c['scope'] == scope for c in population))
            choice = choose(population, self.store.evaluations(), scope=scope, rng=rng, pending=pending, config=options)
            if choice is None:
                continue
            cid = choice['candidate_id']
            if choice['action'] == 'evaluate':
                used = {u['episode_id'] for t in current if t['kind'] == 'evaluate' and t['candidate_id'] == cid for u in t['spec'].get('units', [])}
                units = [u for u in settings['episodes'] if u['episode_id'] not in used][:settings.get('batch_size', 1)]
                if not units:
                    continue
                spec = {**settings['executor'], 'units': units, 'model': settings['model'], 'split': 'dev'}
                # Native worker consumes this exact JobSpec, not edited Python templates.
                if 'argv' in spec:spec['argv'] = [str(x).replace('{job_file}', '{attempt_dir}/job.json') for x in spec['argv']]
                self.enqueue('evaluate', spec, scope=scope, candidate_id=cid,
                             dedupe_key=f"eval:{cid}:" + ','.join(u['episode_id'] for u in units), max_attempts=spec.pop('max_attempts', 2))
            else:
                required = iteration_seconds(self.store, scope, settings)
                if self.deadline is not None and time.time() + required > self.deadline:
                    key = 'drain:' + scope
                    if not self.store.meta(key):
                        with self.store.transaction():
                            self.store.set_meta(key, True)
                            self.store.event('search_draining', scope=scope, required_seconds=required, reason='Complete proposal/DEV/selection chain cannot fit user deadline')
                    continue
                if limit is not None and sum(t['kind'] == 'proposal' for t in current) >= limit:
                    continue
                observations = [e for e in self.store.evaluations() if e['scope'] == scope and e['split'] == 'dev']
                parent_observations = [e for e in observations if e['candidate_id'] == cid]
                outcomes = [{k: e[k] for k in ['candidate_id', 'episode_id', 'valid', 'success', 'metrics']} for e in parent_observations + [e for e in observations[-8:] if e['candidate_id'] != cid]]
                evidence = []
                for completed in current:
                    if completed['kind'] != 'evaluate' or completed['spec'].get('split') != 'dev':
                        continue
                    for episode in (completed.get('result') or {}).get('episodes', []):
                        rows = [e for e in episode.get('evaluations', []) if e.get('split') == 'dev' and e.get('model') == settings['model']]
                        artifacts = episode.get('artifacts', {})
                        if rows and artifacts.get('native_result'):
                            evidence.append({'candidate_id': completed['candidate_id'],
                                             'episode_ids': [e['episode_id'] for e in rows],
                                             'native_result': artifacts['native_result']})
                parent_evidence = [e for e in evidence if e['candidate_id'] == cid]
                relevant = parent_evidence + [e for e in evidence[-4:] if e['candidate_id'] != cid]
                prompt = (Path(__file__).parent / 'proposal.md').read_text() + '\n' + json.dumps({'scope': scope, 'parent': cid, 'recent_observations': outcomes, 'dev_evidence': relevant}, ensure_ascii=False)
                prompt += '\n' + settings.get('research_goal', '')
                spec = {'kind': 'codex', 'prompt': prompt, 'timeout_seconds': settings.get('proposal_seconds'), 'gpus': 0,
                        'web_search': settings.get('web_search', True), 'research': True,
                        'dev_evidence_paths': [e['native_result'] for e in relevant],
                        'estimated_seconds': settings.get('proposal_estimated_seconds', 300 if settings['executor'].get('batch') else 1)}
                self.enqueue('proposal', spec, scope=scope, candidate_id=cid,
                             dedupe_key=f"expand:{cid}:{sum(t['kind']=='proposal' for t in current)}")
            with self.store.transaction():
                self.store.set_meta('last_search', {'scope': scope, **choice})
                self.store.set_meta('search_decision_index', version + 1)
                self.store.set_meta('scope_cursor', index + 1)
            return 1
        return 0

    def repair(self):
        """One bounded engineering work item per real machine failure/version."""
        policy = self.config.get('repair', {})
        if not policy.get('enabled'):
            return 0
        tasks = self.store.tasks()
        superseded = set(self.store.meta('superseded_tasks', []))
        active_candidates = {c['id'] for c in self.store.candidates() if c['status'] == 'active'}
        for failed in tasks:
            if failed['kind'] not in {'evaluate', 'smoke'} or failed['state'] != 'unavailable' or not failed['candidate_id']:
                continue
            if failed['id'] in superseded or failed['candidate_id'] not in active_candidates:
                continue
            issue = self._repair_failure(failed)
            code = issue.get('code')
            result = failed.get('result') or {}
            if (result.get('workload_diagnostic') or result.get('body', {}).get('workload_diagnostic')
                    or (failed.get('failure') or {}).get('workload_diagnostic')
                    or code in {'GPU_CAPACITY_UNAVAILABLE', 'POD_SCHEDULING_FAILED', 'WORKLOAD_STARTUP_FAILED',
                                'REMOTE_RELEASE_UNCONFIRMED', 'REMOTE_TIMEOUT', 'REMOTE_CANCELLED'}):
                continue
            if not code or code in {'DEPENDENCY_UNAVAILABLE', 'RUN_LIMIT'}:
                continue
            if (failed.get('result') or {}).get('smoke_review', {}).get('failure_domain') == 'actor_completeness':
                continue
            settings = self.config.get('search', {}).get('scopes', {}).get(failed['scope'], {})
            if code != 'CANDIDATE_PLUGIN_CONTRACT' and not settings.get('runtime_source'):
                continue
            repairs = [t for t in tasks if t['kind'] == 'repair' and t['scope'] == failed['scope']]
            # Bound one incident/source version, not all future distinct repairs.
            candidate = next(c for c in self.store.candidates() if c['id'] == failed['candidate_id'])
            from .candidate import manifest
            try:version = manifest(candidate['artifact'])['sha256']
            except (OSError, ValueError):
                # Missing/malformed source must not crash the sole controller.
                version = 'unreadable:' + str(candidate['artifact'])
            signature = hashlib.sha256(json.dumps([code, issue.get('message', '').split('\n')[0],
                version, settings.get('runtime_revision', settings.get('runtime_source'))], sort_keys=True).encode()).hexdigest()[:24]
            key = f"repair:{failed['candidate_id']}:{signature}"
            if any(t['dedupe_key'] == key for t in repairs):
                continue
            prompt = ('Repair the concrete outer runtime/API/sensor fault below. This is engineering, not a navigation hypothesis. '
                      'Use the copied source and preserve the original failed attempt. Fix the cause, add the smallest regression '
                      'check, return a new candidate artifact for a future run. If runtime_source and deployment tools are available, publish an immutable runtime and return top-level runtime_deployment={executor:<same native execution protocol, new paths>,source_sha256:<actual source hash>,publication_receipt:<actual publisher receipt>}; the controller queues a fresh attempt. Never alter the model, scenes, public tasks or evaluator semantics. No historical outcome changes, no GPU/model '
                      'experiments, no new supervisors or review queues.\n' + json.dumps({'failure': issue,
                       'first_error': (failed['result'] or {}).get('first_error'), 'attempt_directory': str(self.root / 'attempts' / (failed['id'] + '-' + str(failed['attempts'])))}, ensure_ascii=False))
            target = 'runtime'
            if code == 'CANDIDATE_PLUGIN_CONTRACT':
                target = 'candidate'
                prompt = ('Fix only the native DSH plugin registration contract in this copied child artifact. '
                          'Preserve prompt, tool behavior, hypothesis and all original failed sources. '
                          'Replace unsupported nullable type arrays with equivalent oneOf schemas; do not change navigation decisions. '
                          'Run the real installed DSH validator provided below and existing module unit tests. '
                          'Return the child artifact; existing controller will schedule native smoke and evaluation.\n' +
                          json.dumps({'failure': issue}, ensure_ascii=False))
            self.enqueue('repair', {'kind': 'codex', 'prompt': prompt, 'artifact_target':target, 'web_search':target == 'runtime',
                                   'incident_signature':signature, 'failed_task_id':failed['id'],
                                   'timeout_seconds': policy.get('seconds'), 'gpus': 0},
                         scope=failed['scope'], candidate_id=failed['candidate_id'], dedupe_key=key, max_attempts=1, priority=10)
            return 1
        return 0

    def _repair_failure(self, task):
        issue = task.get('failure') or {}
        if issue.get('code') not in {'SCHEDULER_FAILED', 'NATIVE_RECEIPT_INCOMPLETE'}:return issue
        from .native_contract import historical_failure
        cache = self.__dict__.setdefault('_native_failure_cache', {})
        key = (task['id'], task['attempts'])
        if key not in cache:
            cache[key] = historical_failure(self.root / 'attempts' / (task['id'] + '-' + str(task['attempts']))) or issue
        return cache[key]

    def recover_phase_handoff(self):
        """Clear only an obsolete operator-stop projection proven by live work."""
        handoff = self.store.meta('phase_handoff') or {}
        if (self.conversation_only or self.store.meta('status') != 'ready'
                or handoff.get('state') != 'stopped' or handoff.get('reason') != 'operator_stop'
                or handoff.get('release_pending') or self.pending_reconciliation()
                or (self.deadline is not None and time.time() >= self.deadline)):
            return False
        tasks = [t['id'] for t in self.store.tasks() if t['id'] in self.running
                 and t['state'] == 'running' and t['lease_owner'] == self.owner]
        if not tasks:return False
        with self.store.transaction():
            self.store.event('phase_handoff_recovered', campaign_id=self.config['id'],
                             run_root=str(self.root.resolve()), owner=self.owner,
                             running_tasks=tasks, previous=handoff)
            self.store.set_meta('phase_handoff', None)
        return True

    def apply_runtime_repairs(self):
        """Use a published repair only for newly identified work, never a running spec."""
        changed = False
        for repair in self.store.tasks():
            if repair['kind'] != 'repair' or repair['state'] != 'done' or self.store.meta('applied:' + repair['id']):continue
            if repair['spec'].get('artifact_target') == 'candidate':continue
            result = repair.get('result') or {}
            deployment = result.get('runtime_deployment')
            if not isinstance(deployment, dict) or not isinstance(deployment.get('executor'), dict):
                settings = self.config['search']['scopes'][repair['scope']]
                policy = settings.get('runtime_publication')
                if not policy:
                    key = 'runtime_publication_missing:' + repair['id']
                    if not self.store.meta(key):
                        with self.store.transaction():
                            self.store.set_meta(key,True)
                            self.store.event('runtime_publication_missing',repair['id'],reason='Repair source exists but no publisher is configured')
                    continue
                key = 'runtime-publication:' + repair['id']
                task = next((t for t in self.store.tasks() if t['dedupe_key']==key),None)
                if task is None:
                    from .worker import _atomic_json
                    directory=self.root/'deployments'/repair['id'];directory.mkdir(parents=True,exist_ok=True)
                    config_file=directory/'publication-spec.json'
                    source=result.get('runtime_artifact') or result.get('candidate',{}).get('artifact')
                    if not source:continue
                    spec={**policy,'repair_id':repair['id'],'source':source,
                          'reference_source':settings['runtime_source'],'executor':settings['executor'],
                          'remote_directory':str(Path(policy['remote_root'])/repair['id'])}
                    _atomic_json(config_file,spec)
                    self.enqueue('deployment',{'kind':'command','gpus':0,'cwd':str(Path(__file__).resolve().parents[2]),
                        'argv':[sys.executable,'-m','tools.self_evolution.runtime_publication','--spec',str(config_file)],
                        'timeout_seconds':180,'require_result':True,'repair_id':repair['id']},
                        scope=repair['scope'],dedupe_key=key,priority=15,max_attempts=1)
                    changed=True
                    continue
                if task['state']!='done':continue
                deployment=(task.get('result') or {}).get('runtime_deployment')
                if not isinstance(deployment,dict) or not isinstance(deployment.get('executor'),dict):continue
            if not deployment.get('source_sha256') or not deployment.get('publication_receipt'):continue
            executor = deepcopy(deployment['executor'])
            if 'env' in executor or executor.get('kind') not in {'mdak','command'}:continue
            settings = self.config['search']['scopes'][repair['scope']]
            if any(t['scope']==repair['scope'] and t['state']=='running' for t in self.store.tasks()):continue
            active={c['id'] for c in self.store.candidates() if c['status']=='active'}
            old_tasks = [t for t in self.store.tasks() if t['scope']==repair['scope'] and t['kind']=='evaluate'
                         and t['state']=='unavailable' and t['candidate_id'] in active
                         and self._repair_failure(t).get('code') != 'CANDIDATE_PLUGIN_CONTRACT']
            updated = deepcopy(self.config);updated['search']['scopes'][repair['scope']]['executor'] = executor
            updated['search']['scopes'][repair['scope']]['runtime_revision'] = deployment['source_sha256']
            self.config = updated
            from .worker import _atomic_json
            _atomic_json(self.root/'evolution.json',updated)
            with self.store.transaction():
                self.store.set_meta('applied:'+repair['id'],deployment['source_sha256'])
                self.store.set_meta('superseded_tasks',list(dict.fromkeys(self.store.meta('superseded_tasks',[])+[t['id'] for t in self.store.tasks() if t['scope']==repair['scope'] and t['state']=='unavailable' and self._repair_failure(t).get('code') != 'CANDIDATE_PLUGIN_CONTRACT'])))
                self.store.event('runtime_deployment_applied',repair['id'],source_sha256=deployment['source_sha256'],effect='new attempts only')
            for old in old_tasks:
                spec={**executor,'units':old['spec']['units'],'model':old['spec']['model'],'split':old['spec'].get('split','dev')}
                self.enqueue('evaluate',spec,scope=old['scope'],candidate_id=old['candidate_id'],
                    dedupe_key='runtime-repair:'+repair['id']+':'+old['id'],max_attempts=2)
            changed = True
        return changed

    def apply_candidate_repairs(self):
        """Register compatibility children for ordinary smoke/evaluation once."""
        changed = False
        for repair in self.store.tasks():
            if (repair['kind'] != 'repair' or repair['state'] != 'done'
                    or repair['spec'].get('artifact_target') != 'candidate'
                    or self.store.meta('applied:' + repair['id'])):continue
            child = (repair.get('result') or {}).get('candidate_id')
            if not child:continue
            settings = self.config['search']['scopes'][repair['scope']]
            failed = self.store.task(repair['spec'].get('failed_task_id', ''))
            previous = failed['spec'] if failed and failed['kind'] == 'evaluate' else {}
            spec = {**deepcopy(settings['executor']),
                    'units': previous.get('units', settings['episodes']),
                    'model': settings['model'], 'split': previous.get('split', 'dev')}
            # Store.enqueue supplies the existing versioned smoke dependency.
            evaluation = self.enqueue('evaluate', spec, scope=repair['scope'], candidate_id=child,
                dedupe_key='candidate-repair:' + repair['id'], max_attempts=2)
            with self.store.transaction():
                self.store.set_meta('applied:' + repair['id'], {'candidate_id': child, 'evaluation_task': evaluation})
                self.store.db.execute("UPDATE candidates SET status='retired' WHERE id=?", (repair['candidate_id'],))
                self.store.event('candidate_repair_applied', repair['id'], candidate_id=child,
                                 evaluation_task=evaluation, effect='fresh smoke required; originals retained')
            changed = True
        return changed

    def selection(self):
        """A fixed paired checkpoint is an ordinary evaluation task, not a review."""
        tasks = self.store.tasks()
        if not self.config['limits'].get('resource_classes') and self.queued_capacity(tasks) >= self.config['limits']['max_workers']:
            return 0
        evaluations = self.store.evaluations()
        for scope, settings in self.config.get('search', {}).get('scopes', {}).items():
            cohort = settings.get('selection')
            if not cohort or not cohort.get('episodes'):
                continue
            baseline = cohort['baseline_id']
            nodes = [c for c in self.store.candidates() if c['scope'] == scope and c['status'] == 'active']
            for candidate in nodes:
                valid = {e['episode_id'] for e in evaluations if e['candidate_id'] == candidate['id'] and e['scope'] == scope and e['split'] == 'dev' and e['valid']}
                if (candidate['id'] != baseline or self.config.get('search', {}).get('paired_before_expand')) and len(valid) < cohort.get('after_dev', len(settings['episodes'])):
                    continue
                for cid in dict.fromkeys([baseline, candidate['id']]):
                    key = 'selection:' + scope + ':' + cid + (':' + settings['runtime_revision'] if settings.get('runtime_revision') else '')
                    if any(t['dedupe_key'] == key for t in tasks):continue
                    spec = {**settings['executor'], 'units': cohort['episodes'], 'model': settings['model'], 'split': 'selection'}
                    if 'argv' in spec:spec['argv'] = [str(x).replace('{job_file}', '{attempt_dir}/job.json') for x in spec['argv']]
                    spec['timeout_seconds'] = cohort.get('timeout_seconds', spec.get('timeout_seconds', 600))
                    if 'token_budget' in cohort:spec['token_budget'] = cohort['token_budget']
                    self.enqueue('evaluate', spec, scope=scope, candidate_id=cid, dedupe_key=key,
                                 max_attempts=spec.pop('max_attempts', 2), priority=5)
                    return 1
        return 0

    def queued_capacity(self, tasks):
        ready = 0
        by_id = {t['id']: t for t in tasks}
        for task in tasks:
            if task['state'] == 'running':ready += 1
            elif task['state'] == 'ready' and all(by_id[d]['state'] == 'done' for d in task['dependencies']):
                spec = task['spec']
                if (self.deadline is None or time.time() + (spec.get('timeout_seconds') or 0) <= self.deadline) and spec.get('gpus', 0) <= self.config['limits']['max_gpus']:
                    ready += 1
        return ready

    def pending_reconciliation(self):
        for task in self.store.tasks():
            if task['state'] != 'waiting_external' or task['spec'].get('kind') != 'mdak':continue
            attempt_id = task['id'] + '-' + str(task['attempts'])
            record = self.store.meta('remote_reconciliation:' + attempt_id, {})
            directory = self.root / 'attempts' / attempt_id
            if task['spec'].get('integration_smoke'):directory /= 'body'
            try:identity = json.loads((directory / 'scheduler.json').read_text())
            except (OSError, ValueError):continue
            if isinstance(identity, dict) and identity.get('job_id') and not record.get('terminal') and record.get('checks', 0) < 6:return True
        return False

    def reconcile_external(self):
        """Bounded low-frequency same-job observations, including after the deadline.

        Persist counts before I/O so restarts cannot reset the polling allowance.
        Terminal observations release reservations, never retry the original task.
        """
        from .scheduler import MdAkReconciliation
        changed = False
        now = time.time()
        for attempt_id, (task_id, execution) in list(self.reconciling.items()):
            receipt = execution.poll()
            if receipt is None:continue
            previous = self.store.meta('remote_reconciliation:' + attempt_id, {})
            self.store.reconcile_remote(task_id, attempt_id, {**previous, **receipt})
            del self.reconciling[attempt_id]
            changed = True
        for task in self.store.tasks():
            if task['state'] != 'waiting_external' or task['spec'].get('kind') != 'mdak':continue
            attempt_id = task['id'] + '-' + str(task['attempts'])
            if attempt_id in self.reconciling:continue
            previous = self.store.meta('remote_reconciliation:' + attempt_id, {})
            # Six reads, five minutes apart. This is cleanup, not experiment time.
            if previous.get('terminal') or previous.get('checks', 0) >= 6 or now < previous.get('next_at', 0):continue
            directory = self.root / 'attempts' / attempt_id
            if task['spec'].get('integration_smoke'):directory /= 'body'
            journal = directory / 'scheduler.json'
            if not journal.exists():continue  # An ambiguous submit needs explicit identity resolution.
            record = {**previous, 'checks': previous.get('checks', 0) + 1, 'next_at': now + 300}
            self.store.reconcile_remote(task['id'], attempt_id, record)
            try:
                identity = json.loads(journal.read_text())
                if not isinstance(identity, dict):raise ValueError('scheduler identity must be an object')
                if not identity.get('job_id'):continue
                record.update(job_id=identity['job_id'], run_id=identity.get('run_id'))
                self.store.reconcile_remote(task['id'], attempt_id, record)
                spec_path = self.root / 'attempts' / attempt_id / 'job.json'
                spec = json.loads(spec_path.read_text()) if spec_path.exists() else task['spec']
                execution = MdAkReconciliation(spec, identity, directory / 'reconciliation' / str(record['checks'])).start()
                self.reconciling[attempt_id] = (task['id'], execution)
            except (OSError, ValueError, KeyError, TypeError) as error:
                with self.store.transaction():
                    self.store.event('remote_reconciliation_error', task['id'], message=str(error)[:1000])
            changed = True
        return changed

    def tick(self):
        changed = self.reconcile_external()
        service_file = self.root / 'controller-service.json'
        if service_file.exists() and time.time() - getattr(self, '_last_service_heartbeat', 0) >= 15:
            from .worker import _atomic_json
            service = json.loads(service_file.read_text())
            service['heartbeat_at'] = utc();_atomic_json(service_file, service)
            self._last_service_heartbeat = time.time()
        if self.reload_requested:
            self.reload_requested = False
            try:
                changed = self.reload_config()
            except (ValueError, KeyError, TypeError, OSError) as error:
                with self.store.transaction():
                    self.store.event('config_reload_rejected', error=str(error)[:1000])
                changed = True
        from .integrity_monitor import tick as integrity_tick
        changed = integrity_tick(self) or changed
        if not self.conversation_only and self.store.meta('status') in {'stopped', 'finished'}:
            self.stop('requested', final=self.store.meta('status'))
            return changed
        if not self.conversation_only and self.deadline is not None and time.time() >= self.deadline:
            self.stop('deadline', final='finished')
            return changed
        cancel_id = self.store.meta('conversation_cancel')
        cancelled_task = self.store.task(cancel_id) if cancel_id else None
        if cancelled_task and cancelled_task['state']=='ready' and cancelled_task['kind'] in {'conversation','controller'}:
            # Steering can arrive between owner enqueue and process start.
            with self.store.transaction():
                self.store.db.execute("UPDATE tasks SET state='cancelled',updated_at=? WHERE id=? AND state='ready'",(time.time(),cancel_id))
                self.store.set_meta('conversation_cancel',None)
                self.store.event('task_cancelled',cancel_id,reason='operator_cancel_reply_before_start')
            if self.native:self.native.completed(self.store.task(cancel_id))
            changed=True
        if cancel_id in self.running and self.running[cancel_id][0]['kind'] in {'conversation', 'controller'}:
            task, execution = self.running[cancel_id]
            result = execution.cancel('operator_cancel_reply')
            if result is not None:
                self._complete(task, {**result, 'outcome': 'cancelled'})
                del self.running[cancel_id]
                with self.store.transaction():self.store.set_meta('conversation_cancel', None)
                changed = True
        for task_id, (task, execution) in list(self.running.items()):
            cancellation = self.store.meta('task_cancel_requests', {}).get(task_id)
            result = execution.cancel(cancellation) if cancellation else execution.poll()
            if self.config.get('tree_search',{}).get('enabled'):
                from .infra_state import observe
                try:changed = observe(self.store,task,execution,result=result) or changed
                except (ValueError,KeyError,TypeError) as error:
                    issue=str(error)[:500]
                    if task.get('_progress_error') != issue:
                        self.store.event('infra_progress_error',task_id,message=issue)
                        task['_progress_error']=issue
            if cancellation and result is not None:
                result = {**result, 'outcome': 'cancelled'}
                with self.store.transaction():
                    pending = self.store.meta('task_cancel_requests', {});pending.pop(task_id, None)
                    self.store.set_meta('task_cancel_requests', pending)
            if result is None:
                phase = execution.identity.get('smoke_phase')
                if phase and phase != task.get('_smoke_phase'):
                    with self.store.transaction():self.store.event('smoke_phase', task_id, phase=phase)
                    task['_smoke_phase'] = phase
                self.store.heartbeat(task_id, self.owner, execution.identity)
                continue
            completion = self.root / 'attempts' / task['attempt_id'] / 'completion.json'
            completion.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
            self._complete(task, result)
            del self.running[task_id]
            changed = True
        if self.service_stopping:
            if self.publication_restart:
                from .attempt_service import handoff_ready
                for task_id,(task,execution) in list(self.running.items()):
                    if task['spec'].get('kind')=='mdak' and handoff_ready(execution.identity,self.root/'attempts'/task['attempt_id']):
                        self.store.heartbeat(task_id,self.owner,execution.identity)
                        self.store.event('attempt_service_handoff',task_id,attempt_id=task['attempt_id'],
                            executor=execution.identity,reason='controller_publication')
                        del self.running[task_id]  # Keep task/attempt/lease/capacity; next Controller attaches.
            publish(self.store, self.config)
            return changed
        pending=Path(self.root/'native-pending-deployment.json')
        if pending.exists():
            # Recover and observe old work while the supervisor checks startup.
            # Do not start new paid work until publication is acknowledged, so a
            # failing replacement can roll back without interrupting new tasks.
            from .attempt_service import read
            if (read(pending,{}) or {}).get('release')==str(Path(__file__).resolve().parents[2]):
                publish(self.store,self.config)
                return changed
        if self.conversation_only or self.store.meta('status') not in {'paused', 'stopped', 'finished'}:
            if not self.conversation_only:
                from .pipeline import ensure_baseline
                try:
                    changed = ensure_baseline(self.store, self.config) or changed
                except (ValueError, OSError) as error:
                    # Preserve an actionable gap; do not kill the owner that can
                    # repair it, or automatically retry a failed measurement.
                    issue = {'code': 'BASELINE_OBLIGATION_BLOCKED', 'message': str(error)}
                    if self.store.meta('pipeline_baseline_error') != issue:
                        with self.store.transaction():
                            self.store.set_meta('pipeline_baseline_error', issue)
                            self.store.event('pipeline_baseline_blocked', **issue)
                        changed = True
            if self.native:
                from .recovery import tick as recovery_tick
                changed = recovery_tick(self) or changed
                changed = self.native.tick() or changed
            elif not self.conversation_only:
                changed = self.apply_runtime_repairs() or changed
                changed = self.apply_candidate_repairs() or changed
                changed = bool(self.repair()) or changed
                changed = bool(self.selection()) or changed
                changed = bool(self.plan()) or changed
            while True:
                if self.config.get('tree_search',{}).get('enabled'):
                    from .resource_policy import snapshot as resource_snapshot, locked as resource_locked, record_applied
                    with resource_locked(self.root,self.config):
                        policy=resource_snapshot(self.root,self.config)
                        limits=deepcopy(self.config['limits'])
                        limits['max_gpus']=policy.get('max_gpus') if policy.get('max_gpus') is not None else 0
                        limits.setdefault('resource_classes',{})['gpu']=max(1,limits['max_gpus'])
                        if policy.get('max_gpus') is not None and policy.get('status') != 'invalid':record_applied(self.root,policy)
                        task=self.store.claim(self.owner,limits,None if self.conversation_only else self.deadline,conversation_only=self.conversation_only)
                else:
                    task = self.store.claim(self.owner, self.config['limits'], None if self.conversation_only else self.deadline, conversation_only=self.conversation_only)
                if not task:
                    break
                try:
                    spec = self._spec(task)
                except Exception as error:
                    issue = getattr(error, 'failure', {'code': 'PREPARE_FAILED', 'message': str(error)[:2000], 'retryable': False})
                    self._complete(task, {'outcome': 'infra_error', 'failure': issue, 'first_error': issue,
                                          'artifacts': getattr(error, 'artifacts', {}),
                                          'release': {'execution_not_started': True}})
                    changed = True
                    continue
                try:
                    execution = self.factory(spec, self.root / 'attempts' / task['attempt_id'], None if task['kind'] in {'conversation', 'integrity'} else self.deadline).start()
                    self.running[task['id']] = (task, execution)
                    self.store.heartbeat(task['id'], self.owner, execution.identity)
                except Exception as error:
                    self._complete(task, {'outcome': 'infra_error', 'failure': {'code': 'PREPARE_FAILED', 'message': str(error)[:2000], 'retryable': False}})
                changed = True
        if not self.native:changed = self.recover_phase_handoff() or changed
        publish(self.store, self.config)
        return changed

    def stop(self, reason='operator', final='stopped'):
        self.publication_restart = False  # Stop/deadline must cancel, never detach.
        if self.conversation_only:
            self.service_stopping = True
        else:
            self.store.stop(reason, final)
        for task_id, (task, execution) in list(self.running.items()):
            result = execution.cancel(reason)
            if result is None:result = execution.poll()
            if result is None:continue  # Remote cancellation must be observed, not assumed.
            self._complete(task, result if result.get('outcome') == 'external_blocked' else {**result, 'outcome': 'cancelled'})
            del self.running[task_id]
        publish(self.store, self.config)

    def run(self, until_idle=False):
        from .worker import _atomic_json
        service_file=self.root/'controller-service.json'
        fields=Path(f'/proc/{os.getpid()}/stat').read_text().rsplit(')',1)[1].split()
        _atomic_json(service_file,{'pid':os.getpid(),'start_ticks':int(fields[19]),'owner':self.owner,
                                   'mode':'conversation_only' if self.conversation_only else 'experiment','active':True})
        self.recover()
        delay = .1
        try:
            while True:
                self._apply_pending_stop()
                changed = self.tick()
                self._apply_pending_stop()
                if (self.service_stopping or (not self.conversation_only and self.store.meta('status') in {'stopped', 'finished'})) and not self.running and not self.reconciling and not self.pending_reconciliation():
                    break
                ready = any(t['state'] == 'ready' and (not self.conversation_only or t['kind'] in {'conversation', 'integrity'}) for t in self.store.tasks())
                if self.service_stopping and not self.running and not self.reconciling:break
                if until_idle and not self.running and not self.reconciling and not self.pending_reconciliation() and not ready and not changed:
                    break
                delay = .1 if changed else min(15, delay * 1.5)
                time.sleep(delay)
        except KeyboardInterrupt:
            self.stop('interrupt')
        finally:
            _atomic_json(service_file,{'pid':os.getpid(),'owner':self.owner,'active':False})


def watchdog(root):
    """No model, no projection state machine: only enforce the persisted deadline."""
    root = Path(root); config = json.loads((root / 'evolution.json').read_text())
    if config.get('deadline') is None or time.time() < epoch(config['deadline']):
        return False
    store = Store(root)
    store.stop('deadline', final='finished')
    remote = []
    for task in store.tasks():
        if task['state'] != 'running':continue
        row = store.db.execute('SELECT id,process FROM attempts WHERE task_id=? AND number=?', (task['id'], task['attempts'])).fetchone()
        identity = json.loads(row['process']) if row['process'] else None
        if task['spec'].get('kind') == 'mdak':
            if (root/'attempts'/row['id']/'attempt-service/request.json').exists():
                from .attempt_service import RemoteAttempt
                spec=json.loads((root/'attempts'/row['id']/'job.json').read_text())
                execution=RemoteAttempt(spec,root/'attempts'/row['id'],epoch(config['deadline'])).start()
                execution.cancel('deadline');remote.append((task,row['id'],execution));continue
            from .scheduler import MdAkExecution
            spec_path = root / 'attempts' / row['id'] / 'job.json'
            spec = json.loads(spec_path.read_text()) if spec_path.exists() else task['spec']
            directory = root / 'attempts' / row['id']
            if spec.get('integration_smoke'):
                if identity and identity.get('smoke_phase') == 'codex_check':terminate_owned(identity)
                directory = directory / 'body'
                spec['timeout_seconds'] = spec['smoke_body_seconds']
                if not (directory / 'scheduler.json').exists():
                    store.finish(task['id'], row['id'], {'outcome': 'cancelled', 'failure': {'code': 'DEADLINE', 'message': 'Smoke stopped before a scheduler identity was recorded'}, 'release': {'scheduler_released': False}})
                    continue
            execution = MdAkExecution(spec, directory, epoch(config['deadline'])).start()
            execution.cancel('deadline');remote.append((task, row['id'], execution));continue
        released = terminate_owned(identity) if identity else False
        store.finish(task['id'], row['id'], {'outcome': 'cancelled', 'failure': {'code': 'DEADLINE', 'message': 'Run deadline reached'},
                     'release': {'local_process_group_released': released, 'remote_release_confirmed': False if task['spec'].get('remote') else None}})
    while remote:
        for task, attempt_id, execution in list(remote):
            result = execution.poll()
            if result is not None:
                store.finish(task['id'], attempt_id, result)
                remote.remove((task, attempt_id, execution))
        if remote:time.sleep(.2)
    publish(store, config);store.close()
    return True
