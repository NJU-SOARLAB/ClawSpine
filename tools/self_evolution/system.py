"""One site manifest, explicit active run, derived service commands. No model calls.

The manifest points at a run; evolution.json still owns that run's published
controller revision. Historical viewers and shared infrastructure are declared
separately and are never redirected to a new experiment.
"""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

from .ai_routes import toml_text
from .worker import _atomic_json

DEFAULT_CONFIG = Path.home() / '.config/clawspine/system.toml'
REPO = Path(__file__).resolve().parents[2]
UNITS = {
    'controller': 'clawspine-agent-native-navigation.service',
    'interface': 'clawspine-agent-native-interface.service',
    'dashboard': 'clawspine-evolution-dashboard.service',
    'dashboard-alt': 'clawspine-dashboard-8908.service',
    'monitor': 'clawspine-dashboard-monitor.service',
    'heartbeat': 'clawspine-controller-heartbeat.service',
    'replays': 'clawspine-dashboard-replays.service',
    'accounting': 'clawspine-memory-accounting.service',
    'backup': 'clawspine-agent-native-backup.service',
}
TIMERS = {'heartbeat': ('*:0/30', '30 minutes'),
          'replays': ('*:0/5', '5 minutes'),
          'backup': ('*-*-* 04,16:12:00', '12 hours')}
DAEMONS = ('dashboard', 'dashboard-alt', 'monitor', 'accounting', 'controller')


def read_json(path):
    return json.loads(Path(path).read_text())


def load(path):
    try:
        import tomllib
    except ImportError:
        import tomli as tomllib
    config = tomllib.loads(Path(path).read_text())
    if config.get('schema') != 'clawspine.system.v1':
        raise ValueError('Unsupported system manifest')
    return config


def save(path, config):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=path.parent, prefix='.' + path.name)
    try:
        with os.fdopen(fd, 'w') as stream:
            stream.write(toml_text(config))
        os.replace(name, path)
    finally:
        if Path(name).exists():Path(name).unlink()


@contextmanager
def locked(path):
    lock = Path(str(path) + '.lock')
    lock.parent.mkdir(parents=True, exist_ok=True)
    with lock.open('a') as stream:
        fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def validate(config):
    active = config['active']
    root = Path(active['run_root']).resolve()
    cfg = read_json(root / 'evolution.json')
    if cfg.get('schema') != 'self-evolution.v2' or cfg.get('id') != active['run_id']:
        raise ValueError('Active run ID does not match evolution.json')
    from .task_profile import snapshot as task_profile_snapshot
    task_profile_snapshot(cfg)
    if not (root / 'state.sqlite').is_file():
        raise ValueError('Active run has no task database')
    source = Path(active['source_root']).resolve()
    command = cfg.get('controller_command', {})
    loaded = Path(command.get('cwd', '/missing')).resolve()
    if loaded != source and not loaded.is_relative_to(root / 'runtime-revisions'):
        raise ValueError('Controller revision belongs to another run/source')
    if not (loaded / 'tools/self_evolution/native_service.py').is_file():
        raise ValueError('Published controller entry is missing')
    if command.get('module') != 'tools.self_evolution':
        raise ValueError('Unsupported controller entry')
    if Path(cfg.get('ai_routes_file', '/missing')).resolve() != Path(config['ai_routes_file']).resolve():
        raise ValueError('Run uses a different AI configuration')
    if cfg.get('dashboard_monitor', {}).get('output_dir') not in (None, str(root / 'reports/dashboard-health')):
        raise ValueError('Dashboard monitor writes outside the active run')
    for role in ('agent_native', 'research_agent'):
        workspace = cfg.get(role, {}).get('workspace')
        if workspace and not Path(workspace).resolve().is_relative_to(source):
            raise ValueError(role + ' workspace belongs to another source')
    for key, flag in (('integrity_monitor', '--run-root'),):
        argv = cfg.get(key, {}).get('argv', [])
        if argv and (flag not in argv or argv.index(flag) + 1 >= len(argv)
                     or Path(argv[argv.index(flag) + 1]).resolve() != root):
            raise ValueError('Probe command belongs to another run')
    if active.get('accounting_config'):
        accounting = read_json(active['accounting_config'])
        if Path(accounting['owner_run_root']).resolve() != root:
            raise ValueError('Memory accounting belongs to another run')
    package = Path(active['dashboard_root']).resolve()
    if not package.is_relative_to(root.parent):
        raise ValueError('Dashboard release belongs to another campaign')
    if not (package / 'src/server.mjs').is_file() or not (package / 'dist/index.html').is_file():
        raise ValueError('Dashboard release must contain its server and built UI')
    ports = [int(config['dashboard'][key]) for key in ('port', 'alternate_port')]
    if len(set(ports)) != 2 or any(not 1 <= port <= 65535 for port in ports):
        raise ValueError('Dashboard ports must be distinct valid ports')
    return root, cfg, loaded


