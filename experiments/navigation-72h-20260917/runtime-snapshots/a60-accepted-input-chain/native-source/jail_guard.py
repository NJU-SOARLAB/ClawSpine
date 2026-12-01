"""Fail-closed filesystem jail plus unprivileged UID for native DSH children.

The parent builds a fresh, explicit public runtime root. There is no NAS mount,
/proc mount, private task file or evaluator socket inside that root. UID change,
empty groups and no_new_privs prevent chroot escape through privileged tools.
"""
import argparse,ctypes,json,os,resource
from pathlib import Path

def main():
 p=argparse.ArgumentParser();p.add_argument('--policy',required=True);p.add_argument('command',nargs=argparse.REMAINDER);a=p.parse_args()
 policy=json.loads(Path(a.policy).read_text());root=Path(policy['jail']).resolve(strict=True)
 if not root.name.startswith('jail-') or len(root.parts)<4:raise RuntimeError('DEDICATED_JAIL_REQUIRED')
 uid,gid=policy['uid'],policy['gid']
 if uid<10000 or gid<10000:raise RuntimeError('DEDICATED_UNPRIVILEGED_ID_REQUIRED')
 cmd=a.command[1:]if a.command[:1]==['--']else a.command
 if not cmd or not cmd[0].startswith('/'):raise RuntimeError('ABSOLUTE_JAIL_EXECUTABLE_REQUIRED')
 # No inherited filesystem handle can retain access outside chroot.
 os.closerange(3,min(resource.getrlimit(resource.RLIMIT_NOFILE)[0],1048576))
 os.chroot(root);os.chdir(policy.get('cwd','/workspace'))
 os.setgroups([]);os.setresgid(gid,gid,gid);os.setresuid(uid,uid,uid)
 libc=ctypes.CDLL(None,use_errno=True)
 if libc.prctl(38,1,0,0,0):raise OSError(ctypes.get_errno(),'NO_NEW_PRIVS_FAILED')
 # Explicitly clear all permitted/effective/inheritable capabilities.
 class Header(ctypes.Structure):_fields_=[('version',ctypes.c_uint32),('pid',ctypes.c_int)]
 class Cap(ctypes.Structure):_fields_=[('effective',ctypes.c_uint32),('permitted',ctypes.c_uint32),('inheritable',ctypes.c_uint32)]
 header=Header(0x20080522,0);caps=(Cap*2)()
 if libc.capset(ctypes.byref(header),ctypes.byref(caps)):raise OSError(ctypes.get_errno(),'DROP_CAPABILITIES_FAILED')
 os.umask(0o077)
 if policy.get('receipt'):
  Path(policy['receipt']).write_text(json.dumps(dict(uid=os.getuid(),gid=os.getgid(),no_new_privs=True,capabilities='none',filesystem_boundary='chroot-public-runtime-only'))+'\n')
 # No scheduler/NAS/key/path variables are inherited into native DSH children.
 env={'PATH':'/bin:/usr/bin','HOME':'/dsh-home','DSH_HOME':'/dsh-home',
      'DSH_TELEMETRY_MODE':'OFF','DSH_PERMISSION_MODE':'workspace-write',
      'TMPDIR':'/tmp','LANG':'C.UTF-8','NODE_OPTIONS':'--no-warnings'}
 for key,value in policy.get('environment',{}).items():
  if key not in {'DSH_HOME','DSH_PERMISSION_MODE','DSH_TELEMETRY_MODE','TERM','NO_COLOR','NAVIGATION_GATEWAY_TOKEN'}:
   raise RuntimeError('UNAPPROVED_ACTOR_ENVIRONMENT_KEY')
  env[key]=str(value)
 os.execvpe(cmd[0],cmd,env)
if __name__=='__main__':main()
