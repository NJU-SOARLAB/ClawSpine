"""Prepare an immutable md_ai_kit foundation and a clean tree launch template.

No controller activation, GPU submission or model request occurs here. Publishing
only writes a new NAS source directory and a private credential reference.
"""
from __future__ import annotations

import argparse
from copy import deepcopy
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import shlex
import shutil
import subprocess
import tarfile
import time
import tomllib

from .ai_routes import effective_config
from .worker import _atomic_json

PREFIX = 'native-source/source/'
SOURCE_DIRS = ('tools/self_evolution', 'tools/rsi_infra', 'playground/benchmark/navigation',
               'scripts/rsi', 'scripts/arena', 'scripts/dsh', 'scripts/ai')
EXCLUDED = {'__pycache__', 'node_modules', '.git', '.cache', 'dist', 'private', 'credentials'}
SUFFIXES = {'.py', '.mjs', '.js', '.json', '.md', '.yaml', '.yml', '.toml', '.sh', '.txt'}
MODEL_ROUTE = {'provider': 'deepseek-direct', 'baseURL': 'https://api.deepseek.com/v1',
               'apiKeyEnv': 'DEEPSEEK_API_KEY'}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def encoded(value):
    return (json.dumps(value, sort_keys=True, ensure_ascii=False, indent=2) + '\n').encode()


def source_members(source, foundation):
    """Keep frozen jail bootstrap helpers; replace every repository source."""
    old_manifest = json.loads((foundation / 'source-manifest.json').read_text())
    members = {}
    with tarfile.open(foundation / 'source.tar.gz', 'r:gz') as archive:
        for member in archive.getmembers():
            path = PurePosixPath(member.name)
            if path.is_absolute() or '..' in path.parts or not member.isfile():
                raise ValueError('Foundation archive must contain ordinary relative files')
            value = archive.extractfile(member).read()
            if old_manifest.get(member.name) != sha(value):
                raise ValueError('Foundation template source hash mismatch: ' + member.name)
            if member.name.startswith(PREFIX):
                current = source / member.name[len(PREFIX):]
                if not current.exists():
                    continue  # Retired overlay files are not revived in a fresh capture.
                if not current.is_file() or current.is_symlink():
                    raise ValueError('Current runtime source is not an ordinary file: ' + str(current))
                value = current.read_bytes()
            members[member.name] = value
    for name in SOURCE_DIRS:
        for path in (source / name).rglob('*'):
            relative = path.relative_to(source)
            if any(part in EXCLUDED for part in relative.parts) or path.suffix not in SUFFIXES:
                continue
            if path.is_symlink():
                raise ValueError('Runtime source must be self-contained: ' + str(relative))
            if path.is_file():
                members[PREFIX + relative.as_posix()] = path.read_bytes()
    if not any(key.startswith(PREFIX + 'tools/rsi_infra/') for key in members):
        raise ValueError('New infra modules missing from source capture')
    return members


def archive_bytes(members, modes=None):
    stream = io.BytesIO()
    with gzip.GzipFile(fileobj=stream, mode='wb', mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode='w') as archive:
            for name, data in sorted(members.items()):
                member = tarfile.TarInfo(name)
                member.size, member.mode, member.mtime = len(data), (modes or {}).get(name, 0o644), 0
                archive.addfile(member, io.BytesIO(data))
    return stream.getvalue()


def ssh(host, code, payload=b'', timeout=180):
    for attempt in range(3):
        result = subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', host,
                                 'python -c ' + shlex.quote(code)],
                                input=payload, capture_output=True, timeout=timeout)
        if result.returncode != 255 or attempt == 2:
            break
        # Publication is content-addressed and key creation is compare-before-
        # write, so reconnecting after a transport loss cannot duplicate a job.
        time.sleep(1 + attempt)
    if result.returncode:
        raise RuntimeError('NAS preparation failed: ' + result.stderr.decode(errors='replace')[-1200:])
    return json.loads(result.stdout)


