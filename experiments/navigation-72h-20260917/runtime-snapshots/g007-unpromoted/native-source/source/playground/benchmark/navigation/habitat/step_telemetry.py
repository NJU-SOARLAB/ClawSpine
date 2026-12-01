"""Private read-only per-step diagnostic. Never include this record in actor observations."""
import hashlib,json,math

def step_snapshot(env, observation, sequence, action):
    errors=[]
    def attempt(label, fn):
        try:return fn()
        except Exception as exc:
            errors.append({'field':label,'error_type':type(exc).__name__});return None
    def vector(v):
        if v is None:return None
        a=[float(x) for x in v]
        return a if len(a)<=4 and all(math.isfinite(x)for x in a) else None
    def rotation(v):
        if v is None:return None
        if hasattr(v,'imag')and hasattr(v,'real'):
            real=float(v.real)
            return {'imag':vector(v.imag),'real':real} if math.isfinite(real) else None
        return vector(v)
    sim=attempt('simulator',lambda:env.sim);api=None;state=None
    if sim is not None:
        if callable(getattr(sim,'get_agent_state',None)):
            api='habitat_lab_get_agent_state';state=attempt('agent_state',lambda:sim.get_agent_state())
        elif callable(getattr(sim,'get_agent',None)):
            api='habitat_sim_get_agent_0_get_state';state=attempt('agent_state',lambda:sim.get_agent(0).get_state())
        else:errors.append({'field':'agent_state','error_type':'UnsupportedStateInterface'})
    def pose(v):return {'position':vector(getattr(v,'position',None)),'rotation':rotation(getattr(v,'rotation',None))}
    actual=attempt('agent_pose',lambda:pose(state)) if state is not None else None
    sensors=attempt('sensors',lambda:{str(k):pose(v)for k,v in list(getattr(state,'sensor_states',{}).items())[:8]})if state is not None else None
    frames={}
    for key in ('rgb','depth'):
        def digest():
            a=observation[key];shape=[int(x)for x in a.shape];dtype=str(a.dtype)
            # Include array interpretation, not only raw bytes; do not retain image data.
            header=json.dumps([shape,dtype],separators=(',',':')).encode()
            return {'shape':shape,'dtype':dtype,'sha256':hashlib.sha256(header+b'\0'+a.tobytes(order='C')).hexdigest()}
        frames[key]=attempt(key,digest)
    return {'event':'private_step_telemetry','schema':'navigation.private-step-telemetry.v1','observation_sequence':sequence,'action':action,'state_api':api,'actual_agent':actual,'sensor_states':sensors,'frames':frames,'errors':errors}
