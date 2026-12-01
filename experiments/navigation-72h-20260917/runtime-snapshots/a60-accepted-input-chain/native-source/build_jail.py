"""Build an empty per-worker jail with a small explicitly copied runtime.
Only run inside the scheduled worker. Private dataset paths are never inputs.
"""
import json,os,re,shutil,stat,subprocess
from pathlib import Path

def copy_executable(jail,source,destination):
 source=Path(source).resolve(strict=True);target=jail/str(destination).lstrip('/');target.parent.mkdir(parents=True,exist_ok=True);
 if source!=target.resolve():shutil.copy2(source,target)
 result=subprocess.run(['ldd',str(source)],capture_output=True,text=True,check=False,env={k:v for k,v in os.environ.items()if k!='LD_LIBRARY_PATH'})
 out=result.stdout
 if 'not found' in out:raise RuntimeError('RUNTIME_LIBRARY_MISSING:'+source.name)
 for lib in re.findall(r'(/[^\s()]+)',out):
  p=Path(lib)
  if not p.is_file():continue
  t=jail/lib.lstrip('/');t.parent.mkdir(parents=True,exist_ok=True);shutil.copy2(p.resolve(),t)
 return target

def _build(jail,node,uid=61001):
 jail=Path(jail);jail.mkdir(mode=0o755,parents=False,exist_ok=False)
 copy_executable(jail,node,'/bin/node')
 for command in ['sh','bash','env','ls','cat','pwd','mkdir','rm','cp','mv','touch','stat','find','uname','readlink','dirname']:
  source=shutil.which(command)
  if source:copy_executable(jail,source,'/bin/'+command)
 (jail/'usr').mkdir(exist_ok=True);(jail/'usr/bin').symlink_to('/bin')
 for d in ['workspace','tmp','dsh-home']:
  p=jail/d;p.mkdir(mode=0o700);os.chown(p,uid,uid)
 (jail/'etc').mkdir()
 for filename in ['resolv.conf','hosts','nsswitch.conf']:
  source=Path('/etc')/filename
  if source.exists():shutil.copy2(source,jail/'etc'/filename)
 (jail/'etc/passwd').write_text(f'navactor:x:{uid}:{uid}:Navigation actor:/dsh-home:/bin/bash\n')
 (jail/'etc/group').write_text(f'navactor:x:{uid}:\n')
 (jail/'dev').mkdir()
 for name,minor in [('null',3),('zero',5),('random',8),('urandom',9)]:
  target=jail/'dev'/name
  try:os.mknod(target,stat.S_IFCHR|0o666,os.makedev(1,minor))
  except PermissionError as e:raise RuntimeError('JAIL_DEVICE_CREATION_DENIED_CAP_MKNOD_REQUIRED:'+name)from e
  # Do not let an inherited 077 umask make /dev/null unusable by the actor.
  os.chmod(target,0o666)
 return jail


def build(jail,node,uid=61001):
 previous=os.umask(0o022)
 try:return _build(jail,node,uid)
 finally:os.umask(previous)
