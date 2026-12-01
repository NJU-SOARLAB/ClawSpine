"""Materialize a clean campaign from an explicit template, never a live database."""
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import tomllib
import uuid

from .system import read_json, save, validate
from .worker import _atomic_json


def assert_quiescent(config):
    """No takeover of an active owner or a remote job with uncertain release."""
    root = Path(config['active']['run_root'])
    with sqlite3.connect((root / 'state.sqlite').as_uri() + '?mode=ro', uri=True) as db:
        def meta(key):
            row = db.execute('SELECT value FROM meta WHERE key=?', (key,)).fetchone()
            return json.loads(row[0]) if row else None
        if meta('status') not in {'stopped', 'finished'}:
            raise ValueError('Current run is still active; stop it and confirm job release before --fresh')
        if db.execute("SELECT 1 FROM tasks WHERE state='running' LIMIT 1").fetchone():
            raise ValueError('Current run still has running work')
        for attempt, spec, result in db.execute('SELECT a.id,t.spec,a.result FROM attempts a JOIN tasks t ON t.id=a.task_id'):
            spec, result = json.loads(spec), json.loads(result or '{}')
            if spec.get('kind') != 'mdak' and not spec.get('remote'):continue
            release = result.get('release', {})
            reconciliation = meta('remote_reconciliation:' + attempt) or {}
            if not (release.get('scheduler_released') or release.get('remote_release_confirmed')
                    or release.get('execution_not_started') or reconciliation.get('terminal')):
                raise ValueError('Remote release remains unconfirmed: ' + attempt)
    service = root / 'controller-service.json'
    if service.exists():
        value = read_json(service)
        stat = Path('/proc/' + str(value.get('pid')) + '/stat')
        if value.get('active') and stat.exists():
            fields = stat.read_text().rsplit(')', 1)[1].split()
            if fields[0] != 'Z' and int(fields[19]) == value.get('start_ticks'):
                raise ValueError('Old controller has not exited yet')
    memory_path = read_json(root / 'evolution.json').get('memory', {}).get('config_file')
    if memory_path:
        state = Path(read_json(memory_path)['state_dir'])
        for file in (state / 'operations').glob('*.json'):
            if read_json(file).get('status') in {'pending', 'queued', 'running', 'processing'}:
                raise ValueError('Shared memory operation still pending; finish it before changing usage ownership')


def render(value, bindings):
    if isinstance(value, dict):return {k: render(v, bindings) for k, v in value.items()}
    if isinstance(value, list):return [render(v, bindings) for v in value]
    if isinstance(value, str):
        for key, replacement in bindings.items():value = value.replace('@' + key + '@', str(replacement))
        if re.search(r'@[A-Z_]+@', value):raise ValueError('Unknown fresh-template variable')
    return value


