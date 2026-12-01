"""Publish after local turns drain; pinned cloud executors keep running.

The owner supplies a source revision and executable checks. This is publication,
not another scientific reviewer. Failure retains the current code and facts.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import uuid
from .worker import _atomic_json

EXCLUDE = {'.git', 'node_modules', '__pycache__', '.pytest_cache', '.venv', 'dist', 'logs', 'private'}


def cloud_handoffs(root, release):
    """A replacement must speak the protocol of every still-owned executor."""
    from .attempt_service import PROTOCOL, handoff_ready
    db=sqlite3.connect(f'file:{root}/state.sqlite?mode=ro',uri=True)
    try:rows=db.execute("SELECT t.id,t.spec,a.id,a.process FROM tasks t JOIN attempts a ON a.task_id=t.id AND a.number=t.attempts WHERE t.state='running'").fetchall()
    finally:db.close()
    refs=[]
    for task_id,raw,attempt_id,process in rows:
        spec=json.loads(raw)
        if spec.get('native_deployment') or spec.get('native_message'):continue
        process=json.loads(process or '{}')
        if spec.get('kind')!='mdak' or not handoff_ready(process,root/'attempts'/attempt_id):
            raise ValueError('Local or legacy executor must finish before publication: '+task_id)
        refs.append({'task_id':task_id,'attempt_id':attempt_id,'executor':process['attempt_service']})
    if refs:
        script='from tools.self_evolution.attempt_service import PROTOCOL; assert PROTOCOL == '+repr(PROTOCOL)
        check=subprocess.run([sys.executable,'-c',script],cwd=release,capture_output=True,text=True,timeout=15)
        if check.returncode:raise ValueError('Replacement cannot attach active cloud executors: '+check.stderr[-1500:])
    return refs


def source_hash(source):
    h = hashlib.sha256()
    for path in sorted(Path(source).rglob('*')):
        rel = path.relative_to(source)
        if set(rel.parts) & EXCLUDE or path.is_symlink() or not path.is_file():continue
        h.update(str(rel).encode() + b'\0');h.update(path.read_bytes())
    return h.hexdigest()



def runtime_dependencies(source, spec):
    """Reference installed dependencies explicitly; never copy their large trees.

    Existing node_modules links/dirs are preserved by default. An explicit list
    replaces discovery, including [] to require a dependency-free publication.
    Shared directories are not chmod'ed: publication/import checks only read them.
    """
    rows = spec.get('runtime_deps')
    if rows is None:
        rows = []
        for parent, directories, _ in os.walk(source, followlinks=False):
            if 'node_modules' in directories:
                p = Path(parent) / 'node_modules'
                rows.append({'path': str(p.relative_to(source)), 'target': str(p.resolve())})
            directories[:] = [name for name in directories if name not in EXCLUDE]
    if not isinstance(rows, list):raise ValueError('runtime_deps must be an explicit list of path/target objects')
    resolved = []
    for row in rows:
        relative = Path(row['path'])
        if relative.is_absolute() or '..' in relative.parts or relative.name not in {'node_modules', '.venv', 'dist'}:
            raise ValueError('Runtime dependencies must name excluded node_modules/.venv/dist paths inside the release')
        original = Path(row['target'])
        if not original.is_absolute():raise ValueError('Runtime dependency target must be absolute')
        target = original.resolve()
        if not target.is_dir():raise ValueError('Runtime dependency target unavailable: ' + str(target))
        resolved.append({'path':str(relative), 'target':str(target), 'mode':'shared_reference'})
    return sorted(resolved, key=lambda x:x['path'])


def attach_dependencies(release, dependencies):
    for row in dependencies:
        link = release / row['path']
        link.parent.mkdir(parents=True, exist_ok=True)
        if link.is_symlink():
            if str(link.resolve()) != row['target']:raise ValueError('Captured dependency binding differs: ' + str(link))
        elif link.exists():raise ValueError('Runtime dependency shadows captured source: ' + str(link))
        else:link.symlink_to(row['target'], target_is_directory=True)


def dependency_checks(release, spec):
    """Import from the captured cwd, so source-cwd checks cannot hide lost deps."""
    imports = spec.get('runtime_imports')
    if imports is None:
        imports = ([{'root':'packages/dsh-runtime', 'modules':[
            '@deepseek-ai/cordis', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-tools']}]
            if (release/'packages/dsh-runtime/package.json').is_file() else [])
    if not isinstance(imports,list):raise ValueError('runtime_imports must be a list')
    receipts=[]
    script = """import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url'; import {resolve} from 'node:path';
