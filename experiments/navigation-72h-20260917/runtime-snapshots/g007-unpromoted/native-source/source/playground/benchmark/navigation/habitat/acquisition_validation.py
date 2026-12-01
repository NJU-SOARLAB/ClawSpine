"""Scheduled component checks, each constructor lives in a fresh worker process."""
import os,sys,json,copy,time,multiprocessing as mp,hashlib
from pathlib import Path
from backend import load_habitat_env
from input_recovery import acquire_current

def case(args):
 config,index,root=args;cfg=copy.deepcopy(config);cfg['env']['private_output']=str(Path(root)/('case-'+str(index)));env=None;events=[];start=time.monotonic()
 result={'case':index,'unit_id':cfg['contract']['unit_id'],'scene_digest':hashlib.sha256(cfg['contract']['scene_id'].encode()).hexdigest(),'idle_seconds':12,'released':False}
 try:
  env=load_habitat_env(cfg);frame=env.reset()
  acquire_current(env,frame,cfg['contract'],events.append,0,'COMPONENT_STARTUP')
  for n,action in enumerate(['TURN_LEFT','TURN_RIGHT'],1):
   # Real idle interval; no interim sensing or context changes.
   time.sleep(12)
   frame=env.step(action);acquire_current(env,frame,cfg['contract'],events.append,n,action)
  env.step('STOP')
  result['status']='PASS'
 except Exception as e:result.update(status='FAIL',error_type=type(e).__name__,error=str(e)[:160])
 finally:
  if env is not None:
   try:env.close();result['released']=True
   except Exception as e:result.update(status='FAIL',release_error=type(e).__name__)
 result.update(checks=events,elapsed_seconds=time.monotonic()-start,renderer_lease=getattr(env,'renderer_lease_evidence',None),requested_process_concurrency=1 if index<10 else 2)
 return result

def configurations(first,trial_path):
 from trial_setup import verify_config
 from sim_env import camera_intrinsics
 contract_path=Path(trial_path).parent/'contract.private.json'
 catalogue=json.loads(contract_path.read_text());configs=[]
 for row in catalogue['rows']:
  trial,candidate,prompt,unit,env=verify_config(row['configuration']['path'])
  p=json.load(open(env['protocol_path']));ep=json.load(open(env['unit_path']))['episode'];rgb=p['sensors']['rgb'];depth=p['sensors']['depth']
  cfg=copy.deepcopy(first);cfg['env']=env
  cfg['contract']=dict(unit_id=unit['unit_id'],suite=unit['suite'],episode_id=ep['episode_id'],scene_id=ep['scene_id'],protocol_sha256=env['protocol_file_sha256'],max_steps=p['max_primitive_steps'],wall_seconds=trial['wall_seconds'],actions=p['actions'],observation_keys=['rgb','depth'],depth={'normalized':depth['normalize_depth'],'min_m':depth['min_depth_m'],'max_m':depth['max_depth_m']},intrinsics=camera_intrinsics(rgb),depth_intrinsics=camera_intrinsics(depth),rgb_depth_registered=True)
  configs.append(cfg)
 assert len(configs)==2 and len({c['contract']['unit_id']for c in configs})==2
 return configs

def main():
 assert os.environ.get('NAVIGATION_SCHEDULER_JOB_ID');first=json.load(open(sys.argv[1]));configs=configurations(first,sys.argv[4]);root=Path(sys.argv[2]);root.mkdir(mode=0o700);results=[]
 def checkpoint():
  target=Path(sys.argv[3]);tmp=target.with_suffix('.tmp');tmp.write_text(json.dumps({'schema':'navigation.input-acquisition-validation.v1','job_id':os.environ['NAVIGATION_SCHEDULER_JOB_ID'],'source_sha256':os.environ['NAVIGATION_RUNTIME_SOURCE_SHA256'],'planned_startups':20,'independent_startups':len(results),'single_instance':sum(x['case']<10 for x in results),'dual_instance':sum(x['case']>=10 for x in results),'results':results},indent=2)+'\n');tmp.replace(target)
 checkpoint()
 for count,start in [(1,0),(2,10)]:
  with mp.get_context('spawn').Pool(count,maxtasksperchild=1)as pool:
   for result in pool.imap_unordered(case,[(configs[n%2],n,str(root))for n in range(start,start+10)]):
    results.append(result);checkpoint()
 return 0 if all(x['status']=='PASS'and x['released']for x in results)else 2
if __name__=='__main__':sys.exit(main())