def plan(config, role):
    root, cfg, loaded = validate(config)
    active, binaries = config['active'], config['binaries']
    python, node = binaries['python'], binaries['node']
    codex = binaries.get('codex')
    if codex and (not Path(codex).is_absolute() or not os.access(codex, os.X_OK)):
        raise ValueError('Configured Codex executable must be an executable absolute path')
    package = Path(active['dashboard_root']).resolve()
    cwd = loaded
    env = {'CLAWSPINE_RUN_ROOT': str(root), 'CLAWSPINE_RUN_ID': cfg['id'],
           'RUN_ROOT': str(root), 'PYTHONPATH': str(loaded),
           'PATH': os.pathsep.join([str(Path(node).parent), str(Path(python).parent),
                                    str(Path.home() / '.local/bin'), '/usr/local/bin', '/usr/bin', '/bin'])}
    if codex:env['CLAWSPINE_CODEX_BINARY'] = codex
    command = [python, '-m', 'tools.self_evolution']
    if role in {'controller', 'interface'}:
        command = [python, '-m', 'tools.self_evolution.native_service', '--root', str(root)]
        if role == 'interface':command.append('--conversation-only')
    elif role in {'dashboard', 'dashboard-alt'}:
        cwd = package
        port = config['dashboard']['port' if role == 'dashboard' else 'alternate_port']
        env.update(DASHBOARD_PORT=str(port), SELF_EVOLUTION_V2_READ_ONLY='0',
                   DASHBOARD_MONITOR_OUTPUT=str(root / 'reports/dashboard-health'))
        command = [node, str(package / 'src/server.mjs')]
    elif role == 'monitor':
        cwd = loaded / 'tools/self-evolution-dashboard'
        command = [node, str(cwd / 'scripts/dashboard-monitor.mjs'),
                   '--base-url', 'http://127.0.0.1:' + str(config['dashboard']['port']),
                   '--output-dir', str(root / 'reports/dashboard-health'), '--serve']
        if binaries.get('chromium'):
            command += ['--browser', '--chromium-path', binaries['chromium']]
    elif role == 'heartbeat':
        command = [python, '-m', 'tools.self_evolution.heartbeat', '--root', str(root)]
    elif role == 'replays':
        command = [python, str(loaded / 'tools/self-evolution-dashboard/scripts/build-native-replays.py'), '--root', str(root)]
    elif role == 'accounting':
        command = [python, '-m', 'tools.self_evolution.memory_accounting', 'sync-current',
                   '--root', str(root), '--config', active['accounting_config'], '--watch', '--interval', '60']
    elif role == 'backup':
        cwd = REPO
        command = [python, '-m', 'tools.self_evolution.system_backup', '--root', str(root)]
        env['PYTHONPATH'] = str(REPO)
        if config.get('shared', {}).get('backup_env_file'):
            # Environment file stays private; values never enter a plan/receipt.
            env['CLAWSPINE_BACKUP_ENV_FILE'] = config['shared']['backup_env_file']
    else:
        raise ValueError('Unknown service role')
    return {'role': role, 'unit': UNITS[role], 'run_id': cfg['id'], 'run_root': str(root),
            'cwd': str(cwd), 'argv': command, 'env': env}


