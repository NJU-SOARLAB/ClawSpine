"""Short host Unix-socket aliases while durable private evidence stays on NAS.

No bind mount, changed actor path, socket limit increase, or shared writable alias.
"""
import argparse,json,os,stat,tempfile
from pathlib import Path

LIMIT=108
def need(ok,code):
 if not ok:raise ValueError(code)
def paths(root):
 return {'body_socket':str(root/'jail-trial/bridge/body.sock'),
         'memory_socket':str(root/'jail-trial/bridge/memory.sock'),
         'admin_socket':str(root/'admin.sock')}
def create(root,alias_parent='/tmp'):
 root=Path(root)
 need(root.is_absolute() and root.is_dir() and not root.is_symlink(),'SOCKET_ROOT_INVALID')
 root=root.resolve();direct=paths(root)
 if all(len(p.encode())<LIMIT for p in direct.values()):return direct
 metadata=root/'socket-alias.private.json';need(not metadata.exists(),'SOCKET_ALIAS_ALREADY_CREATED')
 parent=Path(alias_parent).resolve();need(parent.is_dir(),'SOCKET_ALIAS_PARENT')
 alias=Path(tempfile.mkdtemp(prefix='n72-sock-',dir=parent));os.chmod(alias,0o700)
 link=alias/'r'
 try:
  link.symlink_to(root,target_is_directory=True);short=paths(link)
  need(all(len(p.encode())<LIMIT for p in short.values()),'SOCKET_ALIAS_TOO_LONG')
  record={'root':str(root),'alias_directory':str(alias),'link':str(link),'owner_uid':os.getuid(),'paths':short}
  with metadata.open('x') as f:os.fchmod(f.fileno(),0o600);json.dump(record,f);f.flush();os.fsync(f.fileno())
  return short
 except BaseException:
  if link.is_symlink():link.unlink()
  alias.rmdir();raise

def cleanup(root):
 root=Path(root);metadata=root/'socket-alias.private.json'
 if not metadata.exists():return False
 need(not metadata.is_symlink(),'SOCKET_ALIAS_METADATA_SYMLINK');record=json.loads(metadata.read_text());root=root.resolve()
 need(record['root']==str(root) and record['owner_uid']==os.getuid(),'SOCKET_ALIAS_OWNER')
 alias=Path(record['alias_directory']);link=Path(record['link'])
 need(alias.is_absolute() and alias.name.startswith('n72-sock-') and link==alias/'r','SOCKET_ALIAS_LOCATION')
 if not alias.exists():return False
 st=alias.lstat();need(stat.S_ISDIR(st.st_mode) and stat.S_IMODE(st.st_mode)==0o700 and st.st_uid==os.getuid(),'SOCKET_ALIAS_PRIVATE_DIRECTORY')
 need(list(alias.iterdir())==[link] and link.is_symlink() and link.resolve()==root,'SOCKET_ALIAS_TARGET_CHANGED')
 link.unlink();alias.rmdir();return True

if __name__=='__main__':
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('--cleanup',type=Path,required=True);a=p.parse_args();cleanup(a.cleanup)
