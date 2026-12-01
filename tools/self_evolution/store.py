"""One transactional task queue; attempts and measurements are facts, not approvals."""
from contextlib import contextmanager
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import re
import shutil
import sqlite3
import time
import uuid

TERMINAL = {'done', 'failed', 'unavailable', 'cancelled'}
KINDS = {'preflight', 'proposal', 'development', 'repair', 'deployment', 'evaluate', 'smoke', 'analysis', 'coordination', 'conversation', 'integrity', 'controller', 'controller_recovery', 'research'}


def utc(value=None):
    return datetime.fromtimestamp(time.time() if value is None else value, timezone.utc).isoformat()


def epoch(value):
    if isinstance(value, (int, float)):
        return float(value)
    parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    if parsed.tzinfo is None:
        raise ValueError('Deadline requires timezone')
    return parsed.timestamp()


def dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def positive(value, label, allow_zero=False):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0 or (value == 0 and not allow_zero):
        raise ValueError(label + ' must be finite and positive')
    return value


SCHEMA = """
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks(
 id TEXT PRIMARY KEY,dedupe_key TEXT UNIQUE NOT NULL,kind TEXT NOT NULL,
 scope TEXT NOT NULL,candidate_id TEXT, spec TEXT NOT NULL,dependencies TEXT NOT NULL,
 state TEXT NOT NULL,priority INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,
 max_attempts INTEGER NOT NULL,available_at REAL NOT NULL,lease_owner TEXT,lease_until REAL,
 created_at REAL NOT NULL,updated_at REAL NOT NULL,failure TEXT,result TEXT);
CREATE TABLE IF NOT EXISTS attempts(
 id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES tasks(id),number INTEGER NOT NULL,
 started_at REAL NOT NULL,ended_at REAL,owner TEXT NOT NULL,process TEXT,result TEXT,
 reserved_gpu_hours REAL NOT NULL,measured_gpu_hours REAL,
 UNIQUE(task_id,number));
CREATE TABLE IF NOT EXISTS candidates(
 id TEXT PRIMARY KEY,parent_id TEXT REFERENCES candidates(id),scope TEXT NOT NULL,
 artifact TEXT NOT NULL,proposal TEXT NOT NULL,status TEXT NOT NULL,created_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS candidate_benchmarks(
 candidate_id TEXT NOT NULL REFERENCES candidates(id),scope TEXT NOT NULL,
 artifact_sha256 TEXT NOT NULL,conditions_json TEXT NOT NULL,
 PRIMARY KEY(candidate_id,scope));
CREATE TABLE IF NOT EXISTS evaluations(
 id INTEGER PRIMARY KEY,task_id TEXT NOT NULL,attempt_id TEXT NOT NULL,
 candidate_id TEXT NOT NULL,scope TEXT NOT NULL,model TEXT NOT NULL,split TEXT NOT NULL,
 episode_id TEXT NOT NULL,valid INTEGER NOT NULL,success INTEGER,metrics TEXT NOT NULL,
 failure TEXT,created_at REAL NOT NULL,
 UNIQUE(attempt_id,candidate_id,scope,model,split,episode_id));
CREATE TABLE IF NOT EXISTS usage(
 id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL,provider TEXT NOT NULL,model TEXT NOT NULL,
 input_tokens INTEGER,output_tokens INTEGER,cached_input_tokens INTEGER,cost_cny REAL);
CREATE TABLE IF NOT EXISTS usage_metadata(id TEXT PRIMARY KEY REFERENCES usage(id),body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events(
 id INTEGER PRIMARY KEY,at REAL NOT NULL,task_id TEXT,type TEXT NOT NULL,detail TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS tasks_ready ON tasks(state,available_at,priority);
"""


