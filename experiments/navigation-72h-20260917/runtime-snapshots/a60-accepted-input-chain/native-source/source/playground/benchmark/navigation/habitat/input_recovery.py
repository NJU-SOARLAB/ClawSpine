"""Bounded same-pose render/acquisition; never selects a robot action."""
import hashlib,time,threading,json
from pathlib import Path
import numpy as np
from startup_guard import assess

def owned(observation):
    return {k:np.array(observation[k],copy=True,order='C') for k in ('rgb','depth')}

def digest(observation):
    return {k:hashlib.sha256(observation[k].tobytes()).hexdigest() for k in ('rgb','depth')}

def save_sample(env, frame, label, metadata):
    # Bounded private artifacts only, outside actor-visible namespace.
    if not hasattr(env, 'output'): return
    from PIL import Image
    root=Path(env.output)
    np.savez_compressed(root/('input-'+label+'-rgbd.npz'),rgb=frame['rgb'],depth=frame['depth'])
    Image.fromarray(frame['rgb']).save(root/('input-'+label+'-rgb.png'))
    from step_telemetry import step_snapshot
    metadata={**metadata,'source_state':step_snapshot(env,frame,metadata.get('sequence',metadata.get('observation_sequence',0)),metadata.get('action','UNKNOWN'))}
    (root/'input-recovery.private.json').write_text(json.dumps(metadata,indent=2)+'\n')

def acquire_current(env, initial, contract, record, sequence, action):
    initial=owned(initial); start=time.monotonic()
    first=assess(initial['rgb'],initial['depth'],contract)
    receipts=[{'acquisition':0,'triage':first,'digests':digest(initial)}]
    if first['status']!='CLEAR':save_sample(env,initial,'initial',{'sequence':sequence,'action':action,'attempts':receipts})
    current=initial; rebuilt=None
    # Five seconds is a SOFT between-getter budget. Only worker process walls
    # can interrupt a blocked native getter; GL calls remain on their owner thread.
    for attempt in range(1,5):
        if attempt==4:
            if not hasattr(env,'rebuild_renderer_same_state'):break
            rebuilt=env.rebuild_renderer_same_state()
        elif time.monotonic()-start>5:continue # Skip slow redraws, still attempt the one bounded rebuild.
        current=owned(env.read_current() if hasattr(env,'read_current') else env._observation(env.sim.get_sensor_observations()))
        quality=assess(current['rgb'],current['depth'],contract)
        receipts.append({'acquisition':attempt,'triage':quality,'digests':digest(current),'renderer_rebuild':rebuilt,'readback':getattr(env,'readback_diagnostics',None)})
        if quality['status']=='CLEAR':
            event={'event':'input_acquisition','version':'same-state-renderer-recovery-v2','observation_sequence':sequence,
                   'action':action,'timestamp_monotonic':time.monotonic(),'thread_id':threading.get_ident(),
                   'source':'explicit_current_sensor_draw_readback','attempts':receipts,
                   'recovered':first['status']!='CLEAR' or attempt>1,
                   'initial_content_changed':digest(initial)!=digest(current),'elapsed_seconds':time.monotonic()-start}
            record(event)
            if first['status']!='CLEAR' or attempt>1:save_sample(env,current,'final',event)
            return current
    event={'event':'input_acquisition','version':'same-state-renderer-recovery-v2','observation_sequence':sequence,
           'action':action,'attempts':receipts,'status':'UNRECOVERABLE','elapsed_seconds':time.monotonic()-start}
    record(event);save_sample(env,current,'final',event)
    raise RuntimeError('INPUT_ACQUISITION_UNRECOVERABLE')
