"""Real GPU + token-wait infra experiment, never a scored native DSH trial.

Fixed scene/actions make phases comparable. Provider output only reports the
visible frame; it does not select robot actions or stand in for the tested agent.
"""
import argparse
import signal
import asyncio
import collections
import dataclasses
import hashlib
import json
import os
from pathlib import Path
import statistics
import subprocess
import sys
import time
import urllib.error
import urllib.request

from tools.rsi_infra import AdapterCapabilities, InfraScheduler, TaskSpec


def save(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def percentile(values, fraction):
    return sorted(values)[min(len(values)-1, int(fraction*(len(values)-1)))] if values else None


async def drain_on_cancel(awaitable):
    """Do not release a resource while an uncancellable RPC/thread still runs."""
    task = asyncio.ensure_future(awaitable)
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        try:
            await asyncio.shield(task)
        except Exception:
            pass
        raise


class Body:
    def __init__(self, process, log):
        self.process, self.log = process, log
        self.healthy = True

    @classmethod
    async def start(cls, python, config_path, out, index, script_name="habitat_process.py"):
        log = (out / ('body-%d.log' % index)).open('wb')
        process = await asyncio.create_subprocess_exec(
            python, str(Path(__file__).with_name(script_name)), str(config_path),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=log,
            limit=2*1024*1024)
        body = cls(process, log)
        try:
            body.ready = await body.read()
            if not body.ready.get('ready'):
                raise RuntimeError('HABITAT_FIXTURE_NOT_READY')
            return body
        except BaseException:
            if process.returncode is None:
                process.kill()
                await process.wait()
            log.close()
            raise

    async def read(self):
        while True:
            line = await asyncio.wait_for(self.process.stdout.readline(), timeout=240)
            if not line:
                raise RuntimeError('HABITAT_FIXTURE_EXITED')
            try:
                value = json.loads(line)
                if isinstance(value, dict):
                    if 'error' in value:
                        self.log.write(line); self.log.flush()
                        raise RuntimeError(value['error'])
                    return value
            except json.JSONDecodeError:
                self.log.write(line)

    async def rpc(self, value):
        async def exchange():
            try:
                self.process.stdin.write((json.dumps(value)+'\n').encode())
                await self.process.stdin.drain()
                return await self.read()
            except BaseException:
                self.healthy = False
                if self.process.returncode is None:
                    self.process.kill()
                    await self.process.wait()
                raise
        return await drain_on_cancel(exchange())

    async def close(self):
        released = False
        try:
            if self.process.returncode is None:
                released = bool((await self.rpc({'method':'close'})).get('released'))
                await asyncio.wait_for(self.process.wait(), timeout=15)
        finally:
            if self.process.returncode is None:
                self.process.kill()
                await self.process.wait()
            self.log.close()
        return {'pid': self.process.pid, 'body_acknowledged': released,
                'process_exit': self.process.returncode}


def call_provider(route, secret, image, request_id):
    schema = {'type':'function','function':{
        'name':'report_frame','description':'Report the current visible fixture frame; does not actuate a robot.',
        'parameters':{'type':'object','properties':{'description':{'type':'string'}},
                      'required':['description'],'additionalProperties':False}}}
    payload = {'model':route['model'], 'temperature':0, 'max_tokens':256,
               'tools':[schema], 'tool_choice':{'type':'function','function':{'name':'report_frame'}},
               'messages':[{'role':'user','content':[
                   {'type':'text','text':'Infrastructure transport fixture '+request_id+'. Describe only this current image in at most 8 English words using report_frame. This is not navigation scoring.'},
                   {'type':'image_url','image_url':{'url':'data:image/png;base64,'+image}}]}]}
    if route['id']=='deepseek_direct':
        payload['thinking']={'type':'disabled'}
    else:
        payload['enable_thinking']=False
    wire=json.dumps(payload,separators=(',',':')).encode()
    request=urllib.request.Request(route['base_url'].rstrip('/')+'/chat/completions', data=wire,
                                  headers={'Content-Type':'application/json','Authorization':'Bearer '+secret})
    start=time.monotonic()
    receipt={'route':route['id'],'request_id':request_id,'configured_model':route['model'],
             'payload_bytes':len(wire),'started_epoch':time.time(),'status':None,'valid_tool':False}
    try:
        with urllib.request.urlopen(request,timeout=90) as response:
            raw=response.read()
            receipt['status']=response.status
            data=json.loads(raw)
            receipt['response_model']=data.get('model')
            receipt['provider_request_id']=data.get('id')
            receipt['usage']=data.get('usage')
            choices=data.get('choices') or []
            receipt['finish_reasons']=[choice.get('finish_reason') for choice in choices]
            calls=choices[0].get('message',{}).get('tool_calls',[]) if choices else []
            if len(calls)==1 and calls[0]['function']['name']=='report_frame':
                args=json.loads(calls[0]['function']['arguments'])
                receipt['valid_tool']=isinstance(args.get('description'),str) and bool(args['description'])
    except urllib.error.HTTPError as error:
        receipt['status']=error.code
        receipt['retry_after']=error.headers.get('Retry-After')
        error.read()  # Do not log response bodies or credentials.
    except Exception as error:
        receipt['error_type']=type(error).__name__
    receipt['elapsed_s']=time.monotonic()-start
    return receipt


async def main(args):
    loop=asyncio.get_running_loop()
    owner=asyncio.current_task()
    loop.add_signal_handler(signal.SIGTERM,owner.cancel)
    config=json.loads(Path(args.config).read_text())
    out=Path(args.output);out.mkdir(parents=True,exist_ok=False)
    inventory=subprocess.check_output(['nvidia-smi','--query-gpu=index,uuid,pci.bus_id,name,memory.total',
                                      '--format=csv,noheader,nounits'],text=True).strip().splitlines()
    expected=os.environ.get('NVIDIA_VISIBLE_DEVICES','')
    if len(inventory)!=1 or not expected.startswith('GPU-') or len(expected.split(','))!=1 or expected != inventory[0].split(',')[1].strip():
        raise RuntimeError('DEMO_REQUIRES_VERIFIED_SINGLE_GPU')
    save(out/'gpu-identity.json',{'inventory':inventory,'expected':expected,'job_id':os.environ.get('MD_AK_JOB_ID'),
         'sample_scope':'device level, unique visible UUID; not GPU kernel timings',
         'source_sha256':config['source_sha256'],'unscored_fixture':True})
    secrets=json.loads(Path(config['credential_file']).read_text()) if config.get('credential_file') else {}
    body_config=out/'body-config.json';save(body_config,{'env_path':config['env_path']})
    bodies=[];release=[]
    warm=time.monotonic()
    try:
        for i in range(config['pool_size']):
            bodies.append(await Body.start(config['habitat_python'],body_config,out,i))
        warm_elapsed=time.monotonic()-warm
        save(out/'warmup.json',{'seconds':warm_elapsed,'bodies':[b.ready for b in bodies]})
        pool=asyncio.Queue()
        for b in bodies:pool.put_nowait(b)
        frame_baselines={}; phases=[]
        for phase_index,phase in enumerate(config['phases']):
            label=phase['name'];records=[];owned={}
            async def execute(spec,ctx):
                body=await pool.get();owned[spec.task_id]=body
                async with ctx.resource('gpu'):
                    await body.rpc({'method':'begin','task_id':spec.task_id})
                frames=[];responses=[]
                for iteration in range(phase['turns']):
                    async with ctx.resource('gpu'):
                        row=await body.rpc({'method':'step','task_id':spec.task_id})
                    if row['task_id']!=spec.task_id or row['sequence']!=iteration+1:
                        raise RuntimeError('FRAME_SEQUENCE_MISMATCH')
                    if row['rgb_std']<1 or row['depth_finite']<1:
                        raise RuntimeError('UNUSABLE_RENDER')
                    baseline=frame_baselines.setdefault(iteration+1,row['rgb_sha256'])
                    if row['rgb_sha256']!=baseline:
                        raise RuntimeError('FIXED_ACTION_FRAME_MISMATCH')
                    image=row.pop('image_base64')
                    if iteration==0 and not (out/'example-frame.png').exists():
                        import base64
                        (out/'example-frame.png').write_bytes(base64.b64decode(image))
                    row['phase']=label;records.append(row);frames.append(row)
                    if phase['provider']=='fixed_wait':
                        await ctx.run_provider('provider',asyncio.sleep,phase['delay_s'])
                    else:
                        route=config['routes'][phase['provider']]
                        receipt=await ctx.run_provider('provider',lambda: drain_on_cancel(asyncio.to_thread(call_provider,
                                 route,secrets[phase['provider']],image,spec.task_id+'-'+str(iteration))))
                        responses.append(receipt)
                        if receipt['status']!=200 or not receipt['valid_tool']:
                            return {'frames':frames,'provider_receipts':responses,'transport_valid':False}
                return {'frames':frames,'provider_receipts':responses,'transport_valid':True}

            async def cleanup(spec,ctx):
                body=owned.pop(spec.task_id,None)
                if body is not None:
                    if not body.healthy:
                        raise RuntimeError('FIXTURE_BODY_QUARANTINED')
                    pool.put_nowait(body)
                    ctx.emit('resident_returned',pid=body.process.pid)

            scheduler=InfraScheduler(execute,max_active_episodes=phase['active'],
                provider_limits={'provider':phase['inflight']},resource_limits={'gpu':1},
                adapter=AdapterCapabilities('step_driven',True),cleanup=cleanup)
            specs=[TaskSpec(label+'-h%d-t%d'%(g,j),'hypothesis-%d'%g,label+'-%d-%d'%(g,j))
                   for g in range(10) for j in range(phase['tasks_per_group'])]
            scheduler.submit_many(specs)
            gpu_path=out/(label+'-gpu.csv')
            monitor=subprocess.Popen(['nvidia-smi','--query-gpu=timestamp,uuid,utilization.gpu,utilization.memory,memory.used,power.draw',
                                      '--format=csv,noheader,nounits','--loop-ms=200','--filename='+str(gpu_path)],
                                     stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            start=time.monotonic();epoch=time.time()
            try:results=await scheduler.run()
            finally:
                monitor.terminate()
                try:monitor.wait(timeout=5)
                except subprocess.TimeoutExpired:monitor.kill();monitor.wait()
            elapsed=time.monotonic()-start
            encoded=[dataclasses.asdict(result) for result in results]
            valid=sum(x['status']=='succeeded' and x['output'].get('transport_valid',False) for x in encoded)
            durations=[x['metrics']['total_seconds'] for x in encoded]
            events=[dataclasses.asdict(e) for e in scheduler.events()]
            gpu_seconds=sum(x['step_readback_wall_s'] for x in records)
            result={'phase':phase,'started_epoch':epoch,'elapsed_s':elapsed,'tasks':len(specs),
                    'valid_tasks':valid,'render_steps':len(records),'step_readback_wall_s':gpu_seconds,
                    'tasks_per_second':valid/elapsed,'task_total_p50_s':statistics.median(durations),
                    'task_total_p95_s':percentile(durations,.95),'capacity':scheduler.capacity(),
                    'warmup_excluded_s':warm_elapsed,'all_residents_returned':len(owned)==0 and pool.qsize()==len(bodies)}
            save(out/(label+'-results.json'),encoded);save(out/(label+'-events.json'),events)
            save(out/(label+'-summary.json'),result);phases.append(result)
            save(out/'summary.json',{'phases':phases,'warmup_s':warm_elapsed,'released':False})
            print(json.dumps({'phase':label,'valid':valid,'tasks':len(specs),'elapsed_s':elapsed,'steps':len(records)}),flush=True)
    finally:
        for body in bodies:
            try:release.append(await body.close())
            except Exception as error:release.append({'pid':body.process.pid,'error_type':type(error).__name__})
        save(out/'release.json',release)
        if (out/'summary.json').exists():
            value=json.loads((out/'summary.json').read_text())
            value['released']=len(release)==len(bodies) and all(x.get('body_acknowledged') and x.get('process_exit')==0 for x in release)
            save(out/'summary.json',value)


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config',required=True);parser.add_argument('--output',required=True)
    asyncio.run(main(parser.parse_args()))
