"""Verify new diagnostic config using a pinned DEV input authority; never execute the old row."""
import copy,json,re
from pathlib import Path
from baseline_batch import verify_trial_config,read_bound,digest,validate_candidate,DEADLINE

def verify_diagnostic(path):
 t=json.loads(Path(path).read_text())
 def need(ok,code):
  if not ok:raise ValueError(code)
 need(t.get('schema')=='navigation.native-io-diagnostic.v1' and t.get('configuration_sha256')==digest({k:v for k,v in t.items() if k!='configuration_sha256'}),'DIAGNOSTIC_CONFIG_CHANGED')
 need(t.get('mode')=='unscored_diagnostic' and t.get('scored') is False and t.get('cohort')=='dev' and t.get('deadline')==DEADLINE,'DIAGNOSTIC_SCOPE_REQUIRED')
 need(t.get('startup_seconds')==180 and t.get('wall_seconds')==180 and t.get('cleanup_seconds')==60,'DIAGNOSTIC_BUDGET_CHANGED')
 need(t.get('model') in ('qwen3.8-flash','deepseek-v4.1-flash') and all(isinstance(t.get(k),str) and t[k].startswith('native-io-a17-') for k in ('attempt_id','trial_id','unit_id')),'DIAGNOSTIC_IDENTITY_REQUIRED')
 need(re.fullmatch('[a-f0-9]{64}',t.get('runtime_source_sha256','')) is not None,'DIAGNOSTIC_SOURCE_REQUIRED')
 # Reading the old config establishes only input provenance, never new admission.
 read_bound(t['input_authority'])
 original,_,_,unit,env=verify_trial_config(t['input_authority']['path'])
 need(original['cohort']=='dev' and original['model']==t['model'],'DIAGNOSTIC_INPUT_MODEL_SCOPE')
 need(t['runtime']==original['runtime'] and t['source_unit_sha256']==original['source_unit_sha256'] and t['suite']==original['suite'],'DIAGNOSTIC_INPUT_CHANGED')
 archive=read_bound(t['prior_trial_ids']);need(t['trial_id'] not in archive['trial_ids'],'DIAGNOSTIC_OLD_TRIAL_ID')
 schedule=read_bound(t['schedule_authority']);rows=schedule['instances']
 matches=[r for r in rows if r['trial_id']==t['trial_id']]
 need(len(rows)==2 and {r['model'] for r in rows}=={'qwen3.8-flash','deepseek-v4.1-flash'} and len({r['actor_uid'] for r in rows})==2 and len({r['unit_id'] for r in rows})==2,'DIAGNOSTIC_ISOLATION_REQUIRED')
 need(len(matches)==1 and all(t[k]==matches[0][k] for k in ('model','actor_uid','unit_id','input_authority')),'DIAGNOSTIC_SCHEDULE_CHANGED')
 need(schedule['gpus']==1 and schedule['wall_seconds']==900 and schedule['attempt_id']==t['attempt_id'] and schedule['run_id']==t['run_id'] and schedule['deadline']==DEADLINE,'DIAGNOSTIC_CEILING_CHANGED')
 candidate=read_bound(t['candidate_authority']);prompt=validate_candidate(candidate,scored=False)
 need(candidate['candidate_id']==t['candidate_id'] and candidate['runtime_source_sha256']==t['runtime_source_sha256'],'DIAGNOSTIC_CANDIDATE_CHANGED')
 need(t['memory_max_observations']==original['memory_max_observations'],'DIAGNOSTIC_MEMORY_BUDGET_CHANGED')
 unit=copy.deepcopy(unit);unit['unit_id']=t['unit_id']
 return t,candidate,prompt,unit,env