def prepare(system, *, name=None, deadline=None):
    from .controller import initialize
    from .native_deployment import EXCLUDE, runtime_dependencies, attach_dependencies, source_hash, publish as publish_runtime
    from .project import publish
    from .store import Store
    fresh = system['fresh']
    profile_bytes = None
    profile_source = fresh.get('task_profile_file')
    task_template = None
    if profile_source is not None:
        profile_source = Path(profile_source).expanduser()
        if not profile_source.is_absolute():raise ValueError('fresh.task_profile_file must be absolute')
        profile_bytes = profile_source.read_bytes()
        task_template = tomllib.loads(profile_bytes.decode('utf-8')).get('execution_template')
        if task_template is not None and not Path(task_template).is_absolute():
            raise ValueError('Task execution_template must be absolute')
    template = Path(task_template or fresh['template']).resolve()
    source = Path(fresh['source_root']).resolve()
    name = name or 'navigation-' + datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + uuid.uuid4().hex[:6]
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,79}', name):raise ValueError('Invalid new-run name')
    base = Path(fresh['runs_dir']).resolve() / name
    if base.exists():raise ValueError('Run directory already exists; it will not be reused or erased')
    if base.is_relative_to(source):raise ValueError('Run directory cannot be inside its source')
    raw = read_json(template / 'evolution.template.json')
    # A launch template is not a snapshot of a finished campaign.
    forbidden = {'started_at', 'deadline', 'controller_command', 'billing_config', 'experiment_phase'}
    if forbidden & raw.keys():raise ValueError('Template contains prior-run lifecycle fields')
    if raw.get('agent_native', {}).get('resume_session_id'):raise ValueError('Fresh run cannot inherit a session')
    root, workspace = base / 'navigation', base / 'source'
    bindings = {'RUN_ID': name, 'BASE_DIR': base, 'RUN_ROOT': root, 'SOURCE_ROOT': workspace,
                'REMOTE_RUN_ROOT': fresh['remote_runs_dir'].rstrip('/') + '/' + name + '/navigation',
                'AI_ROUTES_FILE': system['ai_routes_file']}
    cfg = render(raw, bindings)
    if profile_bytes is not None:
        from .task_profile import snapshot
        cfg['task_profile_file'] = str(profile_source)
        profile = snapshot(cfg)
        if profile['sha256'] != hashlib.sha256(profile_bytes).hexdigest():
            raise ValueError('Task profile changed while preparing; retry with a stable file')
    elif 'task_profile_file' in cfg:
        raise ValueError('Select the task profile through fresh.task_profile_file, not a prior run template')
    cfg['id'] = name
    cfg['started_at'] = datetime.now(timezone.utc).isoformat()
    if deadline:cfg['deadline'] = deadline
    cfg['agent_native']['controller_id'] = name
    cfg['agent_native']['workspace'] = str(workspace / 'tools/self_evolution')
    fresh_instructions = (
        '\n这是独立的新运行，没有旧任务、会话或通过回执。初始统一候选已登记。'
        '管线自动登记基线工作：预检、原生可运行冒烟、固定基线测量。冒烟只看执行与接口事实，'
        '记忆相关性、描述、路线和成功率属于算法表现。零分可以是完整基线。'
        '研究、实现和CPU验证可并行；候选DEV随资源和实际开销选择完整覆盖或分阶段测量，资源充足时优先完整覆盖。'
        '基线完整后才开放候选计分；重要节点补齐DEV，冻结最终名单后才进行selection确认。'
        '保留缺项和所有有效失败，不继承旧成绩、不重测挑成功。'
        if cfg.get('pipeline',{}).get('enabled') else
        '\n这是独立的新运行，没有旧任务、会话或通过回执。初始候选已登记；先安排本轮资源预检和各 benchmark 原生冒烟，'
        '检查真实图像和执行回执后再开始基线。研究可以并行，但不能继承历史冒烟或成绩作为本轮完成证据。')
    cfg['agent_native']['instructions'] = cfg['agent_native'].get('instructions', '') + fresh_instructions
    cfg.setdefault('research_agent', {})['workspace'] = str(workspace)
    cfg['controller_command'] = {'python': system['binaries']['python'], 'module': 'tools.self_evolution', 'cwd': str(workspace)}
    cfg['ai_routes_file'] = system['ai_routes_file']
    cfg['dashboard_monitor'] = {'enabled': True, 'output_dir': str(root / 'reports/dashboard-health')}
    from .ai_routes import effective_config
    effective_config(cfg)  # Check role/config availability before creating a run.
    # All mutable output paths must be created from this launch's bindings.
    def check_paths(value):
        if isinstance(value, dict):
            for v in value.values():check_paths(v)
        elif isinstance(value, list):
            for v in value:check_paths(v)
        elif isinstance(value, str) and any(x in value for x in ('/attempts/', '/reports/', '/state.sqlite')):
            if not (str(root) in value or str(bindings['REMOTE_RUN_ROOT']) in value):
                raise ValueError('Template still refers to another run output')
    check_paths(cfg)
    base.mkdir(parents=True, mode=0o700)
    if profile_bytes is not None:
        task_file = base / 'task.toml'
        task_file.write_bytes(profile_bytes)
        cfg['task_profile_file'] = str(task_file)
    # Source/dependencies are captured, not the current experiment's state.
    before = source_hash(source)
    shutil.copytree(source, workspace, ignore=lambda _, names: [n for n in names if n in EXCLUDE], symlinks=True)
    if source_hash(workspace) != before:raise ValueError('Source changed while preparing; incomplete directory retained')
    attach_dependencies(workspace, runtime_dependencies(source, {}))
    support = template / 'support'
    if support.exists():
        for file in support.rglob('*'):
            if file.is_symlink():raise ValueError('Template support must be ordinary files')
            if not file.is_file():continue
            dest = base / 'preparation' / file.relative_to(support)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(render(file.read_text(), bindings))
    for scope in cfg.get('search', {}).get('scopes', {}).values():
        executor = scope.get('preflight', {}).get('executor', {})
        argv = executor.get('argv', [])
        if '--spec' in argv:
            spec = Path(argv[argv.index('--spec') + 1])
            if not spec.is_relative_to(base / 'preparation'):
                raise ValueError('Fresh preflight specification must be materialized for this run')
            executor['spec_sha256'] = hashlib.sha256(spec.read_bytes()).hexdigest()
    memory_template = template / 'memory.template.json'
    if memory_template.exists():
        memory = render(read_json(memory_template), bindings)
        memory.update(state_dir=str(root / 'memory-client'), source={'run_id': name, 'source_revision': before})
        memory['banks'] = {'engineering': name + '-engineering', 'research-dev': name + '-research-dev'}
        memory['fallback_paths'] = [str(root / 'reports/evolution.json'), str(workspace / 'docs/self-evolution')]
        _atomic_json(base / 'memory.json', memory)
        cfg['memory'] = {'config_file': str(base / 'memory.json'), 'tool': 'python -m tools.self_evolution.memory',
                         'usage_binding_file': str(root / 'memory-accounting/current-binding.json')}
    initialize(root, cfg)
    store = Store(root)
    try:
        seed = template / 'seed'
        if seed.exists():store.add_candidate(cfg.get('algorithm', {}).get('baseline_candidate_id', 'B0'), seed)
        store.event('clean_start_prepared', source_sha256=before, template=str(template), inherited_tasks=0,
                    inherited_sessions=0, inherited_measurements=0, inherited_smoke_passes=0)
        publish(store, cfg)
    finally:store.close()
    # The initial owner also runs a captured revision, separate from its writable workspace.
    publish_runtime({'run_root': str(root), 'source': str(workspace), 'source_sha256': before,
                     'node': system['binaries']['node'], 'checks': [[system['binaries']['python'], '-c',
                     'import tools.self_evolution.native_service, tools.self_evolution.heartbeat']],
                     'runtime_imports': []})
    dashboard = workspace / 'tools/self-evolution-dashboard'
    import subprocess
    subprocess.run([system['binaries']['node'], 'build.mjs'], cwd=dashboard, check=True, capture_output=True, timeout=120)
    updated = deepcopy(system)
    updated['active'] = {'run_id': name, 'run_root': str(root), 'source_root': str(workspace),
                         'dashboard_root': str(dashboard)}
    validate(updated)
    save(base / 'system.toml', updated)
    return updated


