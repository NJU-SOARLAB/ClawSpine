"""Small source-bound paired-count projection and fail-closed prose publication boundary."""
import hashlib,json,re
from pathlib import Path


def packet(root,path=None):
 root=Path(root).resolve()
 unavailable={'status':'unavailable','scope':'paired_navigation','facts':[]}
 if not path:return {**unavailable,'reason':'explicit_paired_navigation_source_required'}
 p=(root/path).resolve()
 try:p.relative_to(root/'control/habitat')
 except ValueError:return {**unavailable,'reason':'unsupported_source'}
 try:
  source=p.read_bytes();v=json.loads(source)
 except (OSError,ValueError):return {**unavailable,'reason':'missing_or_invalid_source'}
 if not isinstance(v,dict):return {**unavailable,'reason':'unsupported_source_shape'}
 summary=v.get('summary',v);planned=v.get('planned');facts=[]
 if not isinstance(summary,dict):return {**unavailable,'reason':'unsupported_source_shape'}
 def add(metric,count,denominator,dimension):
  if type(count)is not int or type(denominator)is not int or not 0<=count<=denominator or denominator<=0:return
  facts.append({'metric':metric,'count':count,'denominator':denominator,'percent':100*count/denominator,'dimension':dimension})
 for state,count in v.get('terminal_statuses',{}).items():add('lifecycle.'+state,count,planned,'lifecycle')
 for model,m in summary.get('per_model',{}).items():
  for arm,a in m.get('arms',{}).items():add('semantic_success.'+model+'.'+arm,a.get('verified_successes'),a.get('assigned'),'semantic_success')
 for field in ('finished','valid'):add('coverage.'+field,summary.get(field),planned,'coverage')
 if not facts:return {**unavailable,'reason':'no_supported_paired_counts'}
 return {'status':'source_bound','scope':'paired_navigation','source_path':str(p.relative_to(root)),'source_sha256':hashlib.sha256(source).hexdigest(),
  'source_at':v.get('at'),'facts':facts,'interpretation':'Lifecycle completion is not semantic success. Rates retain assigned denominator; incomplete coverage is explicit. No promotion inference.'}

def validate(result,evidence):
 errors=[];claims=result.get('statistics');facts={f['metric']:f for f in evidence.get('facts',[])}
 if evidence.get('status')!='source_bound' or not facts:errors.append('source_evidence_unavailable')
 if not isinstance(claims,list) or not claims:errors.append('missing_structured_statistics')
 else:
  if {c.get('metric') for c in claims if isinstance(c,dict)}!=set(facts):errors.append('incomplete_or_unknown_metric_set')
  if len(claims)!=len(facts):errors.append('duplicate_or_missing_metrics')
  for c in claims:
   if not isinstance(c,dict):errors.append('invalid_claim');continue
   expected=facts.get(c.get('metric'))
   if not expected or any(c.get(k)!=expected[k] for k in ('count','denominator','dimension')):errors.append('count_or_semantic_dimension_conflict');continue
   if type(c.get('percent')) not in (int,float) or not __import__('math').isfinite(c['percent']) or abs(c['percent']-expected['percent'])>1e-8:errors.append('rate_conflict')
   if c.get('source_sha256')!=evidence.get('source_sha256'):errors.append('source_binding_conflict')
 # Diagnose the actual failed sample independently of its absent structured contract.
 text=result.get('summary','').lower()
 for state in ('completed','timeout','model_incomplete'):
  match=re.search(r'\b'+state.replace('_','[-_]')+r'\s*=\s*(\d+)\s*/\s*(\d+)',text)
  expected=facts.get('lifecycle.'+state)
  if match and expected and (int(match[1]),int(match[2]))!=(expected['count'],expected['denominator']):errors.append('prose_lifecycle_count_conflict:'+state)
 if 'completion rates: qwen' in text:errors.append('prose_semantic_success_mislabeled_completion')
 return {'structured_status':'passed' if not errors else 'failed','errors':sorted(set(errors)),
  'prose_status':'unverified_requires_astra','publication':'deterministic_counts_only','source_path':evidence.get('source_path'),'source_sha256':evidence.get('source_sha256')}

def scoped_packet(root,context):
 # Only caller-selected paired evidence; never silently substitute latest Habitat data.
 for key in ('review_request','automatic_review_request','previous_result'):
  request=context.get(key,{})
  if request.get('task_kind',request.get('next_task_kind'))!='analysis':continue
  paths=request.get('evidence_paths') or []
  candidates=[p for p in paths if isinstance(p,str) and p.startswith('control/habitat/') and p.endswith(('/live-comparison.json','/final-decision.json'))]
  return packet(root,candidates[0]) if len(candidates)==1 else packet(root)
 return packet(root)

def safe_result(result,evidence,raw_path=None,validation_path=None):
 verdict=validate(result,evidence)
 lines=[f"{f['metric']}={f['count']}/{f['denominator']} ({f['percent']:.2f}%)" for f in evidence.get('facts',[])]
 summary=('Deterministic source-bound statistics: '+'; '.join(lines)+'. ') if lines else 'No source-bound statistics available. '
 summary+='Terra prose is unverified; scientific interpretation requires Astra. Lifecycle completion and semantic success are distinct.'
 requested=result.get('next_task_kind')
 code=requested in {'development','repair'}
 pure=(verdict['structured_status']=='passed' and result.get('analysis_scope')=='purely_statistical'
       and requested in {'analysis','coordination'} and not result.get('needs_user') and not result.get('blocker'))
 next_kind='development' if code else requested if pure else 'science'
 paths=[p for p in (raw_path,validation_path,evidence.get('source_path')) if p]
 verdict['handoff_status']='preserved_unverified';verdict['astra_review_required']=not pure
 handoff={'requested_next_task_kind':requested,'raw_result_path':raw_path,'validation_path':validation_path,
  'provenance_status':'raw actions, dependency and evidence are preserved but unverified',
  'review_instruction':'Read the complete raw handoff and validation before acting; Astra verifies external dependencies and scientific interpretation.'}
 return {**result,'summary':summary,'next_task_kind':next_kind,
  'next_actions':result.get('next_actions',[]),
  'evidence_paths':list(dict.fromkeys(paths+result.get('evidence_paths',[]))),
  'needs_user':result.get('needs_user',False),'blocker':result.get('blocker'),
  'analysis_handoff':handoff,'work_remaining':result.get('work_remaining',True) if pure else True},verdict
