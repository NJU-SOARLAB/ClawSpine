"""Outer task policy. Never changes tested DSH/embedding identities."""
from pathlib import Path
import json
POLICY_VERSION='2026-09-18-user-role-policy-v1'
ROUTES={'development':('gpt-6-astra','high'),'repair':('gpt-6-astra','high'),
 'science':('gpt-6-astra','high'),'analysis':('gpt-5.6-terra','high'),
 'coordination':('gpt-5.6-sol','medium'), 'oversight':('gpt-6-astra','xhigh')}
ALIASES={'code':'development','implementation':'development','prompt':'development',
 'statistics':'analysis','expense':'analysis','logs':'analysis','sources':'analysis',
 'progress':'coordination','documentation':'coordination','procedure':'coordination',
 'hypothesis':'science','promotion':'science','evaluation':'science','complex_fault':'repair'}
SCRIPT_TASKS={'poll','collect','budget','metrics','feishu','media'}
def kind(value):
    if not isinstance(value,str):return 'development'
    value=ALIASES.get(value,value)
    return value if value in ROUTES or value in SCRIPT_TASKS else 'development'
def select(cfg,task_kind=None,research_effort=None):
    task_kind=kind(task_kind)
    if task_kind in SCRIPT_TASKS:raise ValueError('Deterministic task: no LLM dispatch')
    model,effort=ROUTES[task_kind]
    if research_effort:
        if task_kind!='science' or research_effort not in {'high','xhigh'}:
            raise ValueError('Only explicit science xhigh escalation; ultra is handled outside routine dispatcher with an explicit decomposed budget already authorized for that work')
        effort=research_effort
    return {**cfg,'task_kind':task_kind,'model':model,'reasoning_effort':effort,'routing_policy':POLICY_VERSION}
def session_key(stage,cfg):
    if cfg['task_kind']=='oversight':return stage+':oversight'
    return stage if cfg['model']=='gpt-6-astra' else stage+':'+cfg['task_kind']
def next_kind(result):
    if result.get('requires_code'):return 'development'
    if result.get('requires_science'):return 'science'
    return kind(result.get('next_task_kind'))
def role_prompt(cfg):
    if cfg['task_kind'] in {'analysis','coordination'}:
        return ('ROLE BOUNDARY: read-only evidence work. Do not edit code, scripts, tests, prompts, configuration, '
          'or frozen experiments; do not make scientific promotion decisions. Execute existing reviewed procedures only when the event explicitly authorizes their exact scope; otherwise do not launch jobs. '
          'Return your useful evidence/report in final JSON. If code/complex diagnosis is needed set '
          'next_task_kind=development; if hypothesis/evaluation/promotion judgment is needed set '
          'next_task_kind=science. Give exact bounded scope and evidence_paths in next_actions. '
          'For analysis, distinguish lifecycle completion from semantic success and validate arithmetic against named original counts using existing scripts. Unknown technical interpretation is an Astra handoff, not by itself a user-action blocker. ')
    return 'ROLE BOUNDARY: authorized engineering/science; preserve frozen evidence and current ownership. '
def observed_identity(home,sid):
    """Read only identity metadata for this owned SID, never content/reasoning/auth."""
    observed={}
    if not sid:return observed
    for path in sorted((Path(home)/'sessions').glob('*/*/*/*'+sid+'*.jsonl')):
        with path.open() as stream:
            for line in stream:
                try:event=json.loads(line)
                except ValueError:continue
                p=event.get('payload',{})
                if event.get('type')=='session_meta':
                    observed.update({k:p[k] for k in ('model_provider',) if k in p})
                if event.get('type')=='turn_context':
                    observed.update({k:p[k] for k in ('model','effort') if k in p})
    return observed