def private_key(path):
    value = os.environ.get('DEEPSEEK_API_KEY')
    if not value and path.is_file():
        for line in path.read_text().splitlines():
            line = line.strip()
            if line.startswith('export '):line = line[7:].lstrip()
            if not line or line.startswith('#') or '=' not in line:continue
            name, content = line.split('=', 1)
            if name.strip() == 'DEEPSEEK_API_KEY':
                parts = shlex.split(content, comments=True)
                if len(parts) == 1:value = parts[0]
    if not value or len(value) < 8 or any(char in value for char in '\r\n\x00'):
        raise ValueError('A valid DeepSeek credential reference is required for publication')
    return value.encode()


def publish_key(host, target, key):
    # The key is sent only over stdin, never embedded in argv, receipts or logs.
    code = '''import pathlib,sys,os,secrets,json
os.umask(0o077);p=pathlib.Path(TARGET);p.parent.mkdir(parents=True,exist_ok=True)
value=sys.stdin.buffer.read()
if p.exists():
 if p.is_symlink() or not secrets.compare_digest(p.read_bytes().strip(),value.strip()):
  raise ValueError('Existing private credential reference differs')
else:
 with p.open('xb') as stream:stream.write(value)
p.chmod(0o600)
print(json.dumps({'credential_reference_present':True,'mode':'0600'}))
'''.replace('TARGET', repr(str(target)))
    return ssh(host, code, key)


def publish_foundation(host, target, files):
    hashes = {name: sha(data) for name, data in files.items()}
    payload = archive_bytes(files)
    code = '''import pathlib,sys,os,hashlib,tarfile,io,json,tempfile,shutil
os.umask(0o022);root=pathlib.Path(TARGET);expected=EXPECTED;data=sys.stdin.buffer.read()
if hashlib.sha256(data).hexdigest()!=ARCHIVE_HASH:raise ValueError('Publication upload changed')
root.parent.mkdir(parents=True,exist_ok=True)
if not root.exists():
 staging=pathlib.Path(tempfile.mkdtemp(prefix='.foundation-',dir=root.parent))
 try:
  with tarfile.open(fileobj=io.BytesIO(data),mode='r:gz') as archive:
   for m in archive.getmembers():
    if not m.isfile() or m.name not in expected:raise ValueError('Unexpected foundation file')
    value=archive.extractfile(m).read()
    if hashlib.sha256(value).hexdigest()!=expected[m.name]:raise ValueError('Foundation source changed')
    p=staging/m.name;p.parent.mkdir(parents=True,exist_ok=True);p.write_bytes(value);p.chmod(0o444)
  staging.rename(root)
 finally:
  if staging.exists():shutil.rmtree(staging)
for name,expected_hash in expected.items():
 p=root/name
 if p.is_symlink() or hashlib.sha256(p.read_bytes()).hexdigest()!=expected_hash:raise ValueError('Immutable foundation mismatch')
root.chmod(0o555)
print(json.dumps({'published':True,'verified':True,'remote_dir':str(root),'files':expected,
 'scope':'SSH source publication only; no GPU submission'}))
'''.replace('TARGET', repr(str(target))).replace('EXPECTED', repr(hashes)).replace('ARCHIVE_HASH', repr(sha(payload)))
    return ssh(host, code, payload)


def site_evidence(directory, cluster):
    gpu_path = directory / 'collected/gpu-identity.json'
    release_path = directory / 'collected/release.json'
    gpu, release = json.loads(gpu_path.read_text()), json.loads(release_path.read_text())
    job = json.loads((directory / 'job.yaml').read_text())
    if job['cluster'] != cluster or not release or not all(
            row.get('body_acknowledged') and row.get('process_exit') == 0 for row in release):
        raise ValueError('Prior site evidence lacks a matching released allocation')
    return {'cluster': cluster, 'gpu_identity': gpu, 'release_acknowledged': True,
            'original_source': str(directory), 'input_hashes': {'gpu_identity': sha(gpu_path.read_bytes()),
            'release': sha(release_path.read_bytes())},
            'claim': 'Historical allocation identity and renderer release only; not a new native smoke pass'}


