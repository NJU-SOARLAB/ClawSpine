"""Budgeted semantic evidence consolidation from existing object/view links."""
import json
import math
from pathlib import Path
import numpy as np
from providers import instance_describer as qwen_vlm_describer, runtime


DESCRIPTION_SCHEMA = {
    'type':'object',
    'properties':{'description':{'type':'string'},'uncertain':{'type':'boolean'}},
    'required':['description','uncertain'],
    'additionalProperties':False,
}


def select_targets(nodes,vectors,frame_count):
    order=sorted(range(len(nodes)),key=lambda i:math.log1p(len(nodes[i]['observations']))*nodes[i]['max_confidence'],reverse=True)
    positions=np.asarray([n['center'] for n in nodes])
    selected=[]
    limit=min(len(nodes),math.ceil(.1*frame_count))
    for i in order:
        if selected and np.any((np.linalg.norm(positions[selected]-positions[i],axis=1)<.3)&
                               ((vectors[selected]@vectors[i])>.9)):
            continue
        selected.append(i)
        if len(selected)>=limit:
            break
    return selected


def enrich(nodes,vectors,frames,out,frame_count,timer):
    started_compute=timer.snapshot()['method_compute_seconds']
    report={'role':'builder.captioner','resource':'instance_language',
            'requested_model':runtime().model,'operation':'vision_chat',
            'max_images':2,'max_tokens':128,'served_models':[],
            'attempted_calls':0,'successful_calls':0,'uncertain_calls':0,'failed_calls':0,
            'reported_request_latency_seconds':0.,'usage':{},'errors':[],
            'method_compute_stop_seconds':float("inf"),'stopped_for_compute_budget':False,
            'status':'not_scheduled'}
    def finish():
        report['stage_method_compute_seconds']=timer.snapshot()['method_compute_seconds']-started_compute
        report['method_compute_stop_seconds']=None
        return report
    with timer.phase('method_compute'):
        selected=select_targets(nodes,vectors,frame_count)
        fs={f['id']:f for f in frames}
        report['planned_calls']=min(2,len(selected))
    if not selected:
        return finish()
    if timer.snapshot()['method_compute_seconds']>=report['method_compute_stop_seconds']:
        report.update(status='budget_exhausted',stopped_for_compute_budget=True)
        return finish()
    try:
        with timer.phase('initialization'):
            describer=qwen_vlm_describer(max_images=2,timeout_seconds=45.)
    except Exception as exc:
        report.update(status='unavailable',errors=[type(exc).__name__])
        return finish()
    report['status']='ok'
    consecutive_errors=0
    for i in selected[:2]:
        if timer.snapshot()['method_compute_seconds']>=report['method_compute_stop_seconds']:
            report['stopped_for_compute_budget']=True
            break
        with timer.phase('method_compute'):
            n=nodes[i]
            obs=next(o for o in n['observations'] if o['frame_id']==n['best_frame'])
            prompt=(
                'The first image is a target crop. The second image is its scene context; '
                f"the target box is {obs['box_xyxy_normalized']} in normalized [left,top,right,bottom] coordinates. "
                'Describe the target identity, distinctive visible attributes, and immediate visible surroundings '
                'in at most 45 words. If it is a broad region rather than one object, state that. '
                'Do not guess unreadable text, hidden parts, or unseen relations. Mark uncertain when the target '
                'cannot be identified reliably. Return the requested JSON.'
            )
            report['attempted_calls']+=1
            try:
                result=describer.describe([Path(out)/'evidence/crops'/f"{n['id']}.jpg",
                                          Path(out)/fs[n['best_frame']]['image_path']],
                                         prompt,options={'max_tokens':128},response_schema=DESCRIPTION_SCHEMA)
                report['reported_request_latency_seconds']+=float(result.latency_seconds or 0.)
                if result.model and result.model not in report['served_models']:
                    report['served_models'].append(result.model)
                for key in ('prompt_tokens','completion_tokens','total_tokens'):
                    value=(result.usage or {}).get(key)
                    if isinstance(value,(int,float)):
                        report['usage'][key]=report['usage'].get(key,0)+value
                value=json.loads(result.text)
                if not isinstance(value,dict) or not isinstance(value.get('description'),str) or not isinstance(value.get('uncertain'),bool):
                    raise ValueError('invalid structured visual description')
                description=value['description'].strip()
                if not description:
                    raise ValueError('empty visual description')
                n['visual_description']={'text':description,'uncertain':value['uncertain'],
                                         'frame_id':n['best_frame'],'time_seconds':n['best_time']}
                report['successful_calls']+=1
                report['uncertain_calls']+=int(value['uncertain'])
                consecutive_errors=0
            except Exception as exc:
                report['failed_calls']+=1
                report['errors'].append(type(exc).__name__)
                report['status']='partial' if report['successful_calls'] else 'failed'
                consecutive_errors+=1
                # Record unavailable inference rather than hiding a model fallback.
                if not isinstance(exc,(ValueError,json.JSONDecodeError)) or consecutive_errors>=3:
                    break
    return finish()
