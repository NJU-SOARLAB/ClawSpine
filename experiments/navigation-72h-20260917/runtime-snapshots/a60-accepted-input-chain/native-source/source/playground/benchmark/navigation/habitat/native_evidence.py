"""Strict prospective native-I/O evidence join; no execution or sensor scoring.

Actual DSH nested tool-result format. Old wire/name-only evidence stays UNKNOWN.
This checks I/O components only; even PASS does not establish full startup health.
"""
import hashlib,json
from pathlib import Path
from datetime import datetime
BINDING_KEYS=('run_id','attempt_id','trial_id','unit_id','job_id','session_id','runtime_source_sha256')
MEMORY_TOOLS={'search_objects','search_views','inspect_evidence','search_timeline'}
def need(ok,code):
 if not ok:raise ValueError(code)
def digest(raw):return hashlib.sha256(raw).hexdigest()
def bound(binding):
 p=Path(binding['path']);need(p.is_file() and p.stat().st_size<=32*1024*1024,'EVIDENCE_FILE_MISSING_OR_OVERSIZE')
 raw=p.read_bytes();need(digest(raw)==binding['sha256'],'EVIDENCE_HASH_CHANGED');return raw

def validate(expected,trace,wire,body,attachments,worker):
 try:
  wanted={k:expected[k] for k in BINDING_KEYS}
  need(all(isinstance(x,str) and x for x in wanted.values()),'IDENTITY_REQUIRED')
  need(expected['model'] in ('qwen3.8-flash','deepseek-v4.1-flash') and expected['provider']=='bailian-token-plan','EXACT_MODEL_PROVIDER_REQUIRED')
  need(trace['header']['id']==wanted['session_id'] and trace.get('hasMore') is False,'SESSION_OR_TRACE_INCOMPLETE')
  for artifact in (body,attachments,worker):need(artifact.get('binding')==wanted,'ARTIFACT_IDENTITY_MISMATCH')
  need(worker.get('model')==expected['model'] and worker.get('released') is True,'WORKER_NOT_RELEASED_OR_MODEL_CHANGED')
  need(wire and all(w.get('binding')==wanted and w.get('provider')==expected['provider'] and w.get('requested_model')==expected['model'] and w.get('response_model')==expected['model'] for w in wire),'WIRE_IDENTITY_MISMATCH')
  need(all(w.get('response_completed') is True and w.get('http_status') in range(200,300) and not w.get('error') and not w.get('provider_error') and not w.get('response_parse_error') and w.get('model_consistent') is True and w.get('response_id_consistent') is True and w.get('response_id') and w.get('response_sha256') and w.get('finish_reasons') and all(r in ('stop','tool_calls') for r in w['finish_reasons']) and (not w.get('stream') or w.get('stream_done') is True) for w in wire),'PROVIDER_RESPONSE_NOT_SUCCESSFUL')
  need(all(w.get('temperature')==0 and w.get('enable_thinking') is False and w.get('max_tokens')==8192 for w in wire),'GENERATION_SETTINGS_CHANGED')
  calls={};results={};images=[];model_responses=set();last_seq=-1
  for record in trace['records']:
   e=record.get('event',{});seq=e.get('seq');need(isinstance(seq,int) and seq>last_seq,'TRACE_SEQUENCE_INVALID');last_seq=seq
   d=e.get('data',{})
   if e.get('type')=='assistant/message':
    source=d['message']['source'];response=source['replayState']['response']
    need(source.get('kind')=='model' and source.get('model')==expected['model'] and source.get('provider')==expected['provider'] and response.get('model')==expected['model'] and response.get('provider')==expected['provider'],'ASSISTANT_MODEL_MISMATCH')
    need(response.get('stopReason') in ('stop','toolUse'),'ASSISTANT_RESPONSE_FAILED')
    model_responses.add(response['responseId'])
   elif e.get('type')=='tool/call':
    need(d['callId'] not in calls,'DUPLICATE_CALL');calls[d['callId']]=(d,seq)
   elif e.get('type')=='tool/result':
    m=d['message'];call=m['source']['callId'];need(call in calls and call not in results,'RESULT_CALL_JOIN_FAILED')
    original,call_seq=calls[call];need(call_seq in e.get('sourceEventSeqs',[]),'RESULT_SOURCE_SEQUENCE_MISMATCH')
    blocks=m['content'];need(len(blocks)==1 and blocks[0].get('type')=='tool-result' and blocks[0].get('toolCallId')==call and blocks[0].get('isError') is False,'TOOL_RESULT_ERROR_OR_UNSUPPORTED')
    content=blocks[0]['content'];texts=[p['text'] for p in content if p.get('type')=='text']
    if original['name'] in {'observe','navigation_act'}|MEMORY_TOOLS:
     need(len(texts)==1,'CANONICAL_TOOL_RESULT_REQUIRED');value=json.loads(texts[0]);need(isinstance(value,dict) and not value.get('error'),'TOOL_PAYLOAD_ERROR')
     if original['name'] in MEMORY_TOOLS:
      need(value.get('instance_model')==expected['model'] and isinstance(value.get('snapshot_version'),int) and value['snapshot_version']>=1 and isinstance(value.get('packet'),dict),'MEMORY_RESULT_NOT_VALID')
     results[call]=(original,value)
     if original['name'] in {'observe','navigation_act'}:
      need(value.get('unit_id')==wanted['unit_id'],'TOOL_UNIT_MISMATCH')
      images.extend((p['attachment'],value['observation_sequence'],e['time']) for p in content if p.get('type')=='image' and p['attachment'].get('name','').startswith('observation-'))
    else:results[call]=(original,{})
  need(model_responses and model_responses=={w['response_id'] for w in wire},'PROVIDER_ASSISTANT_RESPONSE_JOIN_FAILED')
  need(set(calls)==set(results),'UNFINISHED_TOOL_CALL')
  observations=[v for c,v in results.values() if c['name']=='observe'];actions=[(c,v) for c,v in results.values() if c['name']=='navigation_act']
  need(observations and actions and images,'OBSERVATION_ACTION_IMAGE_REQUIRED')
  need(any(v.get('memory_ingest',{}).get('admitted') is True for v in observations),'MEMORY_INGEST_NOT_ADMITTED')
  need(any(c['name'] in MEMORY_TOOLS for c,v in results.values()),'MEMORY_QUERY_NOT_COMPLETED')
  primitives=[x for x in body['records'] if x.get('event')=='primitive'];stopped=False
  for call,value in actions:
   args=json.loads(call['arguments']);inv=args['invocation_id'];action=args['action']
   need(value.get('invocation_id')==inv and isinstance(value.get('executed_primitives'),int) and value['executed_primitives']>0,'ACTION_FEEDBACK_MISSING')
   matched=[x for x in primitives if x.get('invocation_id')==inv and x.get('action')==action]
   need(len(matched)==value['executed_primitives'],'BODY_ACTION_JOIN_FAILED')
   stopped |= action=='STOP'
  need(stopped and any(json.loads(c['arguments'])['action']!='STOP' for c,v in actions),'MOTION_AND_STOP_REQUIRED')
  finals=[x for x in body['records'] if x.get('event')=='final'];need(len(finals)==1 and finals[0].get('released') is True and finals[0].get('unit_id')==wanted['unit_id'],'INDEPENDENT_RELEASE_REQUIRED')
  indexed={x['attachment_id']:x for x in attachments['items']};need(len(indexed)==len(attachments['items']),'DUPLICATE_ATTACHMENT')
  verified=set()
  for image,sequence,event_ms in images:
   item=indexed.get(image['attachmentId']);need(item and sequence in item.get('observation_sequences',[item.get('observation_sequence')]),'ATTACHMENT_STORE_JOIN_FAILED')
   raw=bound(item['file']);h=digest(raw);need(raw.startswith(b'\x89PNG\r\n\x1a\n') and len(raw)==image['bytes'],'ATTACHMENT_BYTES_MISMATCH')
   need(any(h in w.get('image_sha256s',[]) and datetime.fromisoformat(w['at'].replace('Z','+00:00')).timestamp()*1000>=event_ms for w in wire),'IMAGE_NOT_IN_SUCCESSFUL_LATER_REQUEST');verified.add(h)
  return {'status':'PASS','scope':'native_io_components_only','full_native_ready':False,'call_count':len(calls),'verified_images':len(verified),'reason':'same_probe_tool_action_attachment_provider_join'}
 except (KeyError,TypeError,ValueError,OSError,AttributeError) as e:
  # Only public symbolic reasons; raw provider/tool text remains private.
  reason=str(e) if isinstance(e,ValueError) and str(e).replace('_','').isalnum() and str(e).isupper() else 'MALFORMED_OR_INCOMPLETE_NATIVE_EVIDENCE'
  return {'status':'UNKNOWN','scope':'native_io_components_only','full_native_ready':False,'reason':reason}

def validate_bundle(expected,bindings):
 try:
  args={k:json.loads(bound(bindings[k])) for k in ('trace','wire','body','attachments','worker')}
  return validate(expected,**args)
 except (ValueError,KeyError,TypeError,OSError):return {'status':'UNKNOWN','full_native_ready':False,'reason':'NATIVE_BUNDLE_MISSING_OR_CHANGED'}
