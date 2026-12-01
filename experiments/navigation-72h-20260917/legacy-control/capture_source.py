#!/usr/bin/env python3
"""Capture a private, independent experiment checkout without modifying source."""
from pathlib import Path
import hashlib, json, os, shutil, subprocess, tarfile, datetime

ROOT = Path(__file__).resolve().parents[1]
SOURCE = Path('/home/user/develop/ClawSpineDev/ClawSpine')
TARGET = ROOT / 'src/ClawSpine'
CAPTURE = ROOT / 'capture'

def git(*args):
    return subprocess.check_output(['git', *args], cwd=SOURCE)

def digest(data):
    return hashlib.sha256(data).hexdigest()

def main():
    if TARGET.exists():
        raise SystemExit('Refusing to overwrite existing experiment checkout')
    sha = git('rev-parse', 'HEAD').decode().strip()
    paths = sorted(set(filter(None, git('ls-files', '--cached', '--others', '--exclude-standard', '-z').decode().split('\0'))))
    rows = []
    TARGET.mkdir()
    subprocess.run(['git','init','-q',str(TARGET)], check=True)
    subprocess.run(['git','-C',str(TARGET),'fetch','--quiet','--depth=1',str(SOURCE),sha], check=True)
    subprocess.run(['git','-C',str(TARGET),'checkout','--quiet','--detach',sha], check=True,
                   env={**os.environ,'GIT_LFS_SKIP_SMUDGE':'1'})
    # Snapshot the current bytes, including staged/unstaged and untracked files.
    for name in paths:
        src, dst = SOURCE/name, TARGET/name
        if not src.exists() and not src.is_symlink():
            if dst.exists() or dst.is_symlink(): dst.unlink()
            rows.append({'path':name, 'kind':'deleted'})
            continue
        if src.is_dir() and not src.is_symlink():
            raise RuntimeError(f'Unexpected nested repository: {name}')
        dst.parent.mkdir(parents=True, exist_ok=True)
        if dst.is_symlink() or dst.exists(): dst.unlink()
        if src.is_symlink():
            link = os.readlink(src)
            resolved = (dst.parent/link).resolve()
            if not resolved.is_relative_to(TARGET.resolve()):
                raise RuntimeError(f'External writable symlink is not permitted: {name}')
            dst.symlink_to(link)
            rows.append({'path':name, 'kind':'symlink','target':link})
        else:
            before=src.stat()
            data=src.read_bytes()
            after=src.stat()
            if (before.st_mtime_ns,before.st_size)!=(after.st_mtime_ns,after.st_size):
                raise RuntimeError(f'Source changed during capture: {name}')
            dst.write_bytes(data); dst.chmod(before.st_mode & 0o777)
            rows.append({'path':name,'kind':'file','bytes':len(data),'sha256':digest(data)})
    patch=git('diff','--binary','HEAD')
    (CAPTURE/'working-tree.patch').write_bytes(patch)
    (CAPTURE/'source-status.txt').write_bytes(git('status','--porcelain=v1'))
    manifest={'schema':'clawspine.sealed-snapshot.v1','source_kind':'sealed-snapshot',
      'base_commit':sha,'patch_sha256':digest(patch),'captured_at':datetime.datetime.now(datetime.timezone.utc).isoformat(),
      'source_root':str(SOURCE),'experiment_checkout':str(TARGET),'files':rows,
      'independence':{'shallow_fetch':True,'alternates':False,'hardlinks':False,'shared_writable_dependencies':False}}
    # Archive exact captured bytes, not a later view of the original checkout.
    archive=CAPTURE/'foundation.tar.gz'
    with tarfile.open(archive,'w:gz') as tf:
        for row in rows:
            if row['kind']!='deleted': tf.add(TARGET/row['path'],arcname=row['path'],recursive=False)
    manifest['archive_sha256']=digest(archive.read_bytes())
    (CAPTURE/'source-manifest.json').write_text(json.dumps(manifest,ensure_ascii=False,indent=2)+'\n')
    assert not (TARGET/'.git/objects/info/alternates').exists()
    regular=[r for r in rows if r['kind']=='file']
    assert all(os.stat(SOURCE/r['path']).st_ino!=os.stat(TARGET/r['path']).st_ino for r in regular)
    print(json.dumps({'base_commit':sha,'files':len(rows),'archive_sha256':manifest['archive_sha256'],
      'archive_bytes':archive.stat().st_size,'target':str(TARGET)},ensure_ascii=False))

if __name__=='__main__': main()
