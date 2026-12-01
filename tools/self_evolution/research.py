"""Explicit independent research tasks, using recorded public experiment facts."""
import hashlib
import json
from pathlib import Path
import shlex
import sys
import time

from .benchmark_progress import summarize
from .memory import BANKS
from .store import dump, epoch

LIMIT = 200


def _execution(config):
    return {k:v for k,v in config.get('research_agent',{}).get('execution',{}).items()
            if k in {'provider','model','profile','reasoning_effort'}}


def _memory(config):
    value=config.get('memory',{});path=value.get('config_file');settings={}
    if path:
        try:settings=json.loads(Path(path).read_text())
        except (OSError,ValueError):pass
    banks=settings.get('banks',value.get('banks',BANKS))
    bank_scopes={k:v for k,v in banks.items() if k in BANKS}
    return {'config_file':path,'bank_ids':list(bank_scopes.values()),'bank_scopes':bank_scopes,
            'state_dir':settings.get('state_dir',value.get('state_dir')),
            'bank_ids_source':'configured' if settings.get('banks') or value.get('banks') else 'memory_module_defaults'}


def _bounded(rows):
    return {'rows':rows[-LIMIT:],'total':len(rows),'truncated':len(rows)>LIMIT}


def _facts(store,config,request,scopes,task_profile=None):
    from .candidate_scope import is_shared, candidate_scopes
    candidates=[]
    for row in store.candidates():
        bound=candidate_scopes(store,row)
        if not set(bound).intersection(scopes):continue
        proposal=row.get('proposal') or ''
        candidates.append({**{k:row[k] for k in ('id','parent_id','scope','status','created_at','artifact')},
            'proposal':proposal[:1600],'proposal_characters':len(proposal),'proposal_truncated':len(proposal)>1600})
        candidates[-1]['scopes']=bound
    # SQL aggregation never reads hidden task instructions, trajectories or metrics.
    results=[dict(row) for row in store.db.execute('SELECT candidate_id,scope,model,split,COUNT(*) AS recorded_count,SUM(valid) AS valid_count,SUM(CASE WHEN valid THEN success ELSE 0 END) AS successes,MAX(created_at) AS last_measurement_at FROM evaluations WHERE split IN (\'dev\',\'selection\') GROUP BY candidate_id,scope,model,split') if row['scope'] in scopes]
    from .tree_search import enabled as tree_enabled
    if tree_enabled(config):results=[row for row in results if row['split']=='dev']
    tasks=[{'id':t['id'],'kind':t['kind'],'scope':t['scope'],'candidate_id':t['candidate_id'],
            'state':t['state'],'updated_at':t['updated_at'],'failure_code':(t.get('failure') or {}).get('code')}
           for t in store.tasks() if t['scope'] in scopes and t['kind'] not in {'controller','conversation','integrity','controller_recovery','research'}]
    usage=[dict(row) for row in store.db.execute('SELECT provider,model,COUNT(*) AS requests,SUM(input_tokens) AS input_tokens,SUM(output_tokens) AS output_tokens,SUM(cost_cny) AS recorded_cost_cny,SUM(CASE WHEN cost_cny IS NULL THEN 1 ELSE 0 END) AS unknown_cost_requests FROM usage GROUP BY provider,model')]
    public_dev=[]
    for row in store.db.execute("SELECT DISTINCT t.id,t.scope,a.id AS attempt_id FROM tasks t JOIN attempts a ON a.task_id=t.id WHERE t.kind='evaluate' ORDER BY a.started_at"):
        if row['scope'] not in scopes:continue
        spec=store.task(row['id'])['spec']
        if spec.get('split','dev')=='dev':public_dev.append({'task_id':row['id'],'scope':row['scope'],
            'attempt_id':row['attempt_id'],'path':str(store.root/'attempts'/row['attempt_id']),
            'permitted':'public actor observations, tool feedback and code provenance only; no private evaluator targets'})
    return {'schema':'self-evolution.research-facts.v1','observed_at':time.time(),'request':request,
        **({'task_objective':task_profile['meta_instruction'],
            'task_profile':{key:task_profile[key] for key in ('id','title','source_file','sha256')}} if task_profile else {}),
        'run':{'id':config.get('id'),'status':store.meta('status'),'deadline':config.get('deadline'),
               'goal':config.get('agent_native',{}).get('goal')},
        'task_context':{scope:{'benchmark':config['search']['scopes'][scope].get('benchmark',scope),
            'public_dev_goal_examples':[{'instruction':str(unit.get('instruction',''))[:1600],
                'truncated':len(str(unit.get('instruction','')))>1600}
                for unit in config['search']['scopes'][scope].get('episodes',[])[:2]],
            'note':'Examples of public user goals, not a prescribed solution or an exhaustive checklist; investigate the task requirements as needed.'}
            for scope in scopes},
        'scopes':scopes,'algorithm_mode':'shared' if is_shared(config) else 'historical_per_scope',
        'algorithm_versions':_bounded(candidates),'benchmark_progress':summarize(store,config),
        'tree_search':_tree_facts(store,config),
        'history_by_scope':{scope:{'candidate_ids':[r['id'] for r in candidates if scope in r['scopes']],
            **({'candidates':_bounded([r for r in candidates if scope in r['scopes']])} if not is_shared(config) else {}),
            'results':_bounded([r for r in results if r['scope']==scope]),
            'tasks':_bounded([r for r in tasks if r['scope']==scope])} for scope in scopes},
        'usage':usage,'memory':_memory(config),
        'evidence_roots':{'source_docs':str(Path(__file__).resolve().parents[2]/'docs/self-evolution'),
                          'public_dev':_bounded(public_dev)},
        'limits':('Recorded DEV only; no selection/holdout scores, hidden answers, raw errors, credentials or private trajectories.' if tree_enabled(config) else 'Recorded aggregate DEV/selection only; no holdout, hidden answers, raw errors, credentials or private trajectories. Selection is comparison evidence, never mechanism-development input.')}


