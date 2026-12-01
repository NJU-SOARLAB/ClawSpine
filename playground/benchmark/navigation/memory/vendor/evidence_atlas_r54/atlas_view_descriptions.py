"""Additional source-bound semantics for already retained alternate object views."""
import json
import math
from pathlib import Path
from atlas_enrichment import DESCRIPTION_SCHEMA
from providers import instance_describer as qwen_vlm_describer, runtime


def enrich_alternates(nodes, frames, out, frame_count, timer):
    started = timer.snapshot()['method_compute_seconds']
    report = {'role': 'builder.captioner', 'resource': 'instance_language',
              'requested_model': runtime().model, 'operation': 'vision_chat',
              'max_images': 2, 'max_tokens': 128, 'served_models': [],
              'attempted_calls': 0, 'successful_calls': 0, 'uncertain_calls': 0,
              'failed_calls': 0, 'reported_request_latency_seconds': 0.,
              'usage': {}, 'errors': [], 'method_compute_stop_seconds': float("inf"),
              'stopped_for_compute_budget': False, 'status': 'not_scheduled'}

    def finish():
        report['stage_method_compute_seconds'] = timer.snapshot()['method_compute_seconds'] - started
        report['method_compute_stop_seconds']=None
        return report

    with timer.phase('method_compute'):
        selected = [n for n in nodes if n.get('visual_description') and n.get('alternate_view')]
        selected.sort(key=lambda n: math.log1p(len(n['observations'])) * n['max_confidence'], reverse=True)
        fs = {f['id']: f for f in frames}
        report['planned_calls'] = min(1,len(selected))
    if not selected:
        return finish()
    if timer.snapshot()['method_compute_seconds'] >= report['method_compute_stop_seconds']:
        report.update(status='budget_exhausted', stopped_for_compute_budget=True)
        return finish()
    try:
        with timer.phase('initialization'):
            describer = qwen_vlm_describer(max_images=2, timeout_seconds=45.)
    except Exception as exc:
        report.update(status='unavailable', errors=[type(exc).__name__])
        return finish()
    report['status'] = 'ok'
    consecutive_errors = 0
    for node in selected[:1]:
        if timer.snapshot()['method_compute_seconds'] >= report['method_compute_stop_seconds']:
            report['stopped_for_compute_budget'] = True
            break
        with timer.phase('method_compute'):
            alt = node['alternate_view']
            prompt = (
                'The first image is a target crop. The second image is its scene context; '
                f"the target box is {alt['source_box_xyxy_normalized']} in normalized [left,top,right,bottom] coordinates. "
                'Describe the target identity, distinctive visible attributes, and immediate visible surroundings '
                'in at most 45 words. If it is a broad region rather than one object, state that. '
                'Do not guess unreadable text, hidden parts, or unseen relations. Mark uncertain when the target '
                'cannot be identified reliably. Return the requested JSON.'
            )
            report['attempted_calls'] += 1
            try:
                result = describer.describe([Path(out) / alt['image_path'],
                                             Path(out) / fs[alt['frame_id']]['image_path']],
                                            prompt, options={'max_tokens': 128}, response_schema=DESCRIPTION_SCHEMA)
                report['reported_request_latency_seconds'] += float(result.latency_seconds or 0.)
                if result.model and result.model not in report['served_models']:
                    report['served_models'].append(result.model)
                for key in ('prompt_tokens', 'completion_tokens', 'total_tokens'):
                    value = (result.usage or {}).get(key)
                    if isinstance(value, (int, float)):
                        report['usage'][key] = report['usage'].get(key, 0) + value
                value = json.loads(result.text)
                if not isinstance(value, dict) or not isinstance(value.get('description'), str) or not isinstance(value.get('uncertain'), bool):
                    raise ValueError('invalid structured visual description')
                description = value['description'].strip()
                if not description:
                    raise ValueError('empty visual description')
                alt['visual_description'] = {'text': description, 'uncertain': value['uncertain'],
                                             'frame_id': alt['frame_id'], 'time_seconds': alt['time_seconds']}
                report['successful_calls'] += 1
                report['uncertain_calls'] += int(value['uncertain'])
                consecutive_errors = 0
            except Exception as exc:
                report['failed_calls'] += 1
                report['errors'].append(type(exc).__name__)
                report['status'] = 'partial' if report['successful_calls'] else 'failed'
                consecutive_errors += 1
                if not isinstance(exc, (ValueError, json.JSONDecodeError)) or consecutive_errors >= 3:
                    break
    return finish()
