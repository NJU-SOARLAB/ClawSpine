"""One pinned local executor per cloud attempt, independent of Controller reloads.

This process owns the existing md_ai_kit/smoke state machine, never the task
queue. SQLite admission, measurements and decisions remain Controller-owned.
"""
from copy import deepcopy
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import uuid

from .worker import _atomic_json

PROTOCOL = 'clawspine.cloud-attempt.v1'
DIRECTORY = 'attempt-service'


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def read(path, default=None):
    try:return json.loads(Path(path).read_text())
    except (OSError, ValueError):return default


def identity(pid):
    fields = Path(f'/proc/{pid}/stat').read_text().rsplit(')', 1)[1].split()
    return {'pid':pid,'pgid':os.getpgid(pid),'hostname':socket.gethostname(), 'start_ticks':int(fields[19])}


def alive(value):
    if not value or value.get('hostname') != socket.gethostname():return False
    try:
        fields = Path(f"/proc/{int(value['pid'])}/stat").read_text().rsplit(')', 1)[1].split()
        return fields[0] != 'Z' and int(fields[19]) == value['start_ticks']
    except (OSError, ValueError, KeyError, IndexError):return False


def snapshot(source, cache, *, require_protocol=True):
    """Capture the small executor packages once per content revision, not assets.

    External CLI binaries/credentials and frozen NAS inputs remain explicit
    dependencies. Mutable host transfer scripts from our package are pinned too.
    """
    source, cache = Path(source), Path(cache)
    files = {}
    for package in ('tools/self_evolution', 'tools/rsi_infra'):
        for path in sorted((source / package).rglob('*')):
            if set(path.relative_to(source).parts) & {'tests','__pycache__','.pytest_cache','private'}:continue
            if path.is_symlink():raise ValueError('Executor source must use ordinary files')
            if path.is_file():files[path.relative_to(source).as_posix()] = (path.read_bytes(), path.stat().st_mode & 0o777)
    if require_protocol and 'tools/self_evolution/attempt_service.py' not in files:raise ValueError('Executor protocol source is missing')
    manifest = {name:{'sha256':hashlib.sha256(data).hexdigest(),'mode':mode} for name,(data,mode) in files.items()}
    revision = digest(manifest);target = cache / revision
    if not target.exists():
        cache.mkdir(parents=True,exist_ok=True)
        staging = Path(tempfile.mkdtemp(prefix='.capture-',dir=cache))
        try:
            for name,(data,mode) in files.items():
                path=staging/name;path.parent.mkdir(parents=True,exist_ok=True);path.write_bytes(data);path.chmod(mode & ~0o222)
            _atomic_json(staging/'executor-source.json',{'revision':revision,'files':manifest})
            try:staging.rename(target)
            except FileExistsError:pass
        finally:
            if staging.exists():shutil.rmtree(staging)
    if read(target/'executor-source.json',{}).get('files') != manifest:raise ValueError('Executor capture identity changed')
    for name,expected in manifest.items():
        if hashlib.sha256((target/name).read_bytes()).hexdigest() != expected['sha256']:
            raise ValueError('Previously captured executor changed: '+name)
    return target


def pin_transfers(spec, source, cache):
    result=deepcopy(spec);captures={str(Path(__file__).resolve().parents[2]):source}
    for field in ('publish_argv','collect_argv','progress_argv'):
        if field not in result:continue
        argv=[]
        for arg in result[field]:
            marker='/tools/self_evolution/'
            if isinstance(arg,str) and arg.startswith('/') and marker in arg and Path(arg).is_file():
                origin,suffix=arg.split(marker,1)
                if origin not in captures:captures[origin]=snapshot(origin,cache,require_protocol=False)
                arg=str(captures[origin]/'tools/self_evolution'/suffix)
            argv.append(arg)
        result[field]=argv
    return result