class Store:
    def __init__(self, root):
        self.root = Path(root).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.root / 'state.sqlite', timeout=10, isolation_level=None)
        self.db.row_factory = sqlite3.Row
        self.db.execute('PRAGMA journal_mode=WAL')
        self.db.execute('PRAGMA foreign_keys=ON')
        self.db.executescript(SCHEMA)

    def close(self):
        self.db.close()

    @contextmanager
    def transaction(self):
        self.db.execute('BEGIN IMMEDIATE')
        try:
            yield
            self.db.execute('COMMIT')
        except BaseException:
            self.db.execute('ROLLBACK')
            raise

    def event(self, event_type, task_id=None, **detail):
        self.db.execute('INSERT INTO events(at,task_id,type,detail) VALUES(?,?,?,?)',
                        (time.time(), task_id, event_type, dump(detail)))

    def meta(self, key, default=None):
        row = self.db.execute('SELECT value FROM meta WHERE key=?', (key,)).fetchone()
        return json.loads(row[0]) if row else default

    def set_meta(self, key, value):
        self.db.execute('INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', (key, dump(value)))

    def task(self, task_id):
        row = self.db.execute('SELECT * FROM tasks WHERE id=?', (task_id,)).fetchone()
        return self.decode_task(row) if row else None

    @staticmethod
    def decode_task(row):
        result = dict(row)
        for key in ['spec', 'dependencies', 'failure', 'result']:
            result[key] = json.loads(result[key]) if result[key] else None
        return result

    def tasks(self):
        return [self.decode_task(row) for row in self.db.execute('SELECT * FROM tasks ORDER BY created_at,id')]

    def enqueue(self, kind, spec, *, scope='', candidate_id=None, dependencies=(),
                dedupe_key=None, priority=0, max_attempts=2):
        if dedupe_key:
            old = self.db.execute('SELECT id FROM tasks WHERE dedupe_key=?', (dedupe_key,)).fetchone()
            if old:return old[0]  # A repeated event must not enqueue an orphan paid smoke.
        if kind not in KINDS:
            raise ValueError('Unknown task kind: ' + str(kind))
        if not isinstance(spec, dict) or not 1 <= max_attempts <= 20:
            raise ValueError('Task needs a spec and bounded max_attempts')
        spec = dict(spec)
        timeout = spec.setdefault('timeout_seconds', None if spec.get('kind') == 'codex' else 600)
        if timeout is not None or spec.get('kind') != 'codex':
            positive(timeout, 'timeout_seconds')
        if 'token_budget' in spec:
            positive(spec['token_budget'], 'token_budget', True)
        gpus = positive(spec.get('gpus', 0), 'gpus', True)
        if int(gpus) != gpus:
            raise ValueError('gpus must be an integer')
        if spec.get('kind') == 'mdak' and gpus != spec.get('job', {}).get('num_gpus', 1):
            raise ValueError('Task GPUs must match the md-ak allocation')
        if 'env' in spec:
            raise ValueError('Use env_from names; do not persist credentials')
        if kind == 'evaluate' and (not spec.get('units') or not spec.get('model') or spec.get('split', 'dev') not in {'dev', 'selection', 'holdout'}):
            raise ValueError('Evaluation requires units, exact model and a recognized split')
        # Explicit units are the scheduling input, never hidden evaluator answers.
        for unit in spec.get('units', []):
            if not isinstance(unit.get('episode_id'), str) or not unit['episode_id']:
                raise ValueError('Each unit requires episode_id')
        config=json.loads((self.root/'evolution.json').read_text()) if (self.root/'evolution.json').exists() else {}
        if config.get('pipeline',{}).get('enabled'):
            from .pipeline import require_dispatch_admission
            require_dispatch_admission(self,config,kind,candidate_id,scope,spec)
        from .candidate_scope import SHARED_SCOPE, is_shared, binding_for
        shared=is_shared(config)
        if shared and kind in {'evaluate','smoke'}:
            binding=binding_for(self,candidate_id,scope,config,spec)
            if 'algorithm_binding' in spec and spec['algorithm_binding']!=binding:
                raise ValueError('Task algorithm binding differs from the captured candidate')
            spec['algorithm_binding']=binding
        # Common enqueue boundary includes the manual CLI, so baseline tasks
        # cannot bypass the same native smoke + outer Codex check used by search.
        if kind == 'evaluate':
            config = json.loads((self.root / 'evolution.json').read_text())
            settings = config.get('search', {}).get('scopes', {}).get(scope)
            if config.get('search', {}).get('scopes') and settings is None:
                raise ValueError('Unknown benchmark scope; configure its small smoke task first')
            if settings is not None:
                if spec['model'] != settings['model']:
                    raise ValueError('Benchmark task model must match its configured scope')
                from .smoke import ensure_task, ensure_preflight
                smoke_id = ensure_task(self, scope, candidate_id, spec, settings)
                dependencies = list(dict.fromkeys([*dependencies, smoke_id]))
                # Resource evidence may change without changing the frozen
                # actor connection. Gate new evaluations on the current
                # preflight while retaining the original smoke, including fail.
                preflight_id = ensure_preflight(self, scope, settings)
                if preflight_id:dependencies = list(dict.fromkeys([*dependencies, preflight_id]))
        if kind == 'smoke':
            config = json.loads((self.root / 'evolution.json').read_text())
            settings = config.get('search', {}).get('scopes', {}).get(scope, {})
            from .smoke import ensure_preflight
            preflight_id = ensure_preflight(self, scope, settings)
            if preflight_id:
                dependencies = list(dict.fromkeys([*dependencies, preflight_id]))
            if spec.get('integration_smoke'):
                from .smoke import runtime_identity
                spec['smoke_runtime_signature'] = runtime_identity(scope, spec)
        identifier = 't-' + uuid.uuid4().hex[:16]
        key = dedupe_key or identifier
        with self.transaction():
            if kind == 'integrity' and spec.get('resource_key') == 'integrity-check':
                for row in self.db.execute("SELECT * FROM tasks WHERE kind='integrity' AND state IN ('ready','running','waiting_external') ORDER BY created_at,id"):
                    pending = self.decode_task(row)
                    if pending['spec'].get('resource_key') == 'integrity-check':
                        return pending['id']  # Manual requests and the monitor share one active check.
            if kind == 'smoke' and candidate_id is not None and spec.get('integration_smoke'):
                # Explicit smoke requests and evaluate's automatic dependency
                # share a check even when their caller-chosen keys differ.
                # The transaction also prevents concurrent enqueue races.
                for row in self.db.execute("SELECT * FROM tasks WHERE kind='smoke' AND scope=? AND candidate_id IS ? ORDER BY created_at,id",
                                           (scope, candidate_id)):
                    old_task = self.decode_task(row)
                    if (old_task['spec'].get('integration_smoke') and
                            runtime_identity(scope, old_task['spec']) == spec['smoke_runtime_signature']):
                        return old_task['id']
            old = self.db.execute('SELECT id FROM tasks WHERE dedupe_key=?', (key,)).fetchone()
            if old:
                return old[0]
            for dep in dependencies:
                if not self.task(dep):
                    raise ValueError('Missing dependency: ' + dep)
            if candidate_id:
                c = self.db.execute('SELECT scope FROM candidates WHERE id=?', (candidate_id,)).fetchone()
                if shared and c and c[0]==SHARED_SCOPE:
                    if kind not in {'evaluate','smoke'} and scope not in {'',SHARED_SCOPE}:
                        raise ValueError('Shared algorithm development cannot belong to one benchmark')
                elif not c or c[0] != scope:
                    raise ValueError('Candidate and task scope disagree')
            return self._enqueue_record(kind, spec, scope=scope, candidate_id=candidate_id,
                                        dependencies=dependencies, dedupe_key=key,
                                        priority=priority, max_attempts=max_attempts, identifier=identifier)

    def _enqueue_record(self, kind, spec, *, scope='', candidate_id=None, dependencies=(),
                        dedupe_key, priority=0, max_attempts=1, identifier=None):
        """Insert a prepared task inside a caller-owned atomic state transition.

        Ordinary callers use enqueue for preparation/validation. Recovery uses
        this for its fixed CPU diagnostic and native-message specs so the incident
        reservation and task become durable together, without nested transactions.
        """
        if not self.db.in_transaction:
            raise ValueError('Task insertion requires an active transaction')
        if kind not in KINDS or not isinstance(spec, dict) or not 1 <= max_attempts <= 20:
            raise ValueError('Invalid prepared task')
        old = self.db.execute('SELECT id FROM tasks WHERE dedupe_key=?', (dedupe_key,)).fetchone()
        if old:return old[0]
        config=json.loads((self.root/'evolution.json').read_text()) if (self.root/'evolution.json').exists() else {}
        if config.get('pipeline',{}).get('enabled'):
            from .pipeline import require_dispatch_admission
            require_dispatch_admission(self,config,kind,candidate_id,scope,spec)
        identifier = identifier or 't-' + uuid.uuid4().hex[:16]
        now = time.time()
        self.db.execute('INSERT INTO tasks(id,dedupe_key,kind,scope,candidate_id,spec,dependencies,state,priority,max_attempts,available_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
                        (identifier, dedupe_key, kind, scope, candidate_id, dump(spec), dump(list(dependencies)), 'ready', priority, max_attempts, now, now, now))
        self.event('task_created', identifier, kind=kind, scope=scope)
        return identifier

    def add_candidate(self, identifier, artifact, *, scope=None, parent_id=None, proposal='Seed'):
        from .candidate_scope import SHARED_SCOPE, is_shared, required_scopes, conditions_snapshot
        config=json.loads((self.root/'evolution.json').read_text()) if (self.root/'evolution.json').exists() else {}
        shared=is_shared(config)
        if shared:
            if scope not in {None,'',SHARED_SCOPE}:raise ValueError('Shared candidates cannot belong to one benchmark')
            scope=SHARED_SCOPE
            scopes=required_scopes(config)
            if self.db.execute('SELECT 1 FROM candidates WHERE scope<>? LIMIT 1',(SHARED_SCOPE,)).fetchone():
                raise ValueError('Existing benchmark-specific history cannot be relabeled as a shared run')
            if parent_id:
                parent=self.db.execute('SELECT scope FROM candidates WHERE id=?',(parent_id,)).fetchone()
                if not parent or parent['scope']!=SHARED_SCOPE:raise ValueError('Shared candidate parent must belong to the common lineage')
            for s in scopes:conditions_snapshot(config,s)
        elif scope is None:
            raise ValueError('Legacy candidates require an explicit benchmark scope')
        path = Path(artifact).resolve()
        if not path.is_dir():
            raise ValueError('Candidate artifact must be a source directory')
        if not re.fullmatch(r'[A-Za-z0-9_.-]{1,100}', identifier) or identifier in {'.', '..'}:
            raise ValueError('Candidate ID must be a plain name')
        if self.db.execute('SELECT 1 FROM candidates WHERE id=?', (identifier,)).fetchone():
            raise ValueError('Candidate ID already exists; preserve its source version')
        captured = self.root / 'candidates' / identifier
        captured.parent.mkdir(exist_ok=True)
        shutil.copytree(path, captured, ignore=shutil.ignore_patterns('.git', 'node_modules', '__pycache__', '.pytest_cache', 'logs', 'private', 'dist'))
        try:
            with self.transaction():
                self._candidate(identifier, str(captured), scope, parent_id, proposal)
        except BaseException:
            # This invocation created the directory; rejected shared registration
            # must not leave a second unregistered capture of an existing version.
            if shared and not self.db.execute('SELECT 1 FROM candidates WHERE id=?',(identifier,)).fetchone():
                shutil.rmtree(captured)
            raise

    def _candidate(self, identifier, artifact, scope, parent_id, proposal):
        from .candidate_scope import SHARED_SCOPE, is_shared, required_scopes, conditions_snapshot
        config=json.loads((self.root/'evolution.json').read_text()) if (self.root/'evolution.json').exists() else {}
        shared=is_shared(config)
        if shared:
            if scope not in {None,'',SHARED_SCOPE}:raise ValueError('Shared candidates cannot belong to one benchmark')
            scope=SHARED_SCOPE
            if self.db.execute('SELECT 1 FROM candidates WHERE scope<>? LIMIT 1',(SHARED_SCOPE,)).fetchone():
                raise ValueError('Existing benchmark-specific history cannot be relabeled as a shared run')
        existing = self.db.execute('SELECT * FROM candidates WHERE id=?', (identifier,)).fetchone()
        if existing:
            if (existing['artifact'], existing['scope'], existing['parent_id']) != (artifact, scope, parent_id):
                raise ValueError('Candidate identity already exists with different source')
            return
        if parent_id:
            parent = self.db.execute('SELECT scope FROM candidates WHERE id=?', (parent_id,)).fetchone()
            if not parent:
                raise ValueError('Parent candidate does not exist')
            if shared and parent['scope']!=SHARED_SCOPE:raise ValueError('Shared candidate parent must belong to the common lineage')
        if shared:
            from .candidate import manifest
            artifact_sha=manifest(artifact)['sha256']
            if self.db.execute('SELECT 1 FROM candidate_benchmarks WHERE artifact_sha256=? LIMIT 1',(artifact_sha,)).fetchone():
                raise ValueError('Shared artifact is already registered; reuse its algorithm candidate')
            conditions={s:conditions_snapshot(config,s) for s in required_scopes(config)}
        self.db.execute('INSERT INTO candidates VALUES(?,?,?,?,?,?,?)', (identifier, parent_id, scope, artifact, proposal, 'active', time.time()))
        if shared:
            for benchmark,condition in conditions.items():
                self.db.execute('INSERT INTO candidate_benchmarks VALUES(?,?,?,?)',
                                (identifier,benchmark,artifact_sha,dump(condition)))
            self.event('candidate_benchmarks_registered',candidate_id=identifier,scopes=list(conditions),artifact_sha256=artifact_sha)
        self.event('candidate_created', candidate_id=identifier, parent_id=parent_id, scope=scope)

    def candidates(self):
        from .candidate_scope import SHARED_SCOPE, candidate_scopes
        rows=[dict(row) for row in self.db.execute('SELECT * FROM candidates ORDER BY created_at,id')]
        for candidate in rows:
            if candidate['scope']==SHARED_SCOPE:
                candidate['scopes']=candidate_scopes(self,candidate)
                hashes={row['artifact_sha256'] for row in self.db.execute('SELECT artifact_sha256 FROM candidate_benchmarks WHERE candidate_id=?',(candidate['id'],))}
                candidate['artifact_sha256']=next(iter(hashes)) if len(hashes)==1 else None
        return rows

    def evaluations(self):
        rows = []
        for raw in self.db.execute('SELECT * FROM evaluations ORDER BY id'):
            row = dict(raw)
            row['valid'] = bool(row['valid'])
            row['success'] = bool(row['success']) if row['success'] is not None else None
            row['metrics'] = json.loads(row['metrics'])
            row['failure'] = json.loads(row['failure']) if row['failure'] else None
            rows.append(row)
        return rows

    def deployment_drain(self, limits, deadline=None, *, now=None):
        """Only a runnable or executing publication asks other work to drain.

        Dependencies and retry delays must remain runnable on the old revision.
        This is shared with the native owner so an automatic continuation cannot
        repeatedly take the idle slot needed to publish its own repair.
        """
        from .scheduling import expected_seconds
        now = time.time() if now is None else now
        for task in self.tasks():
            if not task['spec'].get('native_deployment'):continue
            if task['state'] == 'running':return True
            if (task['state'] != 'ready' or task['available_at'] > now or
                    task['attempts'] >= task['max_attempts']):continue
            if any((self.task(key) or {}).get('state') != 'done' for key in task['dependencies']):continue
            spec = task['spec']
            if (spec.get('gpus', 0) > limits.get('max_gpus', 0) or
                    (deadline is not None and now + expected_seconds(spec) > deadline)):continue
            return True
        return False

    def claim(self, owner, limits, deadline=None, lease_seconds=60, *, conversation_only=False):
        from .scheduling import resource_class, expected_seconds
        now = time.time()
        with self.transaction():
            if not conversation_only and (self.meta('status', 'ready') in {'paused', 'stopped', 'finished'} or (deadline is not None and now >= deadline)):
                return None
            active = [row for row in self.db.execute("SELECT t.spec,a.process,a.id AS attempt_id FROM tasks t LEFT JOIN attempts a ON a.task_id=t.id AND a.number=t.attempts WHERE t.state='running'")
                      if not json.loads(row['spec']).get('native_message')]
            pools = limits.get('resource_classes')
            deployment_pending = not conversation_only and self.deployment_drain(limits, deadline, now=now)
            if not pools and len(active) >= limits.get('max_workers', 2) and not deployment_pending:
                return None
            active_specs = [json.loads(x[0]) for x in active]
            if any(spec.get('native_deployment') for spec in active_specs):
                return None  # Publication owns the config until completion; messages remain queued.
            for old in self.db.execute("SELECT t.spec,a.id,a.result FROM attempts a JOIN tasks t ON a.task_id=t.id WHERE a.ended_at IS NOT NULL"):
                spec = json.loads(old['spec']); result = json.loads(old['result']) if old['result'] else {}
                release = result.get('release') or {}
                if self.meta('remote_reconciliation:' + old['id'], {}).get('terminal'):continue
                if (spec.get('remote') or spec.get('kind') == 'mdak') and not (release.get('scheduler_released') or release.get('remote_release_confirmed') or release.get('execution_not_started')):
                    active_specs.append(spec)
            active_gpus = sum(s.get('gpus', 0) for s in active_specs)
            gpu_charged = self.db.execute('SELECT COALESCE(SUM(COALESCE(measured_gpu_hours,reserved_gpu_hours)),0) FROM attempts').fetchone()[0]
            known_tokens = self.db.execute('SELECT COALESCE(SUM(COALESCE(input_tokens,0)+COALESCE(output_tokens,0)),0) FROM usage').fetchone()[0]
            token_charged = known_tokens
            for a in self.db.execute('SELECT a.id,a.task_id,a.ended_at FROM attempts a'):
                u = self.db.execute('SELECT COUNT(*),SUM(input_tokens IS NULL OR output_tokens IS NULL) FROM usage WHERE attempt_id=?', (a['id'],)).fetchone()
                if a['ended_at'] is None or not u[0] or u[1]:
                    token_charged += self.task(a['task_id'])['spec'].get('token_budget', 0)
            candidates = self.db.execute("SELECT * FROM tasks WHERE state='ready' AND available_at<=? ORDER BY priority DESC,created_at,id", (now,)).fetchall()
            for row in candidates:
                task = self.decode_task(row)
                if task['spec'].get('native_message'):
                    continue  # Delivered by the same native owner, never a separate chat agent.
                if conversation_only and task['kind'] not in {'conversation', 'integrity', 'controller'}:
                    continue
                deps = [self.task(key) for key in task['dependencies']]
                if any(d['state'] in {'failed', 'unavailable', 'cancelled'} for d in deps):
                    failure = {'code': 'DEPENDENCY_UNAVAILABLE', 'message': 'A required task ended without its artifact', 'dependencies': task['dependencies']}
                    self.db.execute("UPDATE tasks SET state='unavailable',failure=?,updated_at=? WHERE id=?", (dump(failure), now, task['id']))
                    self.event('task_unavailable', task['id'], **failure)
                    continue
                if any(d['state'] != 'done' for d in deps):
                    continue  # Never let a blocked task hide a ready independent task.
                spec = task['spec']; seconds = spec.get('timeout_seconds', None if spec.get('kind') == 'codex' else 600) or 0
                estimate = expected_seconds(spec)
                if spec.get('gpus', 0) > limits.get('max_gpus', 0):
                    continue  # A user capacity reduction keeps accepted work queued.
                if deadline is not None and now + estimate > deadline:
                    failure = {'code': 'RUN_LIMIT', 'message': 'Task cannot fit the remaining time or configured GPU capacity', 'retryable': False}
                    self.db.execute("UPDATE tasks SET state='unavailable',failure=?,updated_at=? WHERE id=?", (dump(failure), now, task['id']))
                    self.event('task_unavailable', task['id'], **failure)
                    continue
                deployment_pending = not conversation_only and self.deployment_drain(limits, deadline, now=now)
                manual_owner = task['kind'] == 'controller' and bool(task['spec'].get('message_ids'))
                if deployment_pending and not (task['spec'].get('native_deployment') or manual_owner):
                    continue  # Finish existing work; explicit operator messages remain reachable.
                if task['spec'].get('native_deployment'):
                    from .attempt_service import handoff_ready
                    # Local work and legacy in-process executors still drain.
                    # Independent cloud executors retain ownership during reload.
                    if any(json.loads(row['spec']).get('kind')!='mdak' or not row['attempt_id'] or
                           not handoff_ready(json.loads(row['process'] or '{}'),self.root/'attempts'/row['attempt_id']) for row in active):continue
                elif not pools and len(active)>=limits.get('max_workers',2):continue
                if pools and sum(resource_class(s) == resource_class(spec) for s in active_specs) >= pools.get(resource_class(spec), limits.get('max_workers', 2)):
                    continue
                reserve = spec.get('gpus', 0) * seconds / 3600
                token_blocked = task['kind'] not in {'conversation', 'integrity'} and 'max_tokens' in limits and (spec.get('token_budget') is None or token_charged + spec['token_budget'] > limits['max_tokens'])
                gpu_blocked = task['kind'] not in {'conversation', 'integrity'} and gpu_charged + reserve > limits.get('max_gpu_hours', float('inf'))
                if (token_blocked or gpu_blocked) and not active:
                    failure = {'code': 'RUN_LIMIT', 'message': 'Insufficient GPU/token reservation budget; usage with missing metering remains reserved', 'retryable': False}
                    self.db.execute("UPDATE tasks SET state='unavailable',failure=?,updated_at=? WHERE id=?", (dump(failure), now, task['id']))
                    self.event('task_unavailable', task['id'], **failure)
                    continue
                if token_blocked:continue
                if spec.get('gpus',0)>0 and active_gpus + spec.get('gpus', 0) > limits.get('max_gpus', 0):
                    continue
                if gpu_blocked:
                    continue
                if spec.get('resource_key') and any(s.get('resource_key') == spec['resource_key'] for s in active_specs):
                    continue
                if task['attempts'] >= task['max_attempts']:
                    continue
                number = task['attempts'] + 1
                attempt = task['id'] + '-' + str(number)
                self.db.execute("UPDATE tasks SET state='running',attempts=?,lease_owner=?,lease_until=?,updated_at=? WHERE id=?", (number, owner, now + lease_seconds, now, task['id']))
                self.db.execute('INSERT INTO attempts(id,task_id,number,started_at,owner,reserved_gpu_hours) VALUES(?,?,?,?,?,?)', (attempt, task['id'], number, now, owner, reserve))
                self.event('task_started', task['id'], attempt_id=attempt)
                result = self.task(task['id']);result['attempt_id'] = attempt
                return result
        return None

    def heartbeat(self, task_id, owner, identity=None, seconds=60):
        with self.transaction():
            task = self.task(task_id)
            if not task or task['state'] != 'running' or task['lease_owner'] != owner:
                return False
            self.db.execute('UPDATE tasks SET lease_until=? WHERE id=?', (time.time() + seconds, task_id))
            if identity:
                self.db.execute('UPDATE attempts SET process=? WHERE task_id=? AND number=?', (dump(identity), task_id, task['attempts']))
            return True

    def finish(self, task_id, attempt_id, result, *, owner=None):
        with self.transaction():
            attempt = self.db.execute('SELECT * FROM attempts WHERE id=?', (attempt_id,)).fetchone()
            if not attempt or attempt['task_id'] != task_id:
                raise ValueError('Unknown task attempt')
            if attempt['ended_at'] is not None:
                return self.task(task_id)  # Idempotent collection, no double usage.
            task = self.task(task_id)
            if task['state'] != 'running' or task['attempts'] != attempt['number'] or (owner and task['lease_owner'] != owner):
                raise ValueError('Stale completion cannot overwrite current task')
            result = dict(result)
            if task['kind'] == 'smoke' and task['spec'].get('integration_smoke'):
                result['evaluations'] = []
            if task['kind'] == 'preflight':
                result['evaluations'] = []
                if result.get('outcome') == 'completed':
                    from .smoke import preflight_receipt
                    try:
                        result['resource_preflight'] = preflight_receipt(result, require_pass=False)
                        preflight_receipt(result)
                    except (OSError, ValueError, TypeError, AttributeError) as error:
                        result.update(outcome='infra_error', failure={'code': 'INVALID_PREFLIGHT_RECEIPT',
                            'message': str(error), 'retryable': False})
                else:
                    from .smoke import preflight_receipt
                    try:result['resource_preflight'] = preflight_receipt(result, require_pass=False)
                    except (OSError, ValueError, TypeError, AttributeError):pass
                    if result.get('outcome') == 'task_failure':result['outcome'] = 'infra_error'
            self._validate_result(task, result)
            if task['kind'] == 'smoke' and task['spec'].get('integration_smoke'):
                from .smoke import passed
                result['evaluations'] = []  # Smoke is never a bandit observation or benchmark score.
                expected=task['spec'].get('smoke_review_contract')
                runtime=expected=='runtime-runnability-v1'
                matches=not runtime or (result.get('smoke_review') or {}).get('contract')==expected
                if (not matches or not passed(result)) and result['outcome'] not in {'infra_error', 'external_blocked', 'cancelled'}:
                    result.update(outcome='infra_error', failure={
                        'code':'SMOKE_ADMISSION_REQUIRED' if runtime else 'SMOKE_CODEX_REQUIRED',
                        'message':'Matching native runnability evidence is required' if runtime else 'Outer Codex has not confirmed this smoke test',
                        'retryable':False})
            if task['kind'] == 'evaluate' and result['outcome'] in {'completed', 'task_failure'} and any(not e['valid'] for e in result.get('evaluations', [])):
                result.update(outcome='infra_error', failure=result.get('failure') or {'code': 'INVALID_EPISODE', 'message': 'Worker completed but one or more observations were invalid', 'retryable': True})
            outcome = result['outcome']; failure = result.get('failure')
            if outcome == 'completed' and task['kind'] in {'proposal', 'repair'} and task['candidate_id']:
                candidate = result.get('candidate')
                expected_source = self.root / 'attempts' / attempt_id / 'source'
                if (not isinstance(candidate, dict) or not candidate.get('artifact') or
                        not Path(candidate['artifact']).is_absolute() or not Path(candidate['artifact']).is_dir() or
                        Path(candidate['artifact']).resolve() != expected_source.resolve()):
                    result.update(outcome='infra_error', failure={'code': 'MISSING_CANDIDATE_ARTIFACT', 'message': 'Candidate must reference this attempt/source directory', 'retryable': False})
                    outcome, failure = result['outcome'], result['failure']
                else:
                    child_id = 'c-' + task_id.removeprefix('t-')
                    if (expected_source / 'candidate.json').exists():
                        from .candidate import manifest
                        try:result['candidate_manifest'] = manifest(expected_source)
                        except (ValueError, OSError) as error:
                            result.update(outcome='infra_error',failure={'code':'INVALID_CANDIDATE_MANIFEST','message':str(error)[:1000],'retryable':False})
                            outcome,failure=result['outcome'],result['failure']
                    if outcome != 'completed':pass
                    elif task['spec'].get('artifact_target') == 'runtime':
                        result['runtime_artifact'] = str(Path(candidate['artifact']).resolve())
                        self.event('runtime_repair_ready', task_id, artifact=result['runtime_artifact'], effect='new deployment only; existing trials unchanged')
                    else:
                        reused = None
                        if task['spec'].get('tree_proposal_id') and result.get('candidate_manifest',{}).get('sha256'):
                            reused=self.db.execute('SELECT candidate_id FROM candidate_benchmarks WHERE artifact_sha256=? LIMIT 1',
                                (result['candidate_manifest']['sha256'],)).fetchone()
                        if reused:
                            child_id=reused[0];result['candidate_reused']=True
                            self.event('tree_candidate_reused',task_id,candidate_id=child_id)
                        else:
                            self._candidate(child_id, str(Path(candidate['artifact']).resolve()), task['scope'], task['candidate_id'], candidate.get('proposal', task['spec'].get('prompt', '')[:2000]))
                        result['candidate_id'] = child_id
            state = {'completed': 'done', 'task_failure': 'done', 'external_blocked': 'waiting_external', 'cancelled': 'cancelled', 'infra_error': 'unavailable'}[outcome]
            if outcome == 'infra_error' and (failure or {}).get('retryable') and task['attempts'] < task['max_attempts']:
                state = 'ready'
            delay = min(60, 2 ** task['attempts']) if state == 'ready' else 0
            now = time.time()
            measured = result.get('gpu_hours')
            if measured is not None:
                positive(measured, 'gpu_hours', True)
            if (measured is None and task['spec'].get('kind') == 'mdak'
                    and result.get('release', {}).get('scheduler_released') is True):
                # Submission through observed release bounds allocation time.
                # This settles only the conservative budget, never measured cost.
                upper = task['spec'].get('gpus', 0) * max(0, now - attempt['started_at']) / 3600
                result['gpu_hours_lifecycle_upper'] = upper
                self.db.execute('UPDATE attempts SET reserved_gpu_hours=? WHERE id=?', (upper, attempt_id))
                self.event('resource_upper_bound', task_id, attempt_id=attempt_id,
                           original_reservation=attempt['reserved_gpu_hours'], lifecycle_upper=upper,
                           measured_gpu_hours=None)
            self.db.execute('UPDATE attempts SET ended_at=?,result=?,measured_gpu_hours=? WHERE id=?', (now, dump(result), measured, attempt_id))
            self.db.execute('UPDATE tasks SET state=?,available_at=?,lease_owner=NULL,lease_until=NULL,updated_at=?,failure=?,result=? WHERE id=?', (state, now + delay, now, dump(failure) if failure else None, dump(result), task_id))
            for item in result.get('evaluations', []):
                existing = self.db.execute('SELECT valid,success,metrics,failure FROM evaluations WHERE attempt_id=? AND candidate_id=? AND scope=? AND model=? AND split=? AND episode_id=?',
                    (attempt_id,task['candidate_id'],task['scope'],item['model'],item['split'],item['episode_id'])).fetchone()
                recorded = (int(item['valid']),int(item['success']) if item.get('success') is not None else None,dump(item.get('metrics',{})),dump(item.get('failure')) if item.get('failure') else None)
                if existing and tuple(existing) != recorded:
                    raise ValueError('Final result conflicts with an already recorded incremental measurement')
                self.db.execute('INSERT OR IGNORE INTO evaluations(task_id,attempt_id,candidate_id,scope,model,split,episode_id,valid,success,metrics,failure,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
                    (task_id, attempt_id, task['candidate_id'], task['scope'], item['model'], item['split'], item['episode_id'], int(item['valid']), int(item['success']) if item.get('success') is not None else None, dump(item.get('metrics', {})), dump(item.get('failure')) if item.get('failure') else None, now))
            for i, item in enumerate(result.get('usage', [])):
                self.db.execute('INSERT OR IGNORE INTO usage VALUES(?,?,?,?,?,?,?,?)', (attempt_id + ':' + str(item.get('id', i)), attempt_id, item.get('provider', 'unknown'), item.get('model', 'unknown'), item.get('input_tokens'), item.get('output_tokens'), item.get('cached_input_tokens'), item.get('cost_cny')))
                metadata = {key:item[key] for key in ['request_id','started_at','ended_at','session_id','purpose','http_status','cancellation_reason','usage_known','source','credential_key_id'] if key in item}
                if metadata:self.db.execute('INSERT OR IGNORE INTO usage_metadata VALUES(?,?)', (attempt_id + ':' + str(item.get('id', i)),dump(metadata)))
            self.event('task_finished', task_id, attempt_id=attempt_id, state=state, outcome=outcome, failure=failure)
            return self.task(task_id)

    def reconcile_remote(self, task_id, attempt_id, receipt):
        """Append release facts without overwriting the completed attempt or first error."""
        from .scheduler import TERMINAL
        with self.transaction():
            task = self.task(task_id)
            if not task or task['state'] != 'waiting_external' or attempt_id != task_id + '-' + str(task['attempts']):
                return False
            prior = self.meta('remote_reconciliation:' + attempt_id, {})
            if prior.get('terminal'):return False
            record = {**receipt, 'attempt_id': attempt_id, 'terminal': receipt.get('state') in TERMINAL}
            self.set_meta('remote_reconciliation:' + attempt_id, record)
            self.event('remote_reconciliation', task_id, **record)
            if record['terminal']:
                state = 'cancelled' if self.meta('status') in {'stopped', 'finished'} else 'unavailable'
                self.db.execute('UPDATE tasks SET state=?,updated_at=? WHERE id=?', (state, time.time(), task_id))
            return True

    def _validate_result(self, task, result):
        if result.get('outcome') not in {'completed', 'task_failure', 'infra_error', 'external_blocked', 'cancelled'}:
            raise ValueError('Unknown execution outcome')
        if result.get('failure') is not None and not isinstance(result['failure'], dict):
            raise ValueError('failure must be an object or null')
        if not isinstance(result.get('evaluations', []), list) or not isinstance(result.get('usage', []), list):
            raise ValueError('evaluations and usage must be lists')
        expected = {unit['episode_id'] for unit in task['spec'].get('units', [])}
        seen = set()
        for item in result.get('evaluations', []):
            if not isinstance(item, dict):raise ValueError('evaluation entries must be objects')
            if not task['candidate_id'] or item.get('episode_id') not in expected or item['episode_id'] in seen:
                raise ValueError('Evaluation is duplicate or outside dispatched units')
            seen.add(item['episode_id'])
            if item.get('model') != task['spec'].get('model') or item.get('split') != task['spec'].get('split', 'dev'):
                raise ValueError('Evaluation model/split differs from dispatched task')
            if type(item.get('valid')) is not bool or (item['valid'] and type(item.get('success')) is not bool):
                raise ValueError('Valid evaluation requires a measured binary success')
            if not item['valid'] and item.get('success') is not None:
                raise ValueError('Invalid observation cannot supply a success or failure score')
        if task['kind'] == 'evaluate' and result['outcome'] in {'completed', 'task_failure'} and seen != expected:
            raise ValueError('Missing evaluation rows: an exited process is not a completed evaluation')
        for u in result.get('usage', []):
            if not isinstance(u, dict):raise ValueError('usage entries must be objects')
            for key in ['input_tokens', 'output_tokens', 'cached_input_tokens']:
                if u.get(key) is not None and (type(u[key]) is not int or u[key] < 0):
                    raise ValueError('Token counts must be nonnegative integer or null')
            if u.get('cached_input_tokens') is not None and u.get('input_tokens') is not None and u['cached_input_tokens'] > u['input_tokens']:
                raise ValueError('Cached tokens are an input subset')
            if u.get('cost_cny') is not None:
                positive(u['cost_cny'], 'cost_cny', True)

    def resume(self, task_id, *, implementation_route=None, reason=None):
        with self.transaction():
            task = self.task(task_id)
            if implementation_route is not None:
                if (not task or task['kind'] != 'proposal' or task['spec'].get('kind') != 'codex'
                        or not task['spec'].get('tree_proposal_id') or task['state'] != 'cancelled'
                        or (task.get('failure') or {}).get('code') != 'PROCESS_CANCELLED'
                        or (task.get('result') or {}).get('release', {}).get('process_group_released') is not True):
                    raise ValueError('Route continuation needs a cancelled, released local tree implementation')
                from .ai_routes import ROUTE_FIELDS
                if (not reason or set(implementation_route) != set(ROUTE_FIELDS)
                        or any(not isinstance(v,str) or not v.strip() for v in implementation_route.values())):
                    raise ValueError('Route continuation needs a complete outer route and reason')
                old_route = {k:task['spec'].get(k) for k in ROUTE_FIELDS}
                if old_route == implementation_route:raise ValueError('The implementation route has not changed')
                spec = {**task['spec'], **implementation_route}
                self.db.execute('UPDATE tasks SET spec=? WHERE id=?',(dump(spec),task_id))
                self.event('tree_implementation_route_continuation',task_id,previous_route=old_route,
                    route=implementation_route,source_attempts=task['attempts'],reason=reason)
            elif not task or task['state'] not in {'waiting_external', 'unavailable'}:
                raise ValueError('Task is not waiting for recovery')
            if task['attempts'] and task['spec'].get('kind') == 'mdak' and (task['result'] or {}).get('release', {}).get('scheduler_released') is not True:
                raise ValueError('Reconcile the existing scheduler job before a new attempt')
            config_path=self.root/'evolution.json'
            config=json.loads(config_path.read_text()) if config_path.is_file() else {}
            from .tree_search import enabled as tree_enabled
            if task['kind'] == 'evaluate' and tree_enabled(config):
                units = {unit['episode_id'] for unit in task['spec'].get('units', [])}
                recorded = self.db.execute('SELECT episode_id FROM evaluations WHERE candidate_id=? AND scope=? AND model=? AND split=? AND valid=1',
                    (task['candidate_id'], task['scope'], task['spec'].get('model'), task['spec'].get('split','dev')))
                if any(row['episode_id'] in units for row in recorded):
                    raise ValueError('Evaluation already has valid episode results; use native-tools tree-retry-missing --task '+task_id+' --reason ... instead of rerunning the complete batch')
            # A human dependency-restored command resumes this task, not the whole run.
            self.db.execute("UPDATE tasks SET state='ready',max_attempts=MAX(max_attempts,attempts+1),available_at=?,updated_at=? WHERE id=?", (time.time(), time.time(), task_id))
            if task['spec'].get('tree_proposal_id'):
                from .tree_search import mark_implementation_resumed
                mark_implementation_resumed(self,task_id)
            self.event('dependency_restored', task_id)

    def reconcile(self, task_id, result):
        task = self.task(task_id)
        if not task or task['state'] not in {'waiting_external', 'cancelled'} or task['spec'].get('kind') != 'mdak':
            raise ValueError('Only an uncertain remote attempt needs reconciliation')
        attempt_id = task_id + '-' + str(task['attempts'])
        directory = self.root / 'attempts' / attempt_id
        if task['spec'].get('integration_smoke'):directory = directory / 'body'
        journal = json.loads((directory / 'scheduler.json').read_text())
        scheduler = result.get('scheduler', {})
        from .scheduler import submission_capacity_rejection
        rejection = submission_capacity_rejection(journal.get('last_cli', {}).get('submit', {}))
        rejected = (not journal.get('job_id') and rejection is not None
            and scheduler.get('job_id') is None and scheduler.get('state') == 'NOT_SUBMITTED'
            and scheduler.get('run_id') == journal.get('run_id') and bool(journal.get('run_id'))
            and result.get('outcome') == 'infra_error' and result.get('failure') == rejection
            and not result.get('evaluations') and not result.get('usage'))
        terminal = (journal.get('job_id') and scheduler.get('job_id') == journal['job_id']
                    and scheduler.get('state') in {'SUCCEEDED', 'FAILED', 'STOPPED', 'CANCELLED'})
        if not (terminal or rejected) or result.get('release', {}).get('scheduler_released') is not True:
            raise ValueError('Reconciliation requires the same job ID and an observed terminal release')
        self._validate_result(task, result)
        with self.transaction():
            self.event('remote_reconciled', task_id, attempt_id=attempt_id, previous_result=task['result'], scheduler=scheduler)
            self.db.execute("UPDATE tasks SET state='running' WHERE id=?", (task_id,))
            self.db.execute('UPDATE attempts SET ended_at=NULL WHERE id=?', (attempt_id,))
        return self.finish(task_id, attempt_id, result)

    def stop(self, reason='operator', final='stopped'):
        with self.transaction():
            # A stopped benchmark may still host an explicitly enabled detection
            # service. Repeated operator stop must reach that service as well.
            self.set_meta('integrity_monitor_stop_at', time.time())
            cancelled = self.meta('task_cancel_requests', {})
            for row in self.db.execute("SELECT id FROM tasks WHERE kind='integrity' AND state='running'"):
                cancelled[row['id']] = reason
            if cancelled:self.set_meta('task_cancel_requests', cancelled)
            if self.meta('status') in {'stopped', 'finished'}:
                self.db.execute("UPDATE tasks SET state='cancelled',updated_at=? WHERE kind='integrity' AND state IN ('ready','waiting_external')", (time.time(),))
                return False
            self.set_meta('status', final)
            now = time.time()
            self.db.execute("UPDATE tasks SET state='cancelled',updated_at=? WHERE state IN ('ready','waiting_external') AND kind!='conversation'", (now,))
            self.event('run_stopped', reason=reason)
            return True
