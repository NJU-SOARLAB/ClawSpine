"""Private, read-only startup evidence. Never send this file to native actor tools."""
import hashlib,json,os,time
from pathlib import Path

def snapshot_startup(env, contract, output_path, *, reset_elapsed_seconds=None):
    """No reset/step/render or gate decision. Explicit fields only; no env/config dump."""
    started=time.monotonic();errors=[]
    def read(label, fn):
        try:return fn()
        except Exception as exc:errors.append({'field':label,'error_type':type(exc).__name__});return None
    def vector(value):
        if value is None:return None
        try:result=[float(x)for x in value]
        except (TypeError,ValueError):return None
        return result if len(result)<=4 and all(abs(x)<1e9 for x in result)else None
    def rotation(value):
        if value is None:return None
        imaginary=getattr(value,'imag',None);real=getattr(value,'real',None)
        if imaginary is not None and real is not None:
            imag=vector(imaginary)
            return {'imag':imag,'real':float(real)}if imag is not None else None
        return vector(value)
    episode=read('episode',lambda:env.current_episode)
    simulator=read('simulator',lambda:env.sim)
    # Habitat-Lab and this run's direct Habitat-Sim adapter expose different APIs.
    state_api = None
    if simulator is not None:
        if callable(getattr(simulator, 'get_agent_state', None)):
            state_api = 'habitat_lab_get_agent_state'
            state = read('agent_state', lambda: simulator.get_agent_state())
        elif callable(getattr(simulator, 'get_agent', None)):
            state_api = 'habitat_sim_get_agent_0_get_state'
            state = read('agent_state', lambda: simulator.get_agent(0).get_state())
        else:
            errors.append({'field':'agent_state','error_type':'UnsupportedStateInterface'})
            state = None
    else:
        state = None
    start = getattr(env, 'ep', {})
    if not isinstance(start, dict): start = {}
    sensors=getattr(state,'sensor_states',{})if state is not None else {}
    scene=getattr(episode,'scene_id',None)
    data={'schema':'navigation.private-startup-telemetry.v1','unit_id':contract.get('unit_id'),
          'episode_id':str(getattr(episode,'episode_id','')),'expected_episode_id':str(contract.get('episode_id','')),
          'scene_id_sha256':hashlib.sha256(str(scene).encode()).hexdigest(),
          'scene_matches_contract':scene==contract.get('scene_id'),
          'state_api':state_api,
          'episode_start_position':vector(getattr(episode,'start_position',start.get('start_position'))),
          'episode_start_rotation':rotation(getattr(episode,'start_rotation',start.get('start_rotation'))),
          'actual_agent_position':vector(getattr(state,'position',None)),
          'actual_agent_rotation':rotation(getattr(state,'rotation',None)),
          'sensor_states':{str(k):{'position':vector(getattr(v,'position',None)),'rotation':rotation(getattr(v,'rotation',None))}for k,v in list(sensors.items())[:8]}if isinstance(sensors,dict)else None,
          'reset_elapsed_seconds':reset_elapsed_seconds,'errors':errors,'telemetry_elapsed_seconds':time.monotonic()-started,
          'meaning':'Private diagnostic fields, never actor observation/evaluator success. Missing data does not alter sensor triage.'}
    path=Path(output_path);raw=(json.dumps(data,allow_nan=False,sort_keys=True)+'\n').encode()
    fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'wb')as f:f.write(raw);f.flush();os.fsync(f.fileno())
    return {'path':str(path),'sha256':hashlib.sha256(raw).hexdigest(),'bytes':len(raw),'errors':len(errors)}