def _tree_facts(store, config):
    from .tree_search import enabled, projection
    if not enabled(config):return {'enabled': False}
    view = projection(store, config)
    return {**{k:view.get(k) for k in ('enabled','policy_version','champion_id','proposals','decision_index')},
        'nodes': [{k:n.get(k) for k in ('candidate_id','parent_id','inspiration_ids','state','reason','dev_coverage','own','clade')} for n in view['nodes']]}


def _facts_index(facts, facts_file):
    """Point at complete evidence without pinning growing history in context."""
    data=facts_file.read_bytes()
    sections={}
    for key,value in facts.items():
        section={'type':type(value).__name__}
        if isinstance(value,(dict,list)):section['items']=len(value)
        if isinstance(value,str):section['characters']=len(value)
        sections[key]=section
    return {'schema':'self-evolution.research-facts-index.v1',
        'facts_file':str(facts_file),'sha256':hashlib.sha256(data).hexdigest(),'bytes':len(data),
        'observed_at':facts['observed_at'],'algorithm_mode':facts['algorithm_mode'],
        'scopes':facts['scopes'],'task_profile':facts.get('task_profile'),
        'run':{k:facts['run'].get(k) for k in ('id','status','deadline')},
        'limits':facts['limits'],'sections':sections}


def enqueue(store,config,request,key,scopes=None):
    from .pipeline import require_design_open
    require_design_open(store, config)
    if not isinstance(request,str) or not request.strip():raise ValueError('Research request must be nonempty')
    if not isinstance(key,str) or not key.strip():raise ValueError('Research requires a stable key')
    declared=config.get('search',{}).get('scopes',{})
    chosen=list(declared) if scopes is None else list(dict.fromkeys(scopes))
    if any(scope not in declared for scope in chosen):raise ValueError('Unknown research scope')
    from .tree_search import enabled as tree_enabled
    from .candidate_scope import required_scopes
    if tree_enabled(config) and set(chosen)!=set(required_scopes(config)):
        raise ValueError('Shared tree research uses every required benchmark; describe a diagnostic focus in the request')
    identity='research:'+hashlib.sha256(key.encode()).hexdigest()
    with store.transaction():
        old=next((t for t in store.tasks() if t['dedupe_key']==identity),None)
        if old:
            if old['spec'].get('research_request')!=request or old['spec'].get('research_scopes')!=chosen:
                raise ValueError('Research key already names another request')
            return _receipt(old,True)
        if not config.get('research_agent',{}).get('enabled'):raise ValueError('Research agent is not enabled')
        if store.meta('status') in {'paused','stopped','finished','completed','cancelled'}:
            raise ValueError('Inactive run cannot start research')
        if config.get('deadline') is not None and time.time()>=epoch(config['deadline']):raise ValueError('Run deadline has elapsed')
        execution=_execution(config)
        if any(not isinstance(execution.get(k),str) or not execution[k].strip() for k in ('provider','model','profile','reasoning_effort')):
            raise ValueError('Research requires an explicit model route')
        from .task_profile import bind
        profile_spec=bind({},config)
        directory=store.root/'research'/hashlib.sha256(key.encode()).hexdigest()[:24]
        directory.mkdir(parents=True,exist_ok=True,mode=0o700)
        workspace=directory/'workspace';workspace.mkdir(exist_ok=True,mode=0o700)
        facts=_facts(store,config,request,chosen,profile_spec.get('task_profile'));facts_file=directory/'facts.json'
        facts_file.write_text(json.dumps(facts,ensure_ascii=False,indent=2)+'\n');facts_file.chmod(0o600)
        memory=facts['memory'];memory_root=memory.get('state_dir')
        roots=[]
        if memory_root:
            resolved=Path(memory_root).expanduser().resolve()
            if resolved==store.root or store.root.is_relative_to(resolved):raise ValueError('Memory write scope must not include the task database')
            # Codex only admits an existing directory as an extra writable root.
            # Creating it inside the research sandbox cannot create its parent.
            resolved.mkdir(parents=True,exist_ok=True,mode=0o700)
            roots=[str(resolved)]
        command=shlex.join([sys.executable,str(Path(__file__).with_name('memory.py').resolve()),'--config',memory['config_file']]) if memory.get('config_file') else None
        role=Path(__file__).with_name('research_prompt.md').read_text()
        contract=Path(__file__).with_name('research_contract.md').read_text()
        scope_field=('"benchmark_scopes":'+json.dumps(chosen) if facts['algorithm_mode']=='shared' else '"scope":"configured scope"')
        contract=contract.replace('__SCOPE_FIELD__',scope_field)
        # Keep the complete immutable snapshot on disk. Repeating its growing
        # history inline also pins it in every later context compaction.
        facts_index=_facts_index(facts,facts_file)
        reading=('Read the complete facts file by section in bounded chunks; the index is not evidence. '
            'Before proposing a mechanism, inspect run.goal, task_context, algorithm_versions, '
            'benchmark_progress, tree_search, history_by_scope, usage, memory and evidence_roots '
            'for every required scope. Preserve recorded failures and truncation indicators, '
            'then inspect the relevant permitted source artifacts. Keep concise evidence notes '
            'with file paths and section references; do not paste the complete snapshot back into context.')
        prompt=(profile_spec['prompt']+'\n\n' if profile_spec.get('prompt') else '')+role+'\nResearch request:\n'+request+'\nFacts file: '+str(facts_file)+'\nMemory CLI: '+(command or 'not configured')+'\nFacts reading instructions:\n'+reading+'\nFacts index:\n'+dump(facts_index)+'\n'+contract
        spec={**profile_spec,'kind':'codex','native_research':True,'final_response_file':True,'category':'engineering',**execution,
            'sandbox':'workspace-write','cwd':str(workspace),'web_search':config.get('research_agent',{}).get('web_search',True),'gpus':0,
            'resource_class':'codex','resource_key':'research','timeout_seconds':None,
            'research_request':request,'research_scopes':chosen,'research_facts_file':str(facts_file),
            'research_facts_sha256':facts_index['sha256'],
            'research_memory':memory,'research_memory_write_roots':roots,'prompt':prompt}
        spec['algorithm_mode']=facts['algorithm_mode']
        spec['tree_search_enabled']=bool(facts['tree_search'].get('enabled'))
        spec['research_candidate_ids']=[c['id'] for c in store.candidates()]
        binary=config.get('agent_native',{}).get('codex_binary')
        if binary:spec['codex_binary']=binary
        tid=store._enqueue_record('research',spec,dedupe_key=identity,max_attempts=1,priority=10)
        return _receipt(store.task(tid),False)