def launch_template(base, destination, source, foundation, foundation_files, source_sha,
                    *, host, cluster, site, system_config_file):
    if destination.exists():
        raise ValueError('Launch template destination already exists')
    destination.mkdir(parents=True)
    for name in ('seed', 'memory.template.json'):
        old = base / name
        if old.is_dir():shutil.copytree(old, destination / name)
        elif old.is_file():shutil.copyfile(old, destination / name)
    support = destination / 'support'
    support.mkdir()
    shutil.copyfile(source / 'tools/self_evolution/support/tree_preflight.py', support / 'tree_preflight.py')
    (support / 'prior-4090-site.json').write_bytes(encoded(site))
    cfg = json.loads((base / 'evolution.template.json').read_text())
    for name in ('started_at', 'deadline', 'controller_command', 'billing_config', 'experiment_phase'):
        cfg.pop(name, None)
    cfg['system_config_file'] = str(system_config_file)
    cfg['tree_search'] = {'enabled': True}
    cfg['algorithm'].update(conditions_version='tree_scientific_v1', common_runtime_sha256=source_sha,
                            current_candidate_id='B0')
    cfg['limits']['resource_classes'].update(implementation=2, research=1)
    cfg['agent_native'].pop('resume_session_id', None)
    cfg['agent_native']['instructions'] = (
        '这是一次从预检与原生冒烟开始的全新树搜索短测。维护同一套跨导航任务的算法，'
        '基于反馈和研究提案选择历史父版本，允许多个不同机制分支并行。'
        '使用提案池、tree-plan/tree-accept与分支状态工具推进研究、实现和渐进测量；'
        '每项建议都要有去向，保留未测与失败事实。先获得各配置范围的本轮真实冒烟证据再评分。'
        '资源任务由md_ai_kit承载，新infra负责独立原生DSH实例并行、模型准入及逐题回传。'
        '总GPU上限由用户控制，按实际可调度资源和队列安排每作业卡数、驻留数和任务批量。'
        '关注待测队列、已分配卡、provider拥堵和结果缺口；未分配卡不计为占用，不能遗忘暂缓分支。'
        '外层模型角色按站点统一配置，被测导航模型固定为官方deepseek-flash。'
        '普通等待不反复付费轮询，事件或心跳到达后处理变化。遵守本轮明确截止和用户停止，'
        '到期停止新增工作并确认资源释放；不自动开启三天长测。隐藏评价答案不能进入算法。')
    with Path(system_config_file).open('rb') as stream:
        system = tomllib.load(stream)
    ceiling=system.get('evolution',{}).get('resources',{}).get('max_gpus',cfg['limits'].get('max_gpus',16))
    if type(ceiling) is not int or ceiling<0:raise ValueError('User GPU ceiling must be a nonnegative integer')
    cfg['limits']['max_gpus']=ceiling
    # Job slots must not silently reinstate the retired eight-job ceiling when
    # the user permits more GPUs; actual GPU admission still uses the site cap.
    cfg['limits']['resource_classes']['gpu']=max(1,ceiling)
    routes = effective_config({**cfg, 'ai_routes_file': system['ai_routes_file']})
    cfg['tree_search']['implementation'] = {name: routes['agent_native'][name]
        for name in ('provider', 'model', 'profile', 'reasoning_effort')}
    new_scopes = {}
    stale = {'consumer', 'runtime_publication', 'credential_provenance', 'evidence_binding',
             'consumer_admission', 'runtime_consumer_admission', 'runtime_comparison'}
    def clean(value):
        if isinstance(value, dict):return {key: clean(item) for key, item in value.items() if key not in stale}
        if isinstance(value, list):return [clean(item) for item in value]
        return value
    for old_scope, old in cfg['search']['scopes'].items():
        scope = clean(old)
        benchmark = scope['benchmark']
        name = benchmark + '/deepseek-flash'
        scope['model'] = 'deepseek-flash'
        scope['runtime_revision'] = source_sha
        executor = scope['executor']
        executor.update(model='deepseek-flash', gpus=1)
        job = executor['job']
        old_foundation = executor['batch']['runtime_foundation']
        job.update(cluster=cluster, num_gpus=1)
        job['argv'] = [value.replace(old_foundation, foundation) for value in job['argv']]
        for mode in ('publish_argv', 'collect_argv'):
            argv = executor[mode]
            if '--cluster' in argv:
                position = argv.index('--cluster')
                del argv[position:position + 2]
            if '--host' in argv:argv[argv.index('--host') + 1] = host
        progress = list(executor['collect_argv'])
        progress[progress.index('collect')] = 'progress'
        progress[progress.index('--result-file') + 1] = '{workdir}/partial-result.json'
        executor['progress_argv'] = progress
        batch = executor['batch']
        batch['runtime_foundation'] = foundation
        batch['infra'] = {'enabled': True, 'max_active_episodes': 4,
                          'episodes_per_gpu': 4, 'provider_limit': 8}
        batch['config']['model_route'] = dict(MODEL_ROUTE)
        units = scope.get('episodes', []) + scope.get('selection', {}).get('episodes', [])
        index = Path(batch['config']['runtime_index'])
        spec = {'scope': name, 'model': 'deepseek-flash', 'cluster': cluster, 'host': host,
                'shared_runtime': source_sha, 'foundation': foundation, 'foundation_files': foundation_files,
                'prior_receipt': '@BASE_DIR@/preparation/prior-4090-site.json',
                'prior_receipt_sha256': sha((support / 'prior-4090-site.json').read_bytes()),
                'runtime_index': str(index), 'runtime_index_sha256': sha(index.read_bytes()),
                'required_episode_ids': [row['episode_id'] for row in units]}
        filename = 'preflight-' + benchmark + '.json'
        (support / filename).write_bytes(encoded(spec))
        scope['preflight'] = {'max_attempts': 1, 'executor': {'kind': 'command', 'gpus': 0,
            'cwd': '@SOURCE_ROOT@', 'argv': [system['binaries']['python'],
                '@BASE_DIR@/preparation/tree_preflight.py', '--spec', '@BASE_DIR@/preparation/' + filename],
            'timeout_seconds': 210, 'require_result': True, 'spec_sha256': sha(encoded(spec))}}
        scope.setdefault('candidate_preparation', {})['dependency_root'] = '@SOURCE_ROOT@'
        scope['adapter']['runtime_index_sha256'] = spec['runtime_index_sha256']
        new_scopes[name] = scope
    cfg['search']['scopes'] = new_scopes
    cfg['algorithm']['required_scopes'] = list(new_scopes)
    (destination / 'evolution.template.json').write_bytes(encoded(cfg))
    (destination / 'README.md').write_text('Fresh tree campaign template. No historical task, session, score or smoke verdict is imported.\n'
        'The caller activates it and supplies the explicit campaign deadline; preparation never starts a run.\n')
    return cfg