def activate_memory(config):
    """Transfer accounting only after assert_quiescent; never import old usage."""
    from .memory import locked
    from .memory_accounting import sync_current
    from .store import Store
    root = Path(config['active']['run_root'])
    shared = config.get('shared', {})
    if not (root.parent / 'memory.json').exists():return
    journal = Path(shared['memory_journal'])
    owner_file = Path(shared['memory_owner_file'])
    prior_owner = owner_file.read_bytes() if owner_file.exists() else None
    with locked(owner_file.with_suffix(owner_file.suffix + '.lock')):
        raw = journal.read_bytes()
        if raw and not raw.endswith(b'\n'):raise ValueError('Memory journal has an unfinished record')
        owner = {'mode': 'exclusive_service', 'owner_run_root': str(root),
                 'journal_id': shared['memory_journal_id'], 'service_id': 'clawspine-memory-gateway',
                 'generation': config['active']['run_id']}
        store = Store(root)
        try:
            tid = store.enqueue('coordination', {'kind': 'command', 'gpus': 0, 'argv': ['/usr/bin/true'],
                                'timeout_seconds': 10, 'require_result': False}, dedupe_key='memory-accounting-owner')
            task = store.claim('system-launcher', read_json(root / 'evolution.json')['limits'])
            if task['id'] != tid:raise ValueError('Unexpected work in fresh database')
            store.finish(tid, task['attempt_id'], {'outcome': 'completed', 'evaluations': [], 'usage': [],
                                                  'release': {'execution_not_started': True}})
            accounting = {'owner_run_root': str(root), 'journal': str(journal),
                          'journal_id': owner['journal_id'], 'service_id': owner['service_id'],
                          'ownership_generation': owner['generation'], 'active_ownership_file': str(owner_file),
                          'reason': 'Explicit clean start after previous owner and jobs released',
                          'start_offset': len(raw), 'start_prefix_sha256': hashlib.sha256(raw).hexdigest(),
                          'accounting_task': tid, 'accounting_attempt': task['attempt_id']}
        finally:store.close()
        path = root.parent / 'memory-accounting.json'
        _atomic_json(path, accounting)
        _atomic_json(owner_file, owner)
    try:
        sync_current(root, accounting)
    except Exception:
        with locked(owner_file.with_suffix(owner_file.suffix + '.lock')):
            if read_json(owner_file) == owner:
                if prior_owner is None:owner_file.unlink()
                else:_atomic_json(owner_file, json.loads(prior_owner))
        raise
    config['active']['accounting_config'] = str(path)
    save(root.parent / 'system.toml', config)
