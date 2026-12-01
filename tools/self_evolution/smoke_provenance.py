"""Bounded public evidence projection; never an actor/task verdict or file reader."""
import hashlib
import math
import re


def digest(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def clip_fields(value, keys, limit=2000):
    """Retain original text metadata across collector and adapter clipping."""
    if not isinstance(value, dict):
        return {}
    out, meta = {}, {}
    upstream = value.get('_text_projection', {})
    for key in keys:
        if key not in value:
            continue
        item = value[key]
        if isinstance(item, str):
            out[key] = item[:limit]
            record = {'original_characters': len(item), 'shown_characters': len(out[key]),
                      'sha256': digest(item), 'truncated': len(item) > limit}
            prior = upstream.get(key) if isinstance(upstream, dict) else None
            if (isinstance(prior, dict) and type(prior.get('original_characters')) is int
                    and prior['original_characters'] >= len(item)
                    and re.fullmatch(r'[0-9a-f]{64}', str(prior.get('sha256', '')))
                    and type(prior.get('truncated')) is bool):
                record.update(original_characters=prior['original_characters'], sha256=prior['sha256'],
                              truncated=prior['truncated'] or len(item) > limit)
            if record['truncated']: meta[key] = record
        elif item is None or type(item) in (bool, int, float):
            out[key] = item
        elif isinstance(item, list):
            out[key] = [x[:500] if isinstance(x, str) else x for x in item[:32]
                        if x is None or type(x) in (str, bool, int, float)]
            meta[key] = {'original_items': len(item), 'shown_items': len(out[key]),
                         'truncated': len(item) != len(out[key]) or any(isinstance(x, str) and len(x) > 500 for x in item[:32])}
    if meta:
        out['_text_projection'] = meta
    return out


def short(value, limit=256):
    return value if isinstance(value, str) and len(value) <= limit else None


def relative_image(value):
    # Descriptive paths only: never open or join them. Refuse absolute/traversal paths.
    if not isinstance(value, str) or not re.fullmatch(r'evidence/(?:frames|crops)/[A-Za-z0-9_.-]{1,128}\.(?:jpg|jpeg|png)', value):
        return None
    return value


def attachment(value):
    if not isinstance(value, dict) or not re.fullmatch(r'sha256:[0-9a-f]{64}', str(value.get('attachmentId', ''))):
        return None
    if value.get('mediaType') not in ('image/png', 'image/jpeg'):
        return None
    if not all(type(value.get(k)) is int and 0 < value[k] <= 100000000 for k in ('width', 'height', 'bytes')):
        return None
    name = short(value.get('name'), 128)
    if not name or '/' in name or '\\' in name:
        return None
    return {k: value[k] for k in ('attachmentId', 'mediaType', 'width', 'height', 'bytes', 'name')}


def memory_projection(memory_results, events, wire):
    """Join original public result metadata to its actual image blocks, no private fields."""
    calls, results = {}, {}
    for event in events:
        data = event.get('data', {})
        if event.get('type') == 'tool/call':
            calls[data.get('callId')] = event.get('seq') if type(event.get('seq')) is int else None
        elif event.get('type') == 'tool/result':
            for block in data.get('message', {}).get('content', []):
                if block.get('type') == 'tool-result':
                    results[block.get('toolCallId')] = (event.get('seq') if type(event.get('seq')) is int else None, block)
    projected = []
    source = memory_results if isinstance(memory_results, list) else []
    for entry in source[:16]:
        if not isinstance(entry, dict):
            continue
        cid = entry.get('call_id'); seq, block = results.get(cid, (None, {}))
        refs = [attachment(x.get('attachment', x)) for x in block.get('content', []) if x.get('type') == 'image']
        deliveries = entry.get('image_delivery', [])
        deliveries = deliveries if isinstance(deliveries, list) else []
        matches = entry.get('results', [])
        matches = matches if isinstance(matches, list) else []
        frames = []
        for row in matches[:64]:
            if not isinstance(row, dict):
                continue
            frame = {k: short(row.get(k)) for k in ('frame_id', 'image_frame_id', 'entity_id', 'observation_id', 'mapping') if short(row.get(k)) is not None}
            path = relative_image(row.get('image_path'))
            if path: frame['image_path'] = path
            if type(row.get('time_seconds')) in (int, float) and math.isfinite(row['time_seconds']):
                frame['time_seconds'] = row['time_seconds']
            if frame: frames.append(frame)
        images = []
        for i, ref in enumerate(refs[:64]):
            if ref is None:
                images.append({'ordinal': i + 1, 'reference_valid': False}); continue
            delivery = deliveries[i] if i < len(deliveries) and isinstance(deliveries[i], dict) else {}
            path = relative_image(delivery.get('relative_path'))
            joined = bool(len(refs) == len(deliveries) and path and path.rsplit('/', 1)[-1] == ref['name']
                          and delivery.get('width') == ref['width'] and delivery.get('height') == ref['height'])
            requests = [q for q in wire if isinstance(q, dict) and q.get('http_status') == 200
                        and not q.get('cancellation_reason') and ref['attachmentId'][7:] in q.get('image_sha256s', [])]
            images.append({'ordinal': i + 1, 'reference_valid': True, 'attachment': ref,
                           'delivery_join': 'ordinal_name_dimensions' if joined else 'unresolved',
                           'relative_path': path if joined else None,
                           'image_kind': 'full_frame' if joined and path.startswith('evidence/frames/') else 'crop' if joined else 'unresolved',
                           'HTTP200_request_hashes': [q['request_sha256'] for q in requests[:8] if re.fullmatch(r'[0-9a-f]{64}', str(q.get('request_sha256', '')))],
                           'matching_request_count': len(requests)})
        projected.append({'tool': short(entry.get('tool')), 'call_id': short(cid), 'call_event_seq': calls.get(cid),
                          'result_event_seq': seq, 'snapshot_version': entry.get('snapshot_version') if type(entry.get('snapshot_version')) is int else None,
                          'is_error': bool(entry.get('is_error') or block.get('isError')),
                          'frame_records': frames, 'images': images,
                          'counts': {'frame_records': len(matches), 'image_blocks': len(refs), 'delivery_records': len(deliveries)},
                          'truncated': len(matches) > 64 or len(refs) > 64 or len(deliveries) > 64})
    return {'schema': 'smoke.public-memory-provenance.v1', 'calls': projected, 'call_count': len(source),
            'truncated': len(source) > 16 or any(x['truncated'] for x in projected),
            'semantics': 'Public returned frame metadata, image attachments and matching successful request hashes; not comprehension, target identity, task completion, source PNG/JPEG equality or a verdict. No local paths are opened.'}


def bounded_provenance(value):
    """Re-project only known fields at the adapter boundary; no arbitrary nested payload."""
    if not isinstance(value, dict) or value.get('schema') != 'smoke.public-memory-provenance.v1':
        return None
    # Reuse producer sanitizer by reconstructing only the public join inputs.
    entries, events, wire = [], [], []
    for call in value.get('calls', [])[:16] if isinstance(value.get('calls'), list) else []:
        if not isinstance(call, dict):continue
        images = call.get('images', []) if isinstance(call.get('images'), list) else []
        refs, delivery = [], []
        for image in images[:64]:
            if not isinstance(image, dict):continue
            ref = attachment(image.get('attachment'))
            refs.append({'type': 'image', 'attachment': ref or {}})
            path = relative_image(image.get('relative_path')) if image.get('delivery_join') == 'ordinal_name_dimensions' else None
            delivery.append({'relative_path': path, 'width': (ref or {}).get('width'), 'height': (ref or {}).get('height')})
            for h in image.get('HTTP200_request_hashes', [])[:8] if isinstance(image.get('HTTP200_request_hashes'), list) else []:
                if ref and re.fullmatch(r'[0-9a-f]{64}', str(h)):
                    wire.append({'http_status': 200, 'request_sha256': h, 'image_sha256s': [ref['attachmentId'][7:]]})
        cid=short(call.get('call_id'));entries.append({'tool': call.get('tool'), 'call_id': cid, 'snapshot_version':call.get('snapshot_version'), 'is_error':call.get('is_error'), 'results':call.get('frame_records', []), 'image_delivery':delivery})
        events.extend([{'type':'tool/call','seq':call.get('call_event_seq'),'data':{'callId':cid}}, {'type':'tool/result','seq':call.get('result_event_seq'),'data':{'message':{'content':[{'type':'tool-result','toolCallId':cid,'isError':call.get('is_error'),'content':refs}]}}}])
    out=memory_projection(entries,events,wire)
    for projected, original in zip(out['calls'], value.get('calls', [])[:16]):
        projected['truncated'] = projected['truncated'] or bool(original.get('truncated'))
        counts = original.get('counts', {})
        if isinstance(counts, dict):
            projected['upstream_counts'] = {k: counts[k] for k in ('frame_records','image_blocks','delivery_records') if type(counts.get(k)) is int and counts[k]>=0}
    out['truncated'] = bool(value.get('truncated')) or out['truncated'] or any(x['truncated'] for x in out['calls'])
    out['upstream_call_count'] = value.get('call_count') if type(value.get('call_count')) is int else None
    return out