def _receipt(task,deduplicated):
    return {'task_id':task['id'],'state':task['state'],'facts_file':task['spec']['research_facts_file'],
            'workspace':task['spec']['cwd'],'deduplicated':deduplicated}


def validate_result(task,result):
    if task.get('kind')!='research' or result.get('outcome')!='completed':return result
    try:
        review=result.get('research_review')
        if not isinstance(review,dict) or not isinstance(review.get('summary'),str) or not review['summary'].strip():raise ValueError()
        if not isinstance(review.get('findings'),list) or not isinstance(review.get('proposals'),list):raise ValueError()
        scopes=task['spec'].get('research_scopes',[])
        for proposal in review['proposals']:
            if not isinstance(proposal,dict):raise ValueError()
            if task['spec'].get('algorithm_mode')=='shared':
                bound=proposal.get('benchmark_scopes')
                if not isinstance(bound,list) or len(bound)!=len(scopes) or set(bound)!=set(scopes):raise ValueError()
            elif proposal.get('scope') not in scopes:raise ValueError()
            if any(not isinstance(proposal.get(k),str) or not proposal[k].strip() for k in ('hypothesis','implementation_outline','validation','falsification')):raise ValueError()
            if task['spec'].get('tree_search_enabled'):
                known = task['spec'].get('research_candidate_ids', [])
                if proposal.get('parent_candidate_id') not in known:raise ValueError()
                refs = proposal.get('inspiration_ids', [])
                if not isinstance(refs,list) or any(cid not in known for cid in refs):raise ValueError()
            if not isinstance(proposal.get('evidence_refs'),list) or not proposal['evidence_refs'] or not all(isinstance(ref,str) and ref for ref in proposal['evidence_refs']):raise ValueError()
        if result.get('evaluations') or result.get('candidate'):raise ValueError()
        memory=review.get('memory')
        if not isinstance(memory,dict) or memory.get('status') not in {'used','unavailable','not_configured','not_used'}:raise ValueError()
        if not isinstance(memory.get('receipts'),list) or not isinstance(memory.get('limitations',[]),list):raise ValueError()
        root=Path(task['spec']['cwd']).resolve();verified=[]
        for item in memory['receipts']:
            if not isinstance(item,dict) or item.get('action') not in {'recall','retain','reflect','get','operation_status'} or item.get('scope') not in BANKS:raise ValueError()
            path=Path(item.get('receipt_path','')).resolve()
            if not path.is_relative_to(root) or not path.is_file() or path.stat().st_size>2*1024*1024:raise ValueError()
            receipt=json.loads(path.read_text())
            if not isinstance(receipt,dict) or type(receipt.get('available')) is not bool:raise ValueError()
            verified.append({'action':item['action'],'scope':item['scope'],'receipt_path':str(path),
                'available':receipt['available'],'operation_id':receipt.get('operation_id'),
                'sha256':hashlib.sha256(path.read_bytes()).hexdigest()})
        if memory['status']=='used' and not any(r['available'] for r in verified):raise ValueError()
        if memory['status']=='unavailable' and not verified:raise ValueError()
        if memory['status']=='not_configured' and task['spec'].get('research_memory',{}).get('config_file'):raise ValueError()
        review={**review,'memory':{**memory,'receipts':verified},'validation':'format_and_receipt_presence_only'}
        return {**result,'research_review':review}
    except (ValueError,TypeError,KeyError,OSError):
        issue={'code':'INVALID_RESEARCH_REVIEW','message':'Research result needs a structured proposal and matching saved memory receipts','retryable':False}
        return {**result,'outcome':'infra_error','failure':issue,'first_error':result.get('first_error') or issue,
                'evaluations':[]}


