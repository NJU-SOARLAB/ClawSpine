"""Measure resident context capacity; stop before a measured VRAM shortfall."""
import argparse
import asyncio
import json
import os
from pathlib import Path
import signal
import subprocess
import time
from tools.rsi_infra.examples.habitat_demo import Body,save


def inventory():
    text=subprocess.check_output(['nvidia-smi','--query-gpu=index,uuid,memory.total,memory.used,memory.free',
        '--format=csv,noheader,nounits'],text=True)
    rows=[]
    for line in text.splitlines():
        v=[x.strip() for x in line.split(',')]
        rows.append({'index':int(v[0]),'uuid':v[1],'total_mib':float(v[2]),'used_mib':float(v[3]),'free_mib':float(v[4])})
    return rows


async def main(args):
    cfg=json.loads(Path(args.config).read_text());out=Path(args.output);out.mkdir(parents=True,exist_ok=False)
    owner=asyncio.current_task();asyncio.get_running_loop().add_signal_handler(signal.SIGTERM,owner.cancel)
    allocated=inventory()
    if len(allocated)!=cfg['gpu_count'] or {r['uuid'] for r in allocated}!=set(os.environ.get('NVIDIA_VISIBLE_DEVICES','').split(',')):
        raise RuntimeError('ALLOCATION_MISMATCH')
    bodies=[];rows=[];releases=[];per_card={}
    try:
        for device in allocated:
            count=0;deltas=[]
            while count<cfg.get('residency_target_per_gpu',16):
                before=next(r for r in inventory() if r['uuid']==device['uuid'])
                estimate=max(deltas) if deltas else 0
                # Capacity guard uses this run's measured context increment.
                # A refused allocation is not labelled an observed driver OOM.
                if deltas and before['free_mib'] < estimate*1.1+256:
                    per_card[device['uuid']]={'measured_residents':count,'next_not_started':count+1,
                        'reason':'insufficient_vram_for_measured_increment','free_mib':before['free_mib'],
                        'largest_context_increment_mib':estimate,'safety_margin_mib':256}
                    break
                path=out/('body-%d.json'%len(bodies))
                save(path,{'env_path':cfg['env_path'],'gpu_device_id':device['index'],
                    'expected_gpu_uuid':device['uuid'],'known_gpu_uuids':[r['uuid'] for r in allocated]})
                started=time.monotonic()
                body=await Body.start(cfg['habitat_python'],path,out,len(bodies),'habitat_context_process.py')
                bodies.append(body)
                task='resident-%d'%len(bodies)
                await body.rpc({'method':'begin','task_id':task,'variant':0})
                frame=await body.rpc({'method':'step','task_id':task,'action':'TURN_LEFT','image':False})
                if frame['rgb_std']<1 or frame['depth_finite']<1:raise RuntimeError('BAD_RESIDENT_RENDER')
                after=next(r for r in inventory() if r['uuid']==device['uuid']);delta=after['used_mib']-before['used_mib'];deltas.append(delta);count+=1
                rows.append({'uuid':device['uuid'],'resident_count':count,'pid':body.process.pid,
                    'increment_mib':delta,'total_used_mib':after['used_mib'],'free_mib':after['free_mib'],
                    'startup_s':time.monotonic()-started,'identity':body.ready['gpu_identity']})
                save(out/'progress.json',{'rows':rows,'per_card':per_card,'released':False})
            else:per_card[device['uuid']]={'measured_residents':count,'reason':'target_reached'}
        tiers=[];total=sum(v['measured_residents'] for v in per_card.values())
        for c in [4,8,16,32,64,128,256,512,1024]:
            tiers.append({'requested_resident_contexts':c,'status':'fits_measured_residency' if c<=total else 'not_run_capacity_shortfall',
                'note':'higher tiers are not driver OOM tests'})
        save(out/'summary.json',{'gpu_count':len(allocated),'per_card':per_card,'measured_total':total,'tiers':tiers,'rows':rows,'released':False})
    finally:
        for body in reversed(bodies):
            try:releases.append(await body.close())
            except Exception as exc:releases.append({'pid':body.process.pid,'error':type(exc).__name__})
        save(out/'release.json',releases)
        if (out/'summary.json').exists():
            x=json.loads((out/'summary.json').read_text());x['released']=all(r.get('body_acknowledged') and r.get('process_exit')==0 for r in releases);save(out/'summary.json',x)


if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--config',required=True);p.add_argument('--output',required=True)
    asyncio.run(main(p.parse_args()))
