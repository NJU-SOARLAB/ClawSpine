"""Build native jail and private service inputs; executed only in md-ak worker."""
import hashlib,json,math,os,posixpath,shutil,sys,tarfile
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))
from build_jail import build,copy_executable

def unpack(archive,destination):
 destination.mkdir(parents=True,exist_ok=True)
 with tarfile.open(archive)as t:
  for m in t.getmembers():
   n=posixpath.normpath(m.name)
   if n.startswith('/')or n=='..'or n.startswith('../')or not(m.isfile()or m.isdir()or m.issym()or m.islnk()):raise RuntimeError('UNSAFE_PUBLIC_ARCHIVE')
   if m.issym()or m.islnk():
    target=posixpath.normpath(posixpath.join(posixpath.dirname(n)if m.issym()else '',m.linkname))
    if m.linkname.startswith('/')or target=='..'or target.startswith('../'):raise RuntimeError('PUBLIC_LINK_ESCAPE')
  t.extractall(destination)
 for p in destination.rglob('*'):
  if not p.is_symlink():os.chmod(p,0o755 if p.is_dir()or p.stat().st_mode&0o111 else 0o644)
 os.chmod(destination,0o755)

def main():
 model,instance=sys.argv[1:];assert model in ['qwen3.8-flash','deepseek-v4.1-flash'];assert os.environ.get('NAVIGATION_SCHEDULER_JOB_ID')
 root=Path(instance);root.mkdir(mode=0o700,parents=True,exist_ok=False)
 jail=build(root/('jail-'+model.replace('.','_')),os.environ['PUBLIC_NODE']);uid=61001
 (jail/'public').mkdir(mode=0o755);os.chmod(jail/'public',0o755)
 source=jail/'public/source';unpack(os.environ['PUBLIC_RUNTIME_TAR'],source);unpack(os.environ['PUBLIC_OVERLAY_TAR'],source)
 # Native addons have shared-library dependencies not linked by the Node executable.
 for addon in source.rglob('*.node'):
  if 'musl' in str(addon) or 'linux-arm' in str(addon) or 'darwin' in str(addon) or 'win32' in str(addon):continue
  if addon.read_bytes()[:4]==b'\x7fELF':copy_executable(jail,addon,'/public/source/'+str(addon.relative_to(source)))
 nav=source/'playground/benchmark/navigation';nav.mkdir(parents=True,exist_ok=True)
 shutil.copytree(Path(os.environ['INTEGRATED_SOURCE'])/'source/playground/benchmark/navigation',nav,dirs_exist_ok=True)
 for p in (jail/'public').rglob('*'):
  if not p.is_symlink():os.chmod(p,0o755 if p.is_dir()or p.stat().st_mode&0o111 else 0o644)
 bridge=jail/'bridge';bridge.mkdir(mode=0o750);os.chown(bridge,0,uid);os.chmod(bridge,0o750)
 profile=jail/'profile';profile.mkdir(mode=0o755);os.chmod(profile,0o755)
 key=root/'observation-key';key.write_bytes(os.urandom(32));key.chmod(0o600)
 env=json.loads(Path(os.environ['VLN_ENV_TEMPLATE']).read_text());env['private_output']=str(root/'body-private')
 p=json.loads(Path(env['protocol_path']).read_text());unit=json.loads(Path(env['unit_path']).read_text());ep=unit['episode'];rgb=p['sensors']['rgb'];depth=p['sensors']['depth']
 def k(s):
  f=s['width']/(2*math.tan(math.radians(s['hfov_degrees'])/2));return [[f,0,s['width']/2],[0,f,s['height']/2],[0,0,1]]
 contract=dict(unit_id=unit['unit_id'],suite=p['suite'],episode_id=ep['episode_id'],scene_id=ep['scene_id'],protocol_sha256=env['protocol_file_sha256'],max_steps=p['max_primitive_steps'],wall_seconds=300,actions=p['actions'],observation_keys=['rgb','depth'],depth={'normalized':depth['normalize_depth'],'min_m':depth['min_depth_m'],'max_m':depth['max_depth_m']},intrinsics=k(rgb),depth_intrinsics=k(depth),rgb_depth_registered=True)
 body=dict(env_factory='sim_env:make_env',env=env,config_path=env['protocol_path'],contract=contract,private_trace=str(root/'body-trace.private.jsonl'),public_socket=str(bridge/'body.sock'),admin_socket=str(root/'admin.sock'),hard_wall_seconds=420,actor_gid=uid,pose_estimator='estimated_rgbd_orb_pnp_v1',attestation_key=str(key))
 (root/'body-config.json').write_text(json.dumps(body)+'\n')
 memory=dict(model=model,instance_id='integrated-'+model,unit_id=unit['unit_id'],state_dir=str(root/'memory-private'),attestation_key=str(key),socket=str(bridge/'memory.sock'),actor_gid=uid,wall_seconds=420)
 (root/'memory-config.json').write_text(json.dumps(memory)+'\n')
 (root/'setup.json').write_text(json.dumps(dict(jail=str(jail),unit_id=unit['unit_id'],uid=uid,guard=str(Path(__file__).with_name('jail_guard.py'))))+'\n')
 print(json.dumps({'prepared':True,'model':model}))
if __name__=='__main__':main()