def systemctl(*args, check=True):
    return subprocess.run(['systemctl', '--user', *args], check=check, text=True,
                          capture_output=True, timeout=60)


def install(config, path, directory=None):
    """Replace managed units, archiving all previous override layers first."""
    validate(config)
    directory = Path(directory or Path.home() / '.config/systemd/user')
    directory.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    archive = Path(path).parent / 'unit-history' / stamp
    archive.mkdir(parents=True, mode=0o700)
    entry = REPO / 'scripts/evolution'
    def put(name, content):
        unit = directory / name
        overrides = directory / (name + '.d')
        if unit.exists():shutil.copy2(unit, archive / name)
        if overrides.exists():shutil.move(str(overrides), str(archive / overrides.name))
        unit.write_text(content)
    for role, name in UNITS.items():
        once = role in TIMERS
        argv = [config['binaries']['python'], str(entry), '--config', str(Path(path).resolve()), 'serve', role]
        quoted = ' '.join('"' + x.replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%') + '"' for x in argv)
        content = ('[Unit]\nDescription=ClawSpine ' + role + ' (system.toml)\nAfter=network-online.target\n'
                   '[Service]\nType=' + ('oneshot' if once else 'simple') + '\n'
                   'WorkingDirectory=' + str(REPO) + '\nExecStart=' + quoted + '\n'
                   'TimeoutStopSec=180\nKillMode=mixed\n')
        if once:content += 'TimeoutStartSec=' + ('1800' if role == 'replays' else '300') + '\n'
        if not once:content += 'Restart=on-failure\nRestartSec=15\n'
        if role in {'controller', 'interface'}:
            other = UNITS['interface' if role == 'controller' else 'controller']
            content = content.replace('After=network-online.target\n', 'After=network-online.target\nConflicts=' + other + '\n')
        content += '[Install]\nWantedBy=default.target\n'
        put(name, content)
    for role, (calendar, label) in TIMERS.items():
        name = UNITS[role].replace('.service', '.timer')
        put(name, '[Unit]\nDescription=ClawSpine ' + role + ' every ' + label + '\n'
            '[Timer]\nOnCalendar=' + calendar + '\nPersistent=true\nUnit=' + UNITS[role] + '\n'
            '[Install]\nWantedBy=timers.target\n')
    return {'archive': str(archive), 'services': list(UNITS.values())}


def doctor(config, path, *, live=True):
    root, cfg, loaded = validate(config)
    rows, issues = [], []
    for role in UNITS:
        if role == 'accounting' and not config['active'].get('accounting_config'):continue
        expected = plan(config, role)
        row = {k: expected[k] for k in ('role', 'unit', 'run_id', 'run_root', 'cwd')}
        if live:
            raw = systemctl('show', UNITS[role], '-p', 'ExecStart', '-p', 'MainPID', '-p', 'ActiveState', check=False).stdout
            properties = dict(line.split('=', 1) for line in raw.splitlines() if '=' in line)
            row['state'] = properties.get('ActiveState')
            if role in DAEMONS and role != 'controller' and row['state'] != 'active':
                issues.append(role + ': service is not active')
            row['unified_entry'] = str(Path(path).resolve()) in properties.get('ExecStart', '') and 'serve ' + role in properties.get('ExecStart', '')
            if not row['unified_entry']:issues.append(role + ': service does not use the unified entry')
            pid = int(properties.get('MainPID', '0'))
            if pid and Path(f'/proc/{pid}').exists():
                try:
                    actual_env = dict(item.split('=', 1) for item in Path(f'/proc/{pid}/environ').read_text().split('\0') if '=' in item)
                    argv = Path(f'/proc/{pid}/cmdline').read_text().split('\0')
                    bound = actual_env.get('CLAWSPINE_RUN_ROOT') or actual_env.get('RUN_ROOT')
                    if not bound and '--root' in argv:bound = argv[argv.index('--root') + 1]
                    row['process_run_root'] = bound
                    row['process_cwd'] = os.readlink(f'/proc/{pid}/cwd')
                    row['pid'] = pid
                    if role in {'controller','interface','dashboard','dashboard-alt'} and config['binaries'].get('codex'):
                        row['codex_binary'] = actual_env.get('CLAWSPINE_CODEX_BINARY')
                        if row['codex_binary'] != config['binaries']['codex']:
                            issues.append(role + ': Codex executable differs from the site manifest')
                    if bound != str(root):issues.append(role + ': process is bound to another/unknown run')
                    # Existing supervisor can continue until its natural shutdown;
                    # installed startup is already unified. Do not kill its workers.
                    row['pending_launcher_restart'] = not bool(actual_env.get('CLAWSPINE_RUN_ROOT'))
                    if role not in {'controller', 'interface'} and row['process_cwd'] != expected['cwd']:
                        issues.append(role + ': running code differs from configured revision')
                except (OSError, ValueError):issues.append(role + ': process identity unavailable')
        rows.append(row)
    for unit in config.get('legacy', {}).get('disabled_units', []):
        if live:
            if systemctl('is-enabled', unit, check=False).returncode == 0:
                issues.append(unit + ': retired automation is still enabled')
            if systemctl('is-active', unit, check=False).returncode == 0:
                issues.append(unit + ': retired automation is still running')
    if live:
        try:
            service = read_json(root / 'controller-service.json')
            pid = service.get('pid')
            if service.get('active') and pid and Path(f'/proc/{pid}').exists():
                actual = os.readlink(f'/proc/{pid}/cwd')
                if actual != str(loaded) and not (root / 'native-pending-deployment.json').exists():
                    issues.append('controller: loaded code differs from published revision')
        except (OSError, ValueError):pass
    return {'status': 'ok' if not issues else 'mismatch', 'run_id': cfg['id'],
            'codex_binary': config['binaries'].get('codex'),
            'run_root': str(root), 'controller_revision': str(loaded), 'services': rows,
            'issues': issues, 'shared_services': config.get('shared', {}).get('units', []),
            'historical_viewers': config.get('archives', {}).get('units', []), 'checked_at': time.time()}


def record_health(root, report):
    """Record changes once; drift must wake the owner, not disable its heartbeat."""
    from .store import Store
    _atomic_json(Path(root) / 'reports/system-health.json', report)
    store = Store(root)
    try:
        previous = store.meta('system_binding_health', {})
        current = {'issues': report['issues'], 'run_id': report['run_id']}
        if previous != current:
            with store.transaction():
                store.set_meta('system_binding_health', current)
                if current['issues'] or previous.get('issues'):
                    store.event('native_wake', reason='System service binding changed', **current)
    finally:store.close()


def refresh_published_helpers(root):
    """Refresh this site's already-running readers after a code publication.

    The experiment and shared infrastructure are never restarted here. Requests
    are asynchronous; doctor remains the authority for observed live bindings.
    """
    root=Path(root).resolve();cfg=read_json(root/'evolution.json')
    path=cfg.get('system_config_file')
    if not path:return {'status':'not_site_managed','requested':[]}
    try:
        config=load(path)
        if Path(config['active']['run_root']).resolve()!=root:return {'status':'another_active_run','requested':[]}
        report=doctor(config,path)
        requested=[]
        for row in report['services']:
            if (row['role'] in {'monitor','accounting'} and row.get('state')=='active'
                    and row.get('unified_entry') and row.get('process_run_root')==str(root)
                    and row.get('process_cwd')!=row['cwd']):
                receipt=systemctl('--no-block','try-restart',row['unit'],check=False)
                requested.append({'role':row['role'],'unit':row['unit'],'expected_cwd':row['cwd'],
                                  'returncode':receipt.returncode})
        return {'status':'requested' if requested else 'unchanged','requested':requested}
    except (OSError,ValueError,KeyError,subprocess.SubprocessError) as error:
        return {'status':'error','error':str(error)[:600],'requested':[]}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, default=DEFAULT_CONFIG)
    sub = parser.add_subparsers(dest='command', required=True)
    p = sub.add_parser('serve');p.add_argument('role', choices=list(UNITS))
    p = sub.add_parser('doctor');p.add_argument('--offline', action='store_true')
    sub.add_parser('install')
    p = sub.add_parser('start');p.add_argument('--fresh', action='store_true');p.add_argument('--prepare-only', action='store_true');p.add_argument('--name')
    p.add_argument('--deadline', help='Optional new-run deadline with timezone; never inherited')
    args = parser.parse_args(argv)
    try:
        config = load(args.config)
        if args.command == 'serve':
            target = plan(config, args.role)
            if args.role == 'heartbeat':
                report = doctor(config, args.config)
                record_health(target['run_root'], report)
            env = os.environ.copy()
            for key in ('RUN_ROOT', 'PYTHONPATH', 'SELF_EVOLUTION_ARCHIVE_ONLY', 'SELF_EVOLUTION_LEGACY_INTERACTIVE', 'DASHBOARD_PORT', 'DASHBOARD_MONITOR_OUTPUT'):
                env.pop(key, None)
            env.update(target['env'])
            os.chdir(target['cwd'])
            os.execvpe(target['argv'][0], target['argv'], env)
        if args.command == 'doctor':
            result = doctor(config, args.config, live=not args.offline)
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return int(bool(result['issues']))
        with locked(args.config):
            if args.command == 'install':
                result = install(config, args.config)
                systemctl('daemon-reload')
            elif args.command == 'start':
                from .fresh_run import prepare, assert_quiescent, activate_memory
                if args.prepare_only and not args.fresh:raise ValueError('--prepare-only requires --fresh')
                if args.fresh:
                    if not args.prepare_only:assert_quiescent(config)
                    previous = config
                    config = prepare(config, name=args.name, deadline=args.deadline)
                    if args.prepare_only:
                        print(json.dumps({'status': 'prepared_only', 'run_root': config['active']['run_root'],
                                          'manifest': str(Path(config['active']['run_root']).parent / 'system.toml')}, ensure_ascii=False))
                        return 0
                    assert_quiescent(previous)
                    # Stop idle readers/old accounting before changing the pointer.
                    for role in TIMERS:
                        systemctl('stop', UNITS[role].replace('.service', '.timer'))
                        systemctl('stop', UNITS[role])
                    for role in DAEMONS:systemctl('stop', UNITS[role])
                    if previous['active'].get('accounting_config'):
                        from .memory_accounting import sync_current
                        sync_current(Path(previous['active']['run_root']), read_json(previous['active']['accounting_config']))
                    activate_memory(config)
                    save(args.config, config)
                _, run_config, _ = validate(config)
                if run_config.get('memory', {}).get('config_file') and not config['active'].get('accounting_config'):
                    raise ValueError('Prepared run has not acquired memory accounting ownership; use the site manifest start --fresh')
                result = install(config, args.config)
                systemctl('daemon-reload')
                for unit in config.get('legacy', {}).get('disabled_units', []):
                    systemctl('disable', unit, check=False)
                for unit in config.get('shared', {}).get('units', []):systemctl('enable', '--now', unit)
                services = [UNITS[r] for r in DAEMONS if r != 'accounting' or config['active'].get('accounting_config')]
                systemctl('enable', *services)
                systemctl('start', *services)
                timers = [UNITS[r].replace('.service', '.timer') for r in TIMERS]
                systemctl('enable', '--now', *timers)
                result.update(status='started', run_root=config['active']['run_root'])
            print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    except (ValueError, OSError, KeyError, subprocess.SubprocessError) as error:
        print(json.dumps({'status': 'error', 'error': str(error)}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == '__main__':raise SystemExit(main())
