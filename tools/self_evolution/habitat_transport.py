"""File-only NAS handoff through a developer SSH host; never runs simulation."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import shlex
import subprocess
import tarfile
import time


def _ssh_state_dir():
    """Short private socket/lock paths, isolated by the invoking Unix user."""
    directory = Path('/tmp') / ('clawspine-ssh-' + str(os.getuid()))
    directory.mkdir(mode=0o700, exist_ok=True)
    if directory.is_symlink() or not directory.is_dir() or directory.stat().st_uid != os.getuid():
        raise ValueError('SSH transport state must be a user-owned ordinary directory')
    directory.chmod(0o700)
    return directory


def _ssh_control(host):
    name = hashlib.sha256(host.encode()).hexdigest()[:20]
    return _ssh_state_dir() / (name + '.sock')


def _ssh_options(host):
    return ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
            '-o', 'ControlMaster=auto', '-o', 'ControlPersist=60',
            '-o', 'ControlPath=' + str(_ssh_control(host))]


@contextmanager
def _host_transfer(host, *, wait_seconds=45):
    """Four cross-process transfers per alias; OS exit releases every slot.

    Nonblocking flock plus short waits keeps CLI cancellation responsive. No
    credentials or resolved addresses enter lock names, and no daemon is added.
    """
    directory = _ssh_state_dir()
    name = hashlib.sha256(host.encode()).hexdigest()[:20]
    end = time.monotonic() + wait_seconds
    acquired = None
    while acquired is None:
        for slot in range(4):
            descriptor = os.open(directory / f'{name}-{slot}.lock',
                                 os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
            try:
                if os.fstat(descriptor).st_uid != os.getuid():
                    raise ValueError('SSH transfer lock has another owner')
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                acquired = descriptor
                break
            except BlockingIOError:
                os.close(descriptor)
            except BaseException:
                os.close(descriptor)
                raise
        if acquired is None:
            if time.monotonic() >= end:
                raise TimeoutError('SSH host transfer slots are busy')
            time.sleep(min(.05, max(0, end - time.monotonic())))
    try:
        yield
    finally:
        fcntl.flock(acquired, fcntl.LOCK_UN)
        os.close(acquired)


def _transport_event(host, attempt, event):
    """Keep failed connection facts beside the CLI attempt, without payloads."""
    result_file = os.environ.get('SELF_EVOLUTION_RESULT_FILE')
    if not result_file:
        return
    path = Path(result_file).resolve().parent / 'transport-attempts.jsonl'
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('a') as stream:
        stream.write(json.dumps({'at': time.time(), 'host': host, 'attempt': attempt, **event}) + '\n')


def _handshake_closed(result):
    # No command has run before key exchange completes. Do not retry an
    # arbitrary exit, authentication denial or a lost connection after output.
    message = result.stderr.decode(errors='replace')
    return (result.returncode == 255 and not result.stdout
            and any(marker in message for marker in ('kex_exchange_identification:', 'ssh_exchange_identification:'))
            and any(marker in message.lower() for marker in ('connection closed', 'connection reset')))


def verify_publication(directory):
    """Consumer readback of an immutable candidate publication."""
    directory = Path(directory)
    receipt = json.loads((directory / 'publication.json').read_text())
    rows = []
    for name, expected in receipt['files'].items():
        relative = Path(name)
        if relative.is_absolute() or '..' in relative.parts:
            raise ValueError('invalid publication member')
        path = directory / relative
        if any(p.is_symlink() for p in [path, *path.parents]):
            raise ValueError('publication contains symlink: ' + name)
        data = path.read_bytes()
        actual = hashlib.sha256(data).hexdigest()
        if actual != expected:
            raise ValueError('publication file integrity mismatch: ' + name)
        rows.append({'path': name, 'sha256': actual, 'bytes': len(data)})
    return {'publication': str(directory), 'files': rows, 'verified': True}


def remote(host, code, *, payload=None):
    with _host_transfer(host):
        for attempt in range(1, 4):
            result = subprocess.run(
                ['ssh', *_ssh_options(host), host, 'python -c ' + shlex.quote(code)],
                input=payload, capture_output=True, timeout=90, check=False)
            retry = _handshake_closed(result) and attempt < 3
            _transport_event(host, attempt, {'exitcode': result.returncode, 'retrying': retry,
                'error_code': 'SSH_HANDSHAKE_CLOSED' if _handshake_closed(result)
                              else 'SSH_COMMAND_FAILED' if result.returncode else None,
                'stdout_bytes': len(result.stdout), 'stderr_bytes': len(result.stderr)})
            if not retry:
                break
            time.sleep(attempt)  # Bounded reconnect; never a new scheduler submission.
    if result.returncode:
        raise RuntimeError('Remote file handoff failed: ' + result.stderr.decode(errors='replace')[-2000:])
    return result.stdout


def publish(batch_path, artifact, remote_dir, host="dev_H100"):
    batch = json.loads(Path(batch_path).read_text())
    target = Path(remote_dir)
    if not target.is_absolute() or not str(target).startswith("/data/nas_ray/"):
        raise ValueError("remote-dir must be an absolute NAS path")
    artifact = Path(artifact).resolve()
    if not artifact.is_dir():
        raise ValueError("candidate artifact must be a directory")
    config = batch["config"]
    runtime = Path(config["runtime_index"])
    index = runtime.read_bytes()
    config.update(artifact=str(target / "candidate"), workdir=str(target / "output"),
                  runtime_index=str(target / "runtime-index.json"))
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w") as archive:
        for path in sorted(artifact.rglob("*")):
            if path.is_symlink():
                raise ValueError("candidate handoff requires self-contained ordinary files")
            if path.is_file():
                archive.add(path, arcname="candidate/" + str(path.relative_to(artifact)), recursive=False)
        for name, data in [("runtime-index.json", index),
                           ("batch.json", (json.dumps(batch, indent=2) + "\n").encode())]:
            member = tarfile.TarInfo(name)
            member.size = len(data)
            member.mode = 0o600
            archive.addfile(member, io.BytesIO(data))
    payload = stream.getvalue()
    digest = hashlib.sha256(payload).hexdigest()
    code = f'''
import io, pathlib, tarfile, hashlib, sys, os, json, tempfile, shutil
os.umask(0o077)
foundation={batch.get('runtime_foundation')!r}
if foundation:
 runtime=json.loads((pathlib.Path(foundation)/'runtime.json').read_text())
 required=[str(pathlib.Path(foundation)/'source.tar.gz'),str(pathlib.Path(foundation)/'bootstrap.py')]
 required += [runtime[k] for k in ['memory_base','accepted_overlay','memory_deps'] if runtime.get(k)]
 required += runtime.get('habitat_packages',[])
 required += [part for k,v in runtime.get('env',{{}}).items() if isinstance(v,str) and k!='HABITAT_RUNTIME' for part in v.split(':') if part.startswith('/data/nas_ray/')]
 for name in required:
  assert pathlib.Path(name).exists(), 'RUNTIME_DEPENDENCY_MISSING: '+name
p=pathlib.Path({str(target)!r}); data=sys.stdin.buffer.read()
assert hashlib.sha256(data).hexdigest()=={digest!r}
receipt=p/'publication.json'
expected={{}}
with tarfile.open(fileobj=io.BytesIO(data),mode='r:') as t:
 for m in t.getmembers():
  assert not m.name.startswith('/') and '..' not in pathlib.PurePosixPath(m.name).parts
  assert m.isfile()
  expected[m.name]=hashlib.sha256(t.extractfile(m).read()).hexdigest()
if receipt.exists():
 assert json.loads(receipt.read_text())['sha256']=={digest!r}, 'immutable publication changed'
else:
 p.parent.mkdir(parents=True,exist_ok=True)
 staging=pathlib.Path(tempfile.mkdtemp(prefix='.candidate-',dir=p.parent))
 try:
  with tarfile.open(fileobj=io.BytesIO(data),mode='r:') as t:
   t.extractall(staging)
  for name,sha in expected.items():
   f=staging/name
   assert f.is_file() and hashlib.sha256(f.read_bytes()).hexdigest()==sha, 'staged publication mismatch: '+name
   with f.open('rb') as stream: os.fsync(stream.fileno())
  (staging/'publication.json').write_text(json.dumps({{'sha256':{digest!r},'bytes':len(data),'files':expected}}))
  with (staging/'publication.json').open('rb') as stream: os.fsync(stream.fileno())
  staging.rename(p)
 finally:
  if staging.exists(): shutil.rmtree(staging)
for name,sha in expected.items():
 f=p/name
 assert not any(q.is_symlink() for q in [f,*f.parents]), 'publication contains symlink: '+name
 assert f.is_file() and hashlib.sha256(f.read_bytes()).hexdigest()==sha, 'publication file integrity mismatch: '+name
if not receipt.exists():
 receipt.write_text(json.dumps({{'sha256':{digest!r},'bytes':len(data),'files':expected}}))
print(receipt)
'''
    remote(host, code, payload=payload)
    return {"remote_dir": str(target), "sha256": digest, "bytes": len(payload)}


def rewrite_paths(value, remote_output, local_output, available):
    if isinstance(value, list):
        return [rewrite_paths(v, remote_output, local_output, available) for v in value]
    if isinstance(value, dict):
        return {k: rewrite_paths(v, remote_output, local_output, available) for k, v in value.items()}
    if isinstance(value, str) and value.startswith(remote_output + "/"):
        target = local_output / value[len(remote_output) + 1:]
        # Retained remote evidence must not become a nonexistent local path.
        return str(target) if target in available else value
    if isinstance(value, str) and value.startswith("/tmp/"):
        matches = [p for p in available if value.endswith("/" + p.name)]
        if len(matches) == 1:
            return str(matches[0])
        # Retained episode paths commonly preserve two or more trailing parts.
        for count in range(2, min(8, len(Path(value).parts))):
            suffix = "/".join(Path(value).parts[-count:])
            matches = [p for p in available if str(p).endswith("/" + suffix)]
            if len(matches) == 1:
                return str(matches[0])
    return value


def progress(remote_output, result_file, host="dev_H100"):
    """Read a compact atomic batch receipt; never copy images or release a job."""
    code = f'''import json,pathlib,sys
p=pathlib.Path({str(remote_output)!r})/'batch-result.json'
if not p.is_file():
 print(json.dumps({{'available':False}}));sys.exit(0)
x=json.loads(p.read_text())
y={{k:x[k] for k in ('evaluations','usage','infra') if k in x}}
y['episodes']=[{{k:e[k] for k in ('outcome','elapsed_seconds','episode_dir','task_id') if k in e}} for e in x.get('episodes',[])]
print(json.dumps(y,separators=(',',':')))
'''
    value = json.loads(remote(host,code))
    target=Path(result_file);target.parent.mkdir(parents=True,exist_ok=True)
    tmp=target.with_suffix('.tmp');tmp.write_text(json.dumps(value));os.replace(tmp,target)
    return {'available':value.get('available',True),'episodes':len(value.get('episodes',[]))}


def collect(remote_output, result_file, host="dev_H100", *, image_budget_mib=0):
    """Collect bounded metadata first; bulky visual evidence remains on NAS.

    Optional images are an explicit bounded subset, recorded in the inventory.
    Collection never deletes remote files or changes native measurements.
    """
    if type(image_budget_mib) is not int or not 0 <= image_budget_mib <= 64:
        raise ValueError('image budget must be an integer from 0 to 64 MiB')
    target = Path(result_file).resolve()
    local_output = target.parent / "remote-output"
    code = f'''
import pathlib,tarfile,sys,json,io,hashlib
p=pathlib.Path({str(remote_output)!r})
assert p.is_dir(), 'remote output absent'
def bounded_file(f,size):
 with f.open('rb') as stream:data=stream.read(size+1)
 assert len(data)==size, 'selected output changed during collection'
 return data
files=[]
for f in p.rglob('*'):
 if not f.is_file() or f.is_symlink():continue
 rel=f.relative_to(p)
 if any(x in {{'credentials','auth','provider-store','node_modules','.cache'}} for x in rel.parts):continue
 if f.name in {{'auth.json','credentials.json','providers.json','settings.json'}}:continue
 if f.suffix.lower() not in {{'.json','.jsonl','.png','.jpg','.jpeg','.log','.txt','.md'}}:continue
 files.append((str(rel),f,f.stat().st_size))
 assert len(files)<=50000, 'output inventory exceeds50000files'
source=next((name for name in ('batch-result.json','result.json') if (p/name).is_file()),None)
assert source, 'remote output has no structured batch result'
metadata_limit=64*1024*1024; image_limit={image_budget_mib}*1024*1024
selected=[];inventory=[];metadata_bytes=0;image_bytes=0
# Preserve current public actor capture before bulky duplicate native receipts.
# These are existing files only; transport does not inspect private route fields.
capture_names={{'native-follow.private.json','generation-wire.private.json'}}
def priority(row):
 name,f,size=row
 return (0 if name==source else 1 if f.name in capture_names else 2 if f.name in {{'native-execution.json','deployment-bindings.json','candidate-consumer-readback.json','foundation-consumer-readback.json'}} else 3 if f.suffix.lower() in {{'.json','.jsonl'}} else 4,name)
for name,f,size in sorted(files,key=priority):
 image=f.suffix.lower() in {{'.png','.jpg','.jpeg'}}
 reason=None
 if name==source:assert size<=16*1024*1024, 'result file exceeds 16 MiB'
 if image:
  if size>image_limit-image_bytes:reason='image_budget_remote_retained'
  else:image_bytes+=size
 else:
  if size>16*1024*1024 or size>metadata_limit-metadata_bytes:reason='metadata_budget_remote_retained'
  else:metadata_bytes+=size
 if name==source:assert reason is None, 'primary receipt exceeds metadata budget'
 row={{'relative_path':name,'remote_path':str(f),'bytes':size,'copied':reason is None}}
 if reason:row['reason']=reason
 else:selected.append((name,f,size));row['sha256']=hashlib.sha256(bounded_file(f,size)).hexdigest()
 inventory.append(row)
manifest={{'schema':'bounded_metadata_collection_v1','remote_output':str(p),'primary_receipt':source,
 'metadata_limit_bytes':metadata_limit,'image_limit_bytes':image_limit,'metadata_bytes':metadata_bytes,
 'image_bytes':image_bytes,'remote_files_deleted':False,'files':inventory}}
encoded=json.dumps(manifest,separators=(',',':')).encode()
assert len(encoded)<=16*1024*1024, 'collection inventory exceeds16MiB'
with tarfile.open(fileobj=sys.stdout.buffer,mode='w|gz') as t:
 for name,f,size in selected:
  assert f.stat().st_size==size, 'selected output changed during collection'
  content=bounded_file(f,size);member=tarfile.TarInfo(name);member.size=size;member.mode=0o600
  t.addfile(member,io.BytesIO(content))
 m=tarfile.TarInfo('collection-inventory.json');m.size=len(encoded);m.mode=0o600
 t.addfile(m,io.BytesIO(encoded))
'''
    data = remote(host, code)
    # Remote selection caps raw members at64MiB metadata+64MiB optional images
    # plus16MiB inventory; enforce that bound again before local extraction.
    if len(data) > 145 * 1024 * 1024:raise ValueError('collection archive exceeds145MiB')
    local_output.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        total = 0
        for member in archive:
            if not member.isfile() or member.name.startswith('/') or '..' in Path(member.name).parts:
                raise ValueError('collection archive has unsafe members')
            total += member.size
            if total > 144 * 1024 * 1024:raise ValueError('collection members exceed144MiB')
            archive.extract(member, local_output, filter="data")
    available = [p for p in local_output.rglob("*") if p.is_file()]
    inventory_path = local_output / 'collection-inventory.json'
    inventory = json.loads(inventory_path.read_text())
    for row in inventory['files']:
        if row['copied']:
            relative = Path(row['relative_path'])
            if relative.is_absolute() or '..' in relative.parts:raise ValueError('unsafe inventory evidence path')
            saved = local_output / relative
            if not saved.is_file() or hashlib.sha256(saved.read_bytes()).hexdigest() != row['sha256']:
                raise ValueError('collected evidence hash differs from remote inventory')
    for path in available:
        if path.suffix == ".json" and path != inventory_path:
            try:
                value = json.loads(path.read_text())
            except (ValueError, UnicodeError):
                continue
            path.write_text(json.dumps(rewrite_paths(value, str(remote_output), local_output, available),
                                       ensure_ascii=False, indent=2) + "\n")
    source = local_output / inventory['primary_receipt']
    target.write_bytes(source.read_bytes())
    return {"result_file": str(target), "local_output": str(local_output), "files": len(available),
            'inventory':str(inventory_path),'remote_retained_files':sum(not row['copied'] for row in inventory['files'])}


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="dev_H100")
    sub = parser.add_subparsers(dest="mode", required=True)
    p = sub.add_parser("publish")
    p.add_argument("--host", default=argparse.SUPPRESS)
    for flag in ("batch", "artifact", "remote-dir"):
        p.add_argument("--" + flag, required=True)
    p = sub.add_parser("collect")
    p.add_argument("--host", default=argparse.SUPPRESS)
    for flag in ("remote-output", "result-file"):
        p.add_argument("--" + flag, required=True)
    p.add_argument('--image-budget-mib', type=int, default=0)
    p = sub.add_parser('progress')
    p.add_argument('--host',default=argparse.SUPPRESS)
    p.add_argument('--remote-output',required=True);p.add_argument('--result-file',required=True)
    return parser.parse_args(argv)


def main():
    args = parse_args()
    if args.mode == "publish":
        result = publish(args.batch, args.artifact, args.remote_dir, args.host)
    elif args.mode == 'progress':
        result = progress(args.remote_output,args.result_file,args.host)
    else:
        result = collect(args.remote_output, args.result_file, args.host, image_budget_mib=args.image_budget_mib)
    print(json.dumps(result))


if __name__ == "__main__":
    main()