def projection(store,config):
    rows=[t for t in store.tasks() if t['kind']=='research']
    active=next((t for t in reversed(rows) if t['state']=='running'),None) or next((t for t in rows if t['state']=='ready'),None)
    latest=rows[-1] if rows else None;current=active or latest
    sid=(current.get('result') or {}).get('session_id') if current else None
    if current and not sid:
        row=store.db.execute('SELECT process FROM attempts WHERE task_id=? ORDER BY number DESC LIMIT 1',(current['id'],)).fetchone()
        if row:sid=json.loads(row['process'] or '{}').get('session_id')
    reviewed=next((t for t in reversed(rows) if t['state']=='done' and isinstance((t.get('result') or {}).get('research_review'),dict)),None)
    review=None
    if reviewed:
        result=reviewed['result'];body=result['research_review']
        review={k:body.get(k) for k in ('summary','findings','proposals','memory','validation')}
        review.update(task_id=reviewed['id'],session_id=result.get('session_id'),updated_at=reviewed['updated_at'],artifacts=result.get('artifacts',{}))
    enabled=bool(config.get('research_agent',{}).get('enabled'))
    return {'enabled':enabled,'state':current['state'] if current else 'idle' if enabled else 'not_configured',
        'execution':_execution(config),'active_task_id':active['id'] if active else None,'current_session_id':sid,
        'latest_review':review,'memory':_memory(config),'counts':{state:sum(t['state']==state for t in rows) for state in sorted({t['state'] for t in rows})},
        'latest_failure':{'task_id':latest['id'],'code':(latest.get('failure') or {}).get('code')} if latest and latest.get('failure') else None}