def prepare(args):
    source = Path(args.source).resolve()
    base = Path(args.foundation_template).resolve()
    destination = Path(args.output).resolve()
    if destination.exists():raise ValueError('Preparation output already exists; use a fresh directory')
    remote_parent = Path(args.remote_parent)
    if not str(remote_parent).startswith('/data/nas_ray/'):
        raise ValueError('Remote foundation must live under the shared NAS')
    destination.mkdir(parents=True, mode=0o700)
    members = source_members(source, base)
    with tarfile.open(base / 'source.tar.gz') as old_archive:
        modes = {item.name: 0o755 if item.mode & 0o111 else 0o644 for item in old_archive.getmembers()}
    for name in members:
        if name.startswith(PREFIX):
            modes[name] = 0o755 if (source / name[len(PREFIX):]).stat().st_mode & 0o111 else 0o644
    source_archive = archive_bytes(members, modes)
    source_sha = sha(source_archive)
    runtime = json.loads((base / 'runtime.json').read_text())
    remote_key = remote_parent / 'private/deepseek-api-key'
    runtime['env']['DEEPSEEK_API_KEY_FILE'] = str(remote_key)
    for key in ('NVIDIA_VISIBLE_DEVICES', 'NVIDIA_VISIBLE_GPUS_UUID', 'CUDA_VISIBLE_DEVICES',
                'NAVIGATION_GPU_UUID', 'NAVIGATION_GPU_INDEX', 'NAVIGATION_REQUIRE_SINGLE_GPU'):
        runtime['env'].pop(key, None)
    runtime['env']['NAVIGATION_RENDERER_CONCURRENCY'] = 'unrestricted'
    runtime['dependency_cache'] = str(remote_parent / 'dependency-cache')
    files = {'source.tar.gz': source_archive, 'source-manifest.json': encoded({name: sha(value) for name, value in members.items()}),
             'runtime.json': encoded(runtime), 'bootstrap.py': (source / 'tools/self_evolution/habitat_bootstrap.py').read_bytes()}
    identity = sha(encoded({name: sha(data) for name, data in files.items()}))
    remote_foundation = str(remote_parent / ('foundation-' + identity[:20]))
    files['revision.json'] = encoded({'schema': 'tree-campaign.foundation.v1', 'source_sha256': source_sha,
        'foundation_identity': identity, 'source_root': str(source), 'template': str(base),
        'template_archive_sha256': sha((base / 'source.tar.gz').read_bytes()), 'files': len(members),
        'omitted_legacy_sources': sorted(set(json.loads((base / 'source-manifest.json').read_text())) - set(members)),
        'git_revision': subprocess.check_output(['git', '-C', str(source), 'rev-parse', 'HEAD'], text=True).strip(),
        'claim': 'Captured current runtime sources; publication alone proves no model or GPU execution'})
    foundation_local = destination / 'foundation'
    foundation_local.mkdir()
    for name, data in files.items():(foundation_local / name).write_bytes(data)
    # Detect edits racing the snapshot before it can be presented as one source.
    for name, data in members.items():
        if name.startswith(PREFIX) and (source / name[len(PREFIX):]).read_bytes() != data:
            raise ValueError('Runtime source changed during capture; prepare again in a new output')
    proof = site_evidence(Path(args.prior_site_dir), args.cluster)
    cfg = launch_template(Path(args.template), destination / 'template', source, remote_foundation,
        {name: sha(data) for name, data in files.items()}, source_sha,
        host=args.host, cluster=args.cluster, site=proof, system_config_file=Path(args.system_config))
    result = {'prepared_at': time.time(), 'local_foundation': str(foundation_local),
        'template': str(destination / 'template'), 'remote_foundation': remote_foundation,
        'source_sha256': source_sha, 'foundation_identity': identity, 'source_files': len(members),
        'cluster': args.cluster, 'host': args.host, 'model': 'deepseek-flash',
        'scopes': {name: {'dev': len(scope['episodes']), 'selection': len(scope['selection']['episodes'])}
                   for name, scope in cfg['search']['scopes'].items()},
        'activated': False, 'gpu_submitted': False, 'published': False}
    _atomic_json(destination / 'preparation.json', result)
    if args.publish:
        try:
            publish_key(args.host, remote_key, private_key(Path(args.credential_env_file).expanduser()))
            result['publication'] = publish_foundation(args.host, remote_foundation, files)
            result['published'] = True
        except Exception as exc:
            result['publication_error'] = str(exc)[:1500]
            _atomic_json(destination / 'preparation.json', result)
            raise
        _atomic_json(destination / 'preparation.json', result)
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('source', 'foundation-template', 'template', 'output', 'remote-parent', 'host', 'prior-site-dir'):
        parser.add_argument('--' + name, required=True)
    parser.add_argument('--cluster', default='baidu_bj_4090')
    parser.add_argument('--system-config', default=str(Path.home() / '.config/clawspine/system.toml'))
    parser.add_argument('--credential-env-file', default=str(Path.home() / '.config/clawspine/deepseek.env'))
    parser.add_argument('--publish', action='store_true')
    args = parser.parse_args(argv)
    print(json.dumps(prepare(args), ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
