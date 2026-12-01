"""Exploratory 4..1024 logical-context ladder; unscored static Habitat fixture.

This preserves several complete static camera/agent states over a bounded process
pool. It explicitly does not serialize physics, articulated objects or robot
controllers. It is not a native DSH benchmark or evidence of navigation success.
"""
import argparse
import asyncio
import collections
import dataclasses
import hashlib
import json
import os
from pathlib import Path
import signal
import statistics
import subprocess
import time

from tools.rsi_infra import AdapterCapabilities, InfraScheduler, TaskSpec
from tools.rsi_infra.virtual_context import VirtualContextPool, SnapshotCapabilities
from tools.rsi_infra.examples.habitat_demo import Body, save, drain_on_cancel, percentile
from tools.rsi_infra.examples.async_model_client import ModelClient


def encode(value):
    return json.dumps(value,sort_keys=True,separators=(',',':')).encode()


def relevant_state(snapshot):
    return {k:v for k,v in snapshot.items() if k not in ('task_id','sequence','state_sha256')}


class Lane:
    def __init__(self,body,gpu):
        self.body,self.gpu=body,gpu
        self.pending=None
        self.saved=None


async def main(args):
    loop=asyncio.get_running_loop();owner=asyncio.current_task()
    loop.add_signal_handler(signal.SIGTERM,owner.cancel)
    config=json.loads(Path(args.config).read_text());out=Path(args.output)
    out.mkdir(parents=True,exist_ok=False)
    text=subprocess.check_output(['nvidia-smi','--query-gpu=index,uuid,pci.bus_id,name,memory.total',
                                  '--format=csv,noheader,nounits'],text=True)
    inventory=[dict(zip(['index','uuid','pci','name','total_mib'],[s.strip() for s in row.split(',')])) for row in text.splitlines() if row.strip()]
    expected=os.environ.get('NVIDIA_VISIBLE_DEVICES','').split(',')
    if len(inventory)!=config['gpu_count'] or set(expected)!={r['uuid'] for r in inventory}:
        raise RuntimeError('SCHEDULER_DEVICE_SET_MISMATCH')
    save(out/'device-allocation.json',{'inventory':inventory,'job_id':os.environ.get('MD_AK_JOB_ID'),
         'source_sha256':config['source_sha256'],'profile':'static_state_context_ladder_not_native_agent_score'})
    bodies=[];lanes=[];release=[];summaries=[];clients={};warm_start=time.monotonic()
    try:
        for gpu in range(config['gpu_count']):
            for n in range(config['lanes_per_gpu']):
                path=out/('body-%d-%d.json'%(gpu,n))
                save(path,{'env_path':config['env_path'],'gpu_device_id':gpu,
                     'expected_gpu_uuid':inventory[gpu]['uuid'],'known_gpu_uuids':[r['uuid'] for r in inventory]})
                body=await Body.start(config['habitat_python'],path,out,len(bodies),'habitat_context_process.py')
                bodies.append(body);lanes.append(Lane(body,gpu))
        warm_s=time.monotonic()-warm_start
        save(out/'warmup.json',{'seconds':warm_s,'bodies':[b.ready for b in bodies]})
        gates=[asyncio.Semaphore(1) for _ in inventory]

        async def rpc(lane,command):
            async with gates[lane.gpu]:return await lane.body.rpc(command)

        # Four different starts and two action tapes. Build independent resident
        # reference trajectories, then restore each onto every physical lane.
        initial={};reference={};validation=[]
        for variant in range(4):
            first=await rpc(lanes[0],{'method':'begin','task_id':'ref-%d'%variant,'variant':variant})
            initial[variant]=first['snapshot'];state=first['snapshot']
            for step in range(2):
                action=('TURN_LEFT','TURN_RIGHT')[step%2] if variant<2 else ('TURN_RIGHT','TURN_LEFT')[step%2]
                row=await rpc(lanes[0],{'method':'step','task_id':state['task_id'],'action':action,'image':False})
                state=row['snapshot'];reference[variant,step]={'rgb':row['rgb_sha256'],'depth':row['depth_sha256'],
                     'state':relevant_state(state),'action':action}
        for lane_index,lane in enumerate(lanes):
            states={v:json.loads(json.dumps(initial[v])) for v in range(4)}
            for step in range(2):
                for variant in (0,2,1,3):
                    state=states[variant];expected_row=reference[variant,step]
                    row=await rpc(lane,{'method':'transact','task_id':state['task_id'],'snapshot':state,
                         'action':expected_row['action'],'image':False})
                    state_match=relevant_state(row['snapshot'])==expected_row['state']
                    match=row['rgb_sha256']==expected_row['rgb'] and row['depth_sha256']==expected_row['depth'] and state_match
                    validation.append({'lane':lane_index,'variant':variant,'step':step,'match':match,'state_match':state_match,
                         'rgb_match':row['rgb_sha256']==expected_row['rgb'],'depth_match':row['depth_sha256']==expected_row['depth']})
                    if not match:
                        save(out/'snapshot-validation.json',{'passed':False,'rows':validation,'actual':row,'expected':expected_row})
                        raise RuntimeError('SNAPSHOT_EQUIVALENCE_FAILED')
                    states[variant]=row['snapshot']
        save(out/'snapshot-validation.json',{'passed':True,'rows':validation,'reference':{str(k):v for k,v in reference.items()},
             'scope':'static scene physics=False, complete single-agent and sensor state, deterministic turns'})
        keys=json.loads(Path(config['credential_file']).read_text()) if config.get('credential_file') else {}

        for route in config.get('routes',{}).values():
            if any(p['provider']==route['id'] for p in config['phases']):
                clients[route['id']]=ModelClient(route,keys[route['id']],max_connections=1024,max_keepalive_connections=32)

        for phase in config['phases']:
            label=phase['name'];cap=phase['concurrency'];count=phase.get('tasks',max(64,cap*2))
            models=[];frames=[];starts=[];provider_active=0;provider_peak=0;provider_events=[];gpu_ops=[]
            async def restore(lane,state):lane.pending=state
            async def snapshot(lane):return lane.saved
            pool=VirtualContextPool(lanes,restore=restore,save=snapshot,
                capabilities=SnapshotCapabilities('step_driven',True,'static Habitat scene, one agent and its complete sensors'),
                event_history_limit=min(500000,count*35))
            handles={}
            for i in range(count):
                task_id=label+'-%d'%i;variant=i%4
                state=json.loads(json.dumps(initial[variant]));state['task_id']=task_id
                state.pop('state_sha256',None)
                state['state_sha256']=hashlib.sha256(encode(state)).hexdigest()
                handles[task_id]=pool.create_context(task_id,encode(state))

            async def request_model(route,image,request_id):
                nonlocal provider_active,provider_peak
                provider_active+=1;provider_peak=max(provider_peak,provider_active)
                provider_events.append((time.monotonic(),1))
                try:
                    row=await drain_on_cancel(clients[route['id']].call(image,request_id))
                    models.append(row);return row
                finally:
                    provider_active-=1;provider_events.append((time.monotonic(),-1))

            async def execute(spec,ctx):
                variant=spec.payload['variant'];receipts=[]
                starts.append(time.monotonic())
                for step in range(2):
                    expected_row=reference[variant,step]
                    async def operation(lane):
                        state=json.loads(lane.pending)
                        queued=time.monotonic()
                        async with gates[lane.gpu]:
                            start=time.monotonic()
                            row=await lane.body.rpc({'method':'transact','task_id':spec.task_id,'snapshot':state,
                                                    'action':expected_row['action'],'image':phase.get('send_image',True),
                                                    'png_compress_level':phase.get('png_compress_level',6)})
                            gpu_ops.append({'gpu':lane.gpu,'start':start,'end':time.monotonic(),'queue_s':start-queued})
                        lane.saved=encode(row['snapshot'])
                        return row
                    transaction=await pool.transact(handles[spec.task_id],operation)
                    row=transaction.value
                    if row['task_id']!=spec.task_id or row['sequence']!=step+1:
                        raise RuntimeError('LOGICAL_CONTEXT_IDENTITY_MISMATCH')
                    if row['rgb_sha256']!=expected_row['rgb'] or row['depth_sha256']!=expected_row['depth'] or relevant_state(row['snapshot'])!=expected_row['state']:
                        raise RuntimeError('LOGICAL_CONTEXT_STATE_MISMATCH')
                    image=row.pop('image_base64',None);row.pop('snapshot')
                    frames.append({'task_id':spec.task_id,'step':step,'variant':variant,'gpu':lanes[transaction.lane_id].gpu,
                                   'step_readback_wall_s':row['step_readback_wall_s'],'rgb_sha256':row['rgb_sha256'],
                                   'finished_epoch':time.time(),'timings':row.get('timings',{}),
                                   'png_bytes':row.get('png_bytes',0),'image_sent':image is not None})
                    if phase['provider']=='fixed_wait':
                        await ctx.run_provider('provider',asyncio.sleep,phase.get('delay_s',1.))
                    elif phase['provider']=='render_only':
                        pass
                    else:
                        receipt=await ctx.run_provider('provider',request_model,config['routes'][phase['provider']],image,spec.task_id+'-'+str(step))
                        receipts.append(receipt)
                        if receipt['status']!=200 or not receipt['valid_tool']:
                            return {'transport_valid':False,'provider_receipts':receipts,'completed_steps':step+1}
                return {'transport_valid':True,'provider_receipts':receipts,'completed_steps':2}

            scheduler=InfraScheduler(execute,max_active_episodes=cap,provider_limits={'provider':cap},
                adapter=AdapterCapabilities('step_driven',True),event_history_limit=min(500000,count*40))
            specs=[TaskSpec(label+'-%d'%i,'hypothesis-%d'%(i%10),label+'-%d'%i,payload={'variant':i%4}) for i in range(count)]
            scheduler.submit_many(specs)
            monitor=subprocess.Popen(['nvidia-smi','--query-gpu=timestamp,uuid,utilization.gpu,utilization.memory,memory.used,power.draw',
                '--format=csv,noheader,nounits','--loop-ms=200','--filename='+str(out/(label+'-gpu.csv'))],
                stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            start=time.monotonic();epoch=time.time()
            try:results=await scheduler.run();await pool.drain()
            finally:
                monitor.terminate()
                try:monitor.wait(timeout=5)
                except subprocess.TimeoutExpired:monitor.kill();monitor.wait()
            end=time.monotonic();elapsed=end-start
            records=[dataclasses.asdict(r) for r in results]
            valid=sum(r['status']=='succeeded' and (r['output'] or {}).get('transport_valid') for r in records)
            events=[dataclasses.asdict(e) for e in scheduler.events()]
            times=[r['metrics']['total_seconds'] for r in records]
            bins=collections.Counter(int((e['monotonic_seconds']-start)//10) for e in events if e['kind']=='succeeded')
            busy=sum(op['end']-op['start'] for op in gpu_ops)
            summary={'phase':phase,'measurement_mode':'finite_backlog_drain_not_certified_steady_state','gpu_count':len(inventory),
                'physical_residents':len(lanes),'task_count':count,'started_epoch':epoch,'elapsed_s':elapsed,
                'valid_tasks':valid,'frame_count':len(frames),'valid_tasks_per_s':valid/elapsed,
                'valid_tasks_per_gpu_hour':valid/elapsed/len(inventory)*3600,
                'request_count':len(models),'request_statuses':dict(collections.Counter(str(r['status']) for r in models)),
                'provider_inflight_peak':provider_peak,'p50_total_s':statistics.median(times),'p95_total_s':percentile(times,.95),
                'gpu_rpc_hold_sum_s':busy,'gpu_rpc_queue_sum_s':sum(op['queue_s'] for op in gpu_ops),
                'ten_second_completion_bins':dict(bins),'pool':pool.capacity(),'scheduler':scheduler.capacity(),
                'failures':dict(collections.Counter(str(r['error']) for r in records if r['status']!='succeeded'))}
            save(out/(label+'-summary.json'),summary)
            save(out/(label+'-results.json'),records)
            save(out/(label+'-frames.json'),frames)
            save(out/(label+'-gpu-ops.json'),gpu_ops)
            save(out/(label+'-provider-timeline.json'),provider_events)
            summaries.append(summary);save(out/'summary.json',{'warmup_s':warm_s,'phases':summaries,'released':False})
            print(json.dumps({'phase':label,'cap':cap,'tasks':count,'valid':valid,'seconds':elapsed,'http_peak':provider_peak}),flush=True)
    finally:
        for client in clients.values():
            await client.close()
        for body in bodies:
            try:release.append(await body.close())
            except Exception as error:release.append({'pid':body.process.pid,'error_type':type(error).__name__})
        save(out/'release.json',release)
        if (out/'summary.json').exists():
            summary=json.loads((out/'summary.json').read_text());summary['released']=len(release)==len(bodies) and all(r.get('body_acknowledged') and r.get('process_exit')==0 for r in release);save(out/'summary.json',summary)


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--config',required=True);parser.add_argument('--output',required=True)
    asyncio.run(main(parser.parse_args()))
