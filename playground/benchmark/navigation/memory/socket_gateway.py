"""Private fixed-instance memory process with authenticated public RGBD ingest.
The jailed actor receives image bytes and public memory packets, never host paths.
No actor-provided filesystem path, generation model, identity or state root is used.
"""
import argparse,base64,contextlib,hashlib,io,json,os,socket,time
from pathlib import Path
import sys
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'habitat'))
from attestation import verify,observation_bytes
from sidecar import MemorySidecar

class Gateway:
    def __init__(self,config):
        self.config=config;self.key=Path(config['attestation_key']).read_bytes();self.seen={};self.last_sequence=-1
        self.end=time.monotonic()+config['wall_seconds'];self.current_position=None
        observation_cap = config.get('max_observations', 64)
        if type(observation_cap) is not int or not 1 <= observation_cap <= 5001:
            raise ValueError('INVALID_FROZEN_OBSERVATION_CAP')
        self.memory=MemorySidecar()
        with contextlib.redirect_stdout(io.StringIO()):
            self.description=self.memory.init(instance_id=config['instance_id'],episode_id=config['unit_id'],instance_model=config['model'],state_dir=config['state_dir'],max_observations=observation_cap)
        self.incoming=Path(config['state_dir'])/'incoming';self.incoming.mkdir(mode=0o700)
    def request(self,method,params,timeout):
        self.memory.provider.deadline=min(self.end,time.monotonic()+min(float(timeout),180))
        if time.monotonic()>=self.end:raise TimeoutError('MEMORY_INSTANCE_WALL_LIMIT')
        if method=='describe':
            return {'identity':self.description['identity'],'tools':self.description['tools']}
        if method=='ingest':
            obs=params['observation']
            if obs.get('unit_id')!=self.config['unit_id']or not verify(obs,self.key):raise ValueError('OBSERVATION_ATTESTATION_FAILED')
            seq=obs['observation_sequence'];fingerprint=observation_bytes(obs)
            if seq in self.seen:
                prior,receipt=self.seen[seq]
                if prior!=fingerprint:raise ValueError('OBSERVATION_REPLAY_CONFLICT')
                return {**receipt,'duplicate':True}
            if type(seq)is not int or seq<=self.last_sequence:raise ValueError('OBSERVATION_OUT_OF_ORDER')
            pose=obs['pose'];receipt=dict(observation_sequence=seq,tracking_status=pose['tracking_status'],admitted=False)
            if pose['source']!='estimated_rgbd_orb_pnp_v1'or pose['camera_convention']!='optical':raise ValueError('UNADMITTED_POSE_SOURCE')
            if pose['tracking_status']=='lost'and pose['camera_to_world']is None:receipt['reason']='tracking_lost_no_pose_fabricated'
            else:
                if pose['tracking_status']not in ['initialized','tracked']:raise ValueError('INVALID_POSE_STATUS')
                files={}
                for sensor in ['rgb','depth']:
                    frame=obs['frames'][sensor]
                    if frame['media_type']!='image/png':raise ValueError('INVALID_FRAME_TYPE')
                    if sensor=='depth'and(frame['encoding']!='depth_mm_u16'or frame['meters_per_unit']!=.001):raise ValueError('INVALID_DEPTH_SCALE')
                    p=self.incoming/f'{seq}-{sensor}.png';p.write_bytes(base64.b64decode(frame['data_base64'],validate=True));files[sensor]=str(p)
                self.memory.observe(rgb_path=files['rgb'],depth_path=files['depth'],depth_unit='millimeters',camera_to_world=pose['camera_to_world'],intrinsics=obs['intrinsics'],depth_intrinsics=obs['depth_intrinsics'],rgb_depth_registered=obs['rgb_depth_registered'],timestamp_seconds=obs['timestamp_seconds'],observation_id=f'{self.config["unit_id"]}:{seq}',pose_source=pose['source'],pose_quality=pose['quality'])
                self.current_position=[r[3]for r in pose['camera_to_world'][:3]];receipt['admitted']=True
            self.seen[seq]=(fingerprint,receipt);self.last_sequence=seq
            with (Path(self.config['state_dir'])/'gateway-ingest.jsonl').open('a')as out:out.write(json.dumps(receipt)+'\n')
            return receipt
        if method=='query':
            if set(params)-{'tool','arguments','snapshot_version'}:raise ValueError('UNKNOWN_QUERY_FIELD')
            if params.get('snapshot_version')is None:self.memory.flush()
            result=self.memory.query(**params,current_position=self.current_position)
            images=[]
            for image in result.pop('images',[]):
                path=Path(image['path']).resolve();path.relative_to(Path(self.config['state_dir']).resolve())
                images.append(dict(data_base64=base64.b64encode(path.read_bytes()).decode(),media_type=image['mime_type'],name=path.name,relative_path=image['relative_path']))
            receipt={'at_unix':time.time(),'tool':params['tool'],'snapshot_version':result.get('snapshot_version'),'image_sha256s':[hashlib.sha256(base64.b64decode(i['data_base64'])).hexdigest()for i in images]}
            with (Path(self.config['state_dir'])/'gateway-queries.jsonl').open('a')as out:out.write(json.dumps(receipt)+'\n')
            return {'canonical':result,'images':images}
        raise ValueError('MEMORY_METHOD_NOT_ALLOWED')