def handoff_ready(process,workdir=None):
    service=(process or {}).get('attempt_service') or {}
    if service.get('protocol') != PROTOCOL:return False
    if workdir is not None and Path(service.get('directory','/missing')).resolve() != Path(workdir).resolve()/DIRECTORY:return False
    directory=Path(service.get('directory','/missing'))
    state=read(directory/'state.json',{})
    request=read(directory/'request.json')
    if not isinstance(request,dict) or digest(request)!=service.get('request_sha256'):return False
    matches=state.get('request_sha256') == service.get('request_sha256')
    if not matches and not request.get('spec',{}).get('integration_smoke'):
        # v1 initially passed a shallow job dict to render_job, which injected
        # only these two journal-derived env values into the in-memory request.
        # Recognize that exact old checksum without editing its process/files or
        # accepting an arbitrary mismatch; new executors keep the request intact.
        journal=read(directory.parent/'scheduler.json',{})
        if journal.get('run_id') and journal.get('deadline_epoch') is not None:
            legacy=deepcopy(request);env=legacy.get('spec',{}).get('job',{}).get('os_env_vars')
            if isinstance(env,dict):
                env.update(SELF_EVOLUTION_DEADLINE_EPOCH=str(journal['deadline_epoch']),
                           NAVIGATION_SCHEDULER_JOB_ID=journal['run_id'])
                matches=digest(legacy)==state.get('request_sha256')
    return (matches and state.get('process') == service.get('process')
            and state.get('status') in {'running','finished'}
            and (alive(state.get('process')) or state.get('status')=='finished'))