import {readFile,realpath} from 'node:fs/promises'; import {createHash} from 'node:crypto';
const rows=JSON.parse(process.argv[1]);const out=[];
for(const row of rows){const require=createRequire(resolve(row.root,'package.json'));
for(const name of row.modules){const path=await realpath(require.resolve(name));await import(pathToFileURL(path).href);
out.push({name,path,sha256:createHash('sha256').update(await readFile(path)).digest('hex')});}}
console.log(JSON.stringify({node:process.version,imports:out}));"""
    if imports:
        result=subprocess.run([spec.get('node','node'),'--input-type=module','-e',script,json.dumps(imports)],
            cwd=release,capture_output=True,text=True,timeout=spec.get('check_timeout_seconds',120))
        if result.returncode:raise ValueError('Captured runtime import failed: ' + result.stderr[-4000:])
        try:receipts.append(json.loads(result.stdout.strip().splitlines()[-1]))
        except (ValueError,IndexError):raise ValueError('Captured runtime import did not return a receipt')
    return receipts


def publish(spec):
    root, source = Path(spec['run_root']).resolve(), Path(spec['source']).resolve()
    if not (source / 'tools/self_evolution/controller.py').is_file():raise ValueError('Source lacks the controller entry')
    if not spec.get('checks'):raise ValueError('Supply executable loaded-version checks')
    current = json.loads((root / 'evolution.json').read_text())
    profile_bytes = None
    profile = None
    if 'task_profile_file' in spec:
        from .task_profile import snapshot
        profile_config = {**current, 'task_profile_file': spec['task_profile_file']}
        profile = snapshot(profile_config)
        profile_bytes = Path(profile['source_file']).read_bytes()
        if hashlib.sha256(profile_bytes).hexdigest() != profile['sha256']:
            raise ValueError('Task profile changed during publication')
    before = source_hash(source)
    if spec.get('source_sha256') and spec['source_sha256'] != before:raise ValueError('Source changed since publication request')
    dependencies=runtime_dependencies(source,spec)
    dependency_sha256=hashlib.sha256(json.dumps(dependencies,sort_keys=True).encode()).hexdigest()
    revision=before[:20] + ('-' + dependency_sha256[:8] if dependencies else '')
    release = root / 'runtime-revisions' / revision
    if release.is_relative_to(source):raise ValueError('Run root must not be inside the source snapshot')
    if not release.exists():
        release.parent.mkdir(parents=True, exist_ok=True)
        tmp = release.with_name(release.name + '.tmp-' + uuid.uuid4().hex[:8])
        shutil.copytree(source, tmp, ignore=lambda _, names: [n for n in names if n in EXCLUDE], symlinks=True)
        if source_hash(tmp) != before:shutil.rmtree(tmp);raise ValueError('Source changed while copying')
        tmp.rename(release)
    if source_hash(release) != before:raise ValueError('Previously captured revision changed')
    attach_dependencies(release,dependencies)
    import_receipts=dependency_checks(release,spec)
    receipts = []
    check_env = {**os.environ, 'PYTHONPATH': str(release) +
        (os.pathsep + os.environ['PYTHONPATH'] if os.environ.get('PYTHONPATH') else '')}
    for argv in spec['checks']:
        if not isinstance(argv, list) or not argv or not all(isinstance(x, str) for x in argv):raise ValueError('Checks use argv lists')
        result = subprocess.run([x.replace('{source}', str(release)) for x in argv], cwd=release,
            env=check_env, capture_output=True, text=True, timeout=spec.get('check_timeout_seconds', 120))
        receipts.append({'argv':argv, 'returncode':result.returncode, 'stdout_tail':result.stdout[-4000:], 'stderr_tail':result.stderr[-4000:]})
        if result.returncode:raise ValueError('Published revision check failed: ' + json.dumps(receipts[-1], ensure_ascii=False))
    if source_hash(release) != before:raise ValueError('Publication checks changed the captured source revision')
    handoffs=cloud_handoffs(root,release)
    updated = json.loads(json.dumps(current))
    if profile is not None:
        # Activate only at the same drained boundary as the new prompt builders.
        # A copied profile remains auditable even when the editable source changes.
        profile_file = root / 'task-profiles' / (profile['sha256'] + '.toml')
        profile_file.parent.mkdir(exist_ok=True)
        if profile_file.exists():
            if profile_file.is_symlink() or profile_file.read_bytes() != profile_bytes:
                raise ValueError('Captured task profile changed')
        else:
            with profile_file.open('xb') as stream:stream.write(profile_bytes)
        updated['task_profile_file'] = str(profile_file)
    updated['controller_command'] = {**current.get('controller_command', {}), 'python':sys.executable,
                                     'cwd':str(release), 'module':'tools.self_evolution'}
    receipt = {'source_sha256':before, 'source':str(source), 'release':str(release), 'checks':receipts,
               'previous_command':current.get('controller_command'), 'restart_required':True,
               'cloud_handoffs':handoffs,'publication_mode':'local_drain_cloud_handoff',
               'runtime_deps':dependencies,'runtime_deps_sha256':dependency_sha256,'runtime_import_checks':import_receipts}
    if profile is not None:
        receipt['task_profile'] = {'id': profile['id'], 'sha256': profile['sha256'],
            'source_file': str(profile_file), 'selected_file': profile['source_file'],
            'previous_file': current.get('task_profile_file')}
    _atomic_json(root / 'native-pending-deployment.json', {**receipt, 'previous_config':current})
    _atomic_json(root / 'evolution.json', updated)
    return {'outcome':'completed', 'runtime_deployment':receipt, 'restart_required':True,
            'artifacts':{'publication_receipt':str(root / 'native-pending-deployment.json')},
            'release':{'publication_complete':True}}


def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--spec', required=True)
    args=parser.parse_args()
    try:result=publish(json.loads(Path(args.spec).read_text()))
    except Exception as error:result={'outcome':'infra_error','failure':{'code':'NATIVE_DEPLOYMENT_FAILED','message':str(error)[:4000],'retryable':False}}
    _atomic_json(Path(os.environ['SELF_EVOLUTION_RESULT_FILE']),result)
    return 0 if result['outcome']=='completed' else 1


if __name__=='__main__':raise SystemExit(main())