def main():
    p=argparse.ArgumentParser();p.add_argument('--config',required=True);a=p.parse_args();config=json.loads(Path(a.config).read_text());os.umask(0o077)
    os.environ['BAILIAN_TOKEN_KEY']=Path(os.environ['TOKEN_KEY_FILE']).read_text().strip()
    gateway=Gateway(config);server=socket.socket(socket.AF_UNIX);server.bind(config['socket']);os.chown(config['socket'],-1,config['actor_gid']);os.chmod(config['socket'],0o660);server.listen(8);server.settimeout(.5)
    try:
        while time.monotonic()<gateway.end:
            try:connection,_=server.accept()
            except socket.timeout:continue
            with connection:
                connection.settimeout(30);stream=connection.makefile('rwb');request={}
                try:
                    deadline=min(gateway.end,time.monotonic()+30);chunks=[];total=0
                    while True:
                        remaining=deadline-time.monotonic()
                        if remaining<=0:raise TimeoutError('ABSOLUTE_FRAME_DEADLINE')
                        connection.settimeout(remaining);chunk=connection.recv(min(65536,16*1024*1024+1-total))
                        if not chunk:raise EOFError('INCOMPLETE_REQUEST')
                        chunks.append(chunk);total+=len(chunk)
                        if total>16*1024*1024:raise ValueError('REQUEST_TOO_LARGE')
                        if b'\n' in chunk:break
                    raw=b''.join(chunks).split(b'\n',1)[0]
                    if len(raw)>16*1024*1024:raise ValueError('REQUEST_TOO_LARGE')
                    request=json.loads(raw)
                    with contextlib.redirect_stdout(io.StringIO()):result=gateway.request(request['method'],request.get('params',{}),request.get('timeout_seconds',120))
                    response={'id':request.get('id'),'result':result}
                except Exception as e:
                    # Public response omits dependency/provider exception bodies.
                    response={'id':request.get('id'),'error':type(e).__name__}
                    with (Path(config['state_dir'])/'gateway-errors.private.jsonl').open('a')as out:out.write(json.dumps({'type':type(e).__name__,'detail':str(e)[:1000]})+'\n')
                try:stream.write((json.dumps(response,allow_nan=False)+'\n').encode());stream.flush()
                except(BrokenPipeError,ConnectionResetError):pass
    finally:gateway.memory.close();server.close();Path(config['socket']).unlink(missing_ok=True)
if __name__=='__main__':main()