class RemoteAttempt:
    """Controller-side observer; attaching never creates a second cloud attempt."""
    def __init__(self,spec,workdir,deadline_epoch=None):
        self.spec=deepcopy(spec);self.workdir=Path(workdir).resolve();self.deadline=deadline_epoch
        self.directory=self.workdir/DIRECTORY;self.process=None;self.result=None;self.request=None

    @property
    def identity(self):
        state=read(self.directory/'state.json',{})
        request=self.request or read(self.directory/'request.json',{})
        return {**state.get('child_identity',{'kind':'mdak'}),'attempt_service':{
            'protocol':PROTOCOL,'directory':str(self.directory),'process':state.get('process'),
            'request_sha256':digest(request),'source':request.get('source'),'status':state.get('status','starting')}}

    def start(self):
        self.directory.mkdir(parents=True,exist_ok=True)
        with (self.directory/'launch.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX)
            request_file=self.directory/'request.json'
            if request_file.exists():
                self.request=read(request_file)
                if not isinstance(self.request,dict) or self.request.get('protocol')!=PROTOCOL:
                    raise ValueError('Unsupported saved cloud-attempt protocol')
                if self.request['original_spec_sha256']!=digest(self.spec):raise ValueError('Prepared attempt specification changed')
            else:
                root=self.workdir.parent.parent
                cache=root/'executor-revisions'
                source=snapshot(Path(__file__).resolve().parents[2],cache)
                self.request={'protocol':PROTOCOL,'nonce':uuid.uuid4().hex,'attempt_id':self.workdir.name,
                    'run_root':str(root) if self.workdir.parent.name=='attempts' else None,
                    'original_spec_sha256':digest(self.spec),'spec':pin_transfers(self.spec,source,cache),
                    'source':str(source),'deadline_epoch':self.deadline,'created_at':time.time()}
                _atomic_json(request_file,self.request)
            if (self.directory/'result.json').exists():return self
            state=read(self.directory/'state.json',{})
            if alive(state.get('process')) or alive(read(self.directory/'launch.json',{}).get('process')):return self
            launches=read(self.directory/'launches.json',[])
            if len(launches)>=3:
                self.result={'outcome':'external_blocked','failure':{'code':'ATTEMPT_SERVICE_LOST',
                    'message':'Pinned executor repeatedly exited; reconcile the original cloud job','retryable':False},
                    'release':{'scheduler_released':False}}
                return self
            env={**os.environ,'PYTHONPATH':self.request['source'],'PYTHONDONTWRITEBYTECODE':'1'}
            with (self.directory/'runner.log').open('ab') as log:
                self.process=subprocess.Popen([sys.executable,'-m','tools.self_evolution.attempt_service',
                    '--attempt',str(self.workdir),'--nonce',self.request['nonce']],cwd=self.request['source'],
                    env=env,stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True)
            launch={'process':identity(self.process.pid),'at':time.time(),'source':self.request['source']}
            _atomic_json(self.directory/'launch.json',launch);_atomic_json(self.directory/'launches.json',[*launches,launch])
        return self

    def poll(self):
        if self.result is not None:return self.result
        if self.process:self.process.poll()  # Reap a child started by this Controller.
        state=read(self.directory/'state.json',{})
        if alive(state.get('process')) or alive(read(self.directory/'launch.json',{}).get('process')):return None
        result=read(self.directory/'result.json')
        if result is not None:
            self.result=result;return result
        if (self.directory/'result.json').exists():
            self.result={'outcome':'external_blocked','failure':{'code':'INVALID_ATTEMPT_SERVICE_RESULT',
                'message':'Saved executor result is unreadable; preserve and reconcile the original attempt','retryable':False},
                'release':{'scheduler_released':False}}
            return self.result
        self.start()  # Same pinned executor and journal, bounded local restart.
        return self.result

    def cancel(self,reason='operator'):
        self.directory.mkdir(parents=True,exist_ok=True)
        if not (self.directory/'cancel.json').exists():_atomic_json(self.directory/'cancel.json',{'reason':reason,'at':time.time()})
        return self.poll()


def requested_stop(request,directory):
    cancellation=read(directory/'cancel.json')
    if cancellation:return cancellation['reason']
    if request.get('deadline_epoch') is not None and time.time()>=request['deadline_epoch']:return 'deadline'
    if not request.get('run_root'):return None
    try:
        db=sqlite3.connect(f"file:{request['run_root']}/state.sqlite?mode=ro",uri=True,timeout=.1)
        try:meta={key:json.loads(value) for key,value in db.execute("SELECT key,value FROM meta WHERE key IN ('status','task_cancel_requests')")}
        finally:db.close()
    except (sqlite3.Error,ValueError):return None  # Deadline and local cancel stay independently enforceable.
    if meta.get('status') in {'stopped','finished','cancelled'}:return 'run_'+meta['status']
    return meta.get('task_cancel_requests',{}).get(request['attempt_id'].rsplit('-',1)[0])


def run_attempt(workdir,nonce):
    workdir=Path(workdir).resolve();directory=workdir/DIRECTORY
    request=read(directory/'request.json')
    if not request or request.get('protocol')!=PROTOCOL or request.get('nonce')!=nonce:raise ValueError('Attempt identity differs')
    with (directory/'owner.lock').open('a') as lock:
        try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:return 0
        if (directory/'result.json').exists():return 0
        from .scheduler import MdAkExecution
        from .smoke import SmokeExecution
        request_sha=digest(request)
        spec=deepcopy(request['spec']);factory=SmokeExecution if spec.get('integration_smoke',{}).get('enabled') else MdAkExecution
        stop=[None]
        signal.signal(signal.SIGTERM,lambda *_:stop.__setitem__(0,'attempt_service_signal'))
        signal.signal(signal.SIGINT,lambda *_:stop.__setitem__(0,'attempt_service_signal'))
        process=identity(os.getpid());stamp=0;last_child=None
        reason=requested_stop(request,directory)
        journal=read(workdir/('body/scheduler.json' if spec.get('integration_smoke') else 'scheduler.json'),{})
        if reason and not journal.get('job_id') and journal.get('state') not in {'SUBMITTING'} and not (workdir/'body-result.json').exists():
            result={'outcome':'cancelled','failure':{'code':'CANCELLED_BEFORE_SUBMISSION','message':reason,'retryable':False},
                'release':{'execution_not_started':True,'scheduler_released':True}}
            _atomic_json(directory/'result.json',result)
            _atomic_json(directory/'state.json',{'protocol':PROTOCOL,'status':'finished','process':process,
                'child_identity':{'kind':'mdak'},'request_sha256':request_sha,'updated_at':time.time()})
            return 0
        options={'stop_before_review':reason} if factory is SmokeExecution else {}
        executor=factory(spec,workdir,request.get('deadline_epoch'),**options).start()
        while True:
            reason=stop[0] or requested_stop(request,directory)
            result=executor.cancel(reason) if reason else executor.poll()
            child=executor.identity
            if result is not None:
                result={**result,'execution_service':{'protocol':PROTOCOL,'source':request['source'],
                    'request_sha256':request_sha,'process':process,'finished_at':time.time()}}
                _atomic_json(directory/'result.json',result)
            if result is not None or child!=last_child or time.time()-stamp>=1:
                _atomic_json(directory/'state.json',{'protocol':PROTOCOL,'status':'finished' if result is not None else 'running',
                    'process':process,'child_identity':child,'request_sha256':request_sha,'updated_at':time.time()})
                stamp=time.time();last_child=child
            if result is not None:return 0
            time.sleep(.1)


def main():
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--attempt',required=True);parser.add_argument('--nonce',required=True)
    args=parser.parse_args();return run_attempt(args.attempt,args.nonce)


if __name__=='__main__':raise SystemExit(main())
