#!/usr/bin/env python3
import sys
import hashlib
from model_routing import select, session_key, next_kind, role_prompt, ROUTES, observed_identity
"""72h deterministic watchdog and sparse, serialized Codex development reviews.

The loop itself never calls a navigation model. Only scheduled research work
invokes outer Codex; navigation remains native DSH on scheduler workers.
"""
from pathlib import Path
from datetime import datetime,timezone
import argparse,fcntl,json,os,re,selectors,signal,subprocess,time,uuid
try:
    import tomllib
except ModuleNotFoundError:
    import tomli as tomllib

ROOT=Path(__file__).resolve().parents[1]
TERMINAL={'SUCCEEDED','FAILED','STOPPED','CANCELLED','FINISHED','COMPLETED'}

def now():return datetime.now(timezone.utc).isoformat()
def epoch(text):return datetime.fromisoformat(text.replace('Z','+00:00')).timestamp()
def read(path,default=None):
    try:return json.loads(path.read_text())
    except FileNotFoundError:return default
def save(path,value):
    path.parent.mkdir(parents=True,exist_ok=True)
    temp=path.with_name(path.name+'.'+str(os.getpid())+'.tmp')
    temp.write_text(json.dumps(value,ensure_ascii=False,indent=2)+'\n');temp.replace(path)
def log(kind,**fields):
    with (ROOT/'control/supervisor-events.jsonl').open('a') as f:f.write(json.dumps({'at':now(),'type':kind,**fields},ensure_ascii=False)+'\n')

def cli_failure(event,sanitizer=None):
    """Read structured CLI errors, not private prompts or stderr guesses."""
    if event.get('type') not in {'error','turn.failed'}:return None
    error=event.get('error',event.get('message'))
    message=error.get('message') if isinstance(error,dict) else error
    if not isinstance(message,str) or not message.strip():return None
    if sanitizer is None:
        from codex_records import Sanitizer
        sanitizer=Sanitizer(ROOT)
    message=sanitizer.content(message,1500)[0]
    quota=bool(re.search(r"hit your usage limit|usage limit (?:reached|exceeded)|insufficient_quota|quota[_ -]exceeded|(?:credit|credits) (?:balance )?(?:exhausted|depleted)",message,re.I))
    # Reconnect notifications can be followed by a successful completed turn.
    if not quota and event.get('type')!='turn.failed':return None
    match=re.search(r'try again at\s+(.+?)(?:\.\s*$|$)',message,re.I) if quota else None
    return {'kind':'capacity_exhausted' if quota else 'cli_turn_failed','message':message,
      'reset_text':match.group(1).strip() if match else None,'source_event':event['type']}

def recorded_failure(review_id):
    if not isinstance(review_id,str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,120}',review_id):return None
    path=ROOT/'control/reviews'/review_id/'events.full.jsonl'
    if not path.is_file():return None
    from codex_records import Sanitizer
    sanitizer=Sanitizer(ROOT);failure=None
    # The last event tail contains terminal facts; do not load full old transcripts.
    with path.open('rb') as f:
        size=f.seek(0,os.SEEK_END);f.seek(max(0,size-131072));tail=f.read()
    for line in tail.splitlines():
        try:event=json.loads(line)
        except (json.JSONDecodeError,UnicodeDecodeError):continue
        detected=cli_failure(event,sanitizer)
        if detected:failure=detected
        elif event.get('type')=='turn.completed':failure=None
    return failure

def capacity_resume_requested(block,cfg,current=None):
    if not block.get('active'):return False
    request=cfg.get('capacity_resume_request_id')
    if isinstance(request,str) and request.strip() and request!=block.get('resume_request_id_at_block'):return True
    scheduled=cfg.get('capacity_resume_at')
    if scheduled:
        try:
            if datetime.fromisoformat(scheduled.replace('Z','+00:00')).tzinfo is None:return False
            return epoch(block['blocked_at'])<epoch(scheduled)<=(time.time() if current is None else current)
        except (ValueError,TypeError,KeyError):pass
    return False

def record_capacity_wait(state,error,cfg):
    """Block only new outer CLI calls. Watchdogs, jobs and reports are independent."""
    run=read(ROOT/'run.json');previous=read(ROOT/'control/codex-capacity.json',{})
    if previous.get('active') and previous.get('review_id')==state['review_id']:return previous
    block={'schema_version':1,'active':True,'status':'waiting_for_capacity','blocked_at':now(),
      'review_id':state['review_id'],'session_id':state.get('session_id'),'model':state.get('model'),
      'reasoning_effort':state.get('reasoning_effort'),'scope':'current CLI login; no account or model fallback',
      'failure_kind':error['kind'],'message':error['message'],'reset_text':error.get('reset_text'),
      'experiment_deadline':run['deadline'],'resume_request_id_at_block':cfg.get('capacity_resume_request_id'),
      'resume_controls':'Set a new capacity_resume_request_id after capacity is confirmed, or an explicit timezone-qualified capacity_resume_at in control/supervisor.json.',
      'next_review_at':None,'watchdog_and_reports_continue':True}
    save(ROOT/'control/codex-capacity.json',block)
    save(ROOT/'reports/codex-capacity.json',block)
    current_cfg=read(ROOT/'control/supervisor.json',{})
    current_cfg.update(capacity_block_reason=error['message'][:500],capacity_reset_text=error.get('reset_text'))
    if current_cfg.get('mode') in {'autonomous','waiting_for_capacity'}:current_cfg['mode']='waiting_for_capacity'
    save(ROOT/'control/supervisor.json',current_cfg)
    run['monitoring']={**run.get('monitoring',{}),'status':'waiting_for_capacity',
      'last_review_id':state['review_id'],'last_review_at':state.get('ended_at'),'next_review_at':None,
      'reason':error['message'][:500],'failure_kind':error['kind'],'capacity_reset_text':error.get('reset_text')}
    save(ROOT/'run.json',run)
    log('codex_capacity_wait',review_id=state['review_id'],failure_kind=error['kind'],reset_text=error.get('reset_text'))
    return block

def recover_recorded_capacity_wait(cfg):
    """Upgrade an already-recorded quota failure once after supervisor restart."""
    block=read(ROOT/'control/codex-capacity.json',{})
    if block.get('active'):return block
    state=read(ROOT/'control/active-review.json',{})
    if state.get('status')!='failed' or state.get('review_id')==block.get('review_id'):return block
    error=state.get('provider_error') or recorded_failure(state.get('review_id'))
    if not error or error.get('kind')!='capacity_exhausted':return block
    state={**state,'failure':error['message'],'failure_kind':error['kind'],'provider_error':error,
      'next_review_at':None,'next_checkpoint_at':None,'health_classified_at':now()}
    save(ROOT/'control/active-review.json',state)
    save(ROOT/'control/reviews'/state['review_id']/'completion.json',state)
    from codex_records import Recorder
    recorder=Recorder(ROOT,state['review_id'],state);recorder.finish(state)
    return record_capacity_wait(state,error,cfg)

def allocated_hours(jobs,current):
    total=0.0
    for job in jobs:
        if not job.get('submitted_at'):continue
        end=job.get('ended_at') or job.get('finished_at') or (job.get('terminal_observed_at') if str(job.get('status','')).upper() in TERMINAL else None)
        seconds=job.get('gpu_allocation_seconds_observed')
        if seconds is None:seconds=max(0,(min(current,epoch(end)) if end else current)-epoch(job['submitted_at']))
        total+=max(0,seconds)/3600*int(job['gpus'])
    return total

def stop_owned_jobs(reason,only_ids=None):
    registry=read(ROOT/'control/jobs.json',{'jobs':[]})
    run=read(ROOT/'run.json')
    receipts=[]
    for job in registry['jobs']:
        if job.get('run_id')!=run['run_id'] or str(job.get('status','')).upper() in TERMINAL:continue
        job_id=str(job.get('job_id',''))
        if only_ids is not None and job_id not in only_ids:continue
        if not job_id.isdigit():
            receipts.append({'job_id':job_id,'error':'invalid-owned-job-id'});continue
        p=subprocess.run([str(ROOT/'tools/md-ak-2.3.0/bin/md_ai_kit'),'stop','--job',job_id],capture_output=True,text=True,timeout=90)
        receipts.append({'job_id':job_id,'requested_at':now(),'returncode':p.returncode,'reason':reason,'release_verified':False})
        # Stop acceptance is not scheduler resource-release proof.
    save(ROOT/'reports/deadline-stop-requests.json',{'reason':reason,'at':now(),'receipts':receipts})
    return receipts

def compact_context():
    snap=read(ROOT/'reports/report_snapshot.json',{})
    context={'snapshot_id':snap.get('snapshot_id'),'source':'reports/report_snapshot.json',
      'run':{k:read(ROOT/'run.json',{}).get(k) for k in ('run_id','stage_id','deadline','limits')}}
    previous=read(ROOT/'control/active-review.json',{}).get('result',{})
    context['previous_result']={'summary':str(previous.get('summary',''))[:800],
      'next_task_kind':previous.get('next_task_kind'),'next_actions':previous.get('next_actions',[])[:4],
      'evidence_paths':previous.get('evidence_paths',[])[:12],'handoff_path':'control/HANDOFF.md','analysis_handoff':previous.get('analysis_handoff'),'needs_user':previous.get('needs_user'),'blocker':previous.get('blocker')}
    from operations_recovery import compact
    context['operations']=compact(ROOT)
    for key,path in [('branch_continuations','reports/continuation-status.json'),
                     ('continuation_dispositions','control/continuation-dispositions.json')]:
        value=read(ROOT/path,{})
        context[key]={'path':path,'summary':{k:v for k,v in value.items() if k in
          ('checked_at','summary','counts','next_review_minutes','all_waiting','primary_work_remaining')}}
    for key,path in [('review_request','control/review-request.json'),('automatic_review_request','control/automatic-review-current.json')]:
        value=read(ROOT/path,{})
        context[key]={k:value.get(k) for k in ('event_id','reason','task_kind','evidence_paths')}
    return context

def emit_usage(review_id,usage,model=None,session_id=None,provider=None):
    """Append one deduplicated incremental event per session checkpoint, never rebill history."""
    if not model:raise ValueError('Actual dispatch model required for usage attribution')
    folder=ROOT/'results/events';folder.mkdir(parents=True,exist_ok=True)
    key=session_id or review_id
    with (ROOT/'control/usage-checkpoints.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        path=ROOT/'control/usage-checkpoints.json';states=read(path,{})
        previous=states.get(key)
        if previous is None:
            # Seed from already recorded history when adopting an existing SID.
            candidates=[]
            for f in (ROOT/'control/reviews').glob('*/completion.json'):
                v=read(f,{})
                if v.get('session_id')==session_id and v.get('review_id')!=review_id and v.get('usage'):
                    candidates.append(v)
            previous=max(candidates,key=lambda v:v.get('ended_at','')).get('usage',{}) if candidates else {}
        fields=('input_tokens','output_tokens','cached_input_tokens','reasoning_output_tokens')
        delta={k:max(0,usage[k]-previous.get(k,0)) for k in fields if isinstance(usage.get(k),int)}
        if not any(delta.values()):return
        checkpoint={k:max(previous.get(k,0),usage.get(k,0)) for k in fields}
        states[key]=checkpoint
        digest=hashlib.sha256(json.dumps(checkpoint,sort_keys=True).encode()).hexdigest()[:16]
        ev={'event_id':review_id+'-usage-'+digest,'source_id':'codex-supervisor','source_seq':time.time_ns()//1000,
          'run_id':read(ROOT/'run.json')['run_id'],'type':'usage','occurred_at':now(),'model':model,
          'payload':{'request_id':review_id+'-'+digest,'session_id':session_id,'role':'outer_codex',
          'phase':read(ROOT/'run.json').get('phase'),'input_tokens':delta.get('input_tokens'),
          'output_tokens':delta.get('output_tokens'),'cached_tokens':delta.get('cached_input_tokens'),
          'reasoning_tokens':delta.get('reasoning_output_tokens'),'model_provider':provider,
          'usage_basis':'session_checkpoint_delta','billing_account':'codex','actual_cost':None,'review_id':review_id}}
        with (folder/'codex-supervisor.jsonl').open('a') as f:f.write(json.dumps(ev,ensure_ascii=False)+'\n')
        save(path,states)

STAGES=('preflight','baseline','evolution','compression','holdout','final-report')
CODEX_HOME=Path('/home/user/.codex')

class CodexProfileError(RuntimeError):pass

def profile_metadata(cfg):
    """Require the named v2 profile; never infer subscription/account fallback.

    Return only nonsecret provider identity. Do not log TOML parse exceptions,
    profile content, auth fields or credentials.
    """
    profile=cfg.get('profile');expected=cfg.get('model_provider')
    if not isinstance(profile,str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}',profile):
        raise CodexProfileError('Explicit valid Codex profile is required; no default fallback')
    if not isinstance(expected,str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,64}',expected):
        raise CodexProfileError('Explicit expected model_provider is required')
    if os.environ.get('CODEX_HOME',str(CODEX_HOME))!=str(CODEX_HOME):
        raise CodexProfileError('CODEX_HOME differs from existing session store; refusing to switch')
    path=CODEX_HOME/(profile+'.config.toml')
    try:
        if not path.is_file() or path.stat().st_size>1024*1024:raise ValueError()
        with path.open('rb') as stream:config=tomllib.load(stream)
    except (OSError,ValueError):
        raise CodexProfileError('Configured Codex profile is missing, unreadable or invalid; no fallback') from None
    provider=config.get('model_provider');providers=config.get('model_providers',{})
    if not isinstance(provider,str) or not isinstance(providers,dict):
        raise CodexProfileError('Profile provider configuration is invalid')
    details=providers.get(provider,{})
    if provider!=expected or not isinstance(details,dict) or not details.get('base_url') or details.get('wire_api')!='responses':
        raise CodexProfileError('Profile provider or Responses endpoint does not match required configuration')
    if config.get('model') not in {v[0] for v in ROUTES.values()} or cfg.get('model','gpt-6-astra') not in {v[0] for v in ROUTES.values()}:
        raise CodexProfileError('Profile model differs from required model')
    return {'profile':profile,'model_provider':provider,'provider_config_source':str(path),
      'provider_verification':'profile_configuration'}

def record_profile_wait(error,cfg,metadata=None):
    """Pause only new Codex scheduling after a profile/startup/backend failure."""
    metadata=metadata or {}
    block={'at':now(),'active':True,'status':'waiting_for_profile','profile':cfg.get('profile'),
      'model_provider':cfg.get('model_provider'),'review_id':metadata.get('review_id'),
      'session_id':metadata.get('session_id'),'reason':str(error)[:500],
      'default_fallback':False,'resume':'Explicitly repair/verify the configured profile then set supervisor mode autonomous.'}
    save(ROOT/'control/codex-profile-block.json',block)
    current=read(ROOT/'control/supervisor.json',{})
    save(ROOT/'control/supervisor.json',{**current,'mode':'waiting_for_profile','profile_block_reason':block['reason']})
    log('codex_profile_wait',profile=block['profile'],model_provider=block['model_provider'],review_id=block['review_id'])
    return block

def experiment_stage(run):
    explicit=run.get('stage_id')
    if explicit in STAGES:return explicit
    status=run.get('status')
    return status if status in STAGES else 'preflight'

def codex_command(cfg,work,session_id=None):
    identity=profile_metadata(cfg)
    model=cfg.get('model','gpt-6-astra');effort=cfg.get('reasoning_effort','high')
    args=['/home/user/.local/bin/codex','--profile',identity['profile'],'exec','--json','--skip-git-repo-check',
      '-c','approval_policy="never"','-c','sandbox_mode="danger-full-access"',
      '-c','model_auto_compact_token_limit='+str(int(cfg.get('model_auto_compact_token_limit',180000))),
      '-c','tool_output_token_limit='+str(int(cfg.get('tool_output_token_limit',6000))),
      '-c','model_reasoning_effort='+json.dumps(effort),'-c','model_provider='+json.dumps(identity['model_provider']),'-m',model,
      '--output-schema',str(ROOT/'control'/(cfg.get('output_schema') or ('analysis-review-schema.json' if cfg.get('task_kind')=='analysis' else 'review-schema-v2.json'))),'-o',str(work/'result.json')]
    if session_id:args.extend(['resume',session_id,'-'])
    else:args.extend(['-C',str(ROOT),'-s','danger-full-access','-'])
    return args

def review(reason,task_kind=None,research_effort=None,research_work=None,oversight_work=None,benchmark_work=None):
    from codex_records import Recorder
    run=read(ROOT/'run.json');review_id='review-'+datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')+'-'+uuid.uuid4().hex[:6]
    work=ROOT/'control/reviews'/review_id;work.mkdir(parents=True,mode=0o700)
    cfg=select(read(ROOT/'control/supervisor.json',{}),task_kind,research_effort)
    if research_work:
        cfg['output_schema']='research-review-schema.json' if research_work['phase']=='review' else 'research-implementation-schema.json'
    try:
        identity=profile_metadata(cfg)
        stage=experiment_stage(run)
        sessions=read(ROOT/'control/phase-sessions.json',{})
        stage_key=session_key(stage,cfg)
        session_id=sessions.get(stage_key,{}).get('session_id')
        args=codex_command(cfg,work,session_id)
    except CodexProfileError as error:
        record_profile_wait(error,cfg)
        return {'status':'blocked','failure_kind':'profile_configuration','next_review_at':None}
    model=cfg.get('model','gpt-6-astra');effort=cfg.get('reasoning_effort','high')
    metadata={'review_id':review_id,'session_id':session_id,'model':model,'reasoning_effort':effort,**identity,
      'stage':stage,'task_kind':cfg['task_kind'],'routing_policy':cfg['routing_policy'],'status':'starting','started_at':now(),'execution_mode':'persistent-stage-resume' if session_id else 'persistent-stage-new',
      'next_checkpoint_at':datetime.fromtimestamp(min(time.time()+2700,epoch(run['deadline'])),timezone.utc).isoformat(),
          'reason':reason,'transcript_available':True}
    if oversight_work:
        metadata['oversight_action_id']=oversight_work['id']
        metadata['next_checkpoint_at']=datetime.fromtimestamp(min(time.time()+oversight_work['wall_seconds'],epoch(run['deadline'])),timezone.utc).isoformat()
        save(work/'oversight-task.json',oversight_work)
    recorder=Recorder(ROOT,review_id,metadata)
    if research_work:
        from research_cycle import claim,packet
        research_packet=packet(ROOT,research_work)
        claim(ROOT,research_work,review_id)
        save(work/'research-packet.json',research_packet)
        metadata['research_cycle_id']=research_work['cycle_id']
        metadata['research_phase']=research_work['phase']
        metadata['next_checkpoint_at']=datetime.fromtimestamp(min(time.time()+research_work['wall_seconds'],epoch(run['deadline'])),timezone.utc).isoformat()
    if benchmark_work:
        from benchmark_cycle import claim as benchmark_claim
        benchmark_claim(ROOT,benchmark_work,review_id)
        metadata['benchmark_checkpoint_id']=benchmark_work['checkpoint_id']
        metadata['benchmark_phase']=benchmark_work['phase']
        metadata['next_checkpoint_at']=datetime.fromtimestamp(min(time.time()+benchmark_work['wall_seconds'],epoch(run['deadline'])),timezone.utc).isoformat()
        save(work/'benchmark-work.json',benchmark_work)
    context=compact_context()
    if cfg['task_kind']=='analysis':
        from analysis_evidence import scoped_packet
        context['authoritative_statistics']=scoped_packet(ROOT,context)
    save(work/'input-snapshot.json',context)
    prompt=f'''Continue the user-authorized 72-hour ClawSpine + native DSH navigation evolution experiment.
This is an outer Codex + GPT-6 development/research continuation, never the tested robot brain.
User prioritizes a reusable pipeline for self-evolution: preserve cross-round findings, compare competing mechanisms and execute the selected research decision. Navigation is the current testbed. Consult reports/research-cycle.json when present; ordinary activity alone does not establish research progress.
Run root: {ROOT}; immutable deadline: {run['deadline']}. Trigger: {reason}.
Persistent stage: {stage}; model: {model}; reasoning effort: {effort}. This is a {'resumed' if session_id else 'new'} stage session.
Codex profile: {identity['profile']}; model provider: {identity['model_provider']}. ALL future background Codex CLI calls must use global --profile krill and this same CODEX_HOME; never fall back to default subscription, change HOME, copy credentials or replace stage threads. Keep native DSH/Bailian configuration unchanged.
Read control/HANDOFF.md and this review's compact input-snapshot.json first; inspect the current policy section AND latest dated user steering at the end of control/steering.md. Historical maintenance details are references, not routine context.
Current user policy: ALL code/repairs/prompt implementation and scientific decisions Astra high; explicit difficult science may use xhigh. Analysis Terra high, routine coordination Sol medium. Deterministic collection/polling/reporting remains scripts. No default ultra. Use control/maintenance_launcher.py for future authorized maintenance; do not start recurring agents. Preserve original stage SID/CODEX_HOME and native compaction180000. Return next_task_kind explicitly (development,repair,science,analysis,coordination), default development for unknown/mixed work.
Keep tool results bounded (normally <=6000 tokens; use rg and targeted line ranges, summarize JSON fields/counts, write large outputs to artifacts). Do not reread closed logs/manifests or full historical steering. During native compaction preserve the goal, immutable deadline, GPU limits, frozen trial/actor/evaluator identities, exact instance model policy, credential/holdout privacy, active registered jobs and authoritative file paths. Refresh concise HANDOFF before expensive work.
Read control/context-budget-policy.md and control/operations-policy.md each round; current user operational policy supersedes historical prompt/plan defaults without changing frozen trials. No identical costly G1 retry without new diagnostic cause. Memory tool availability gates full native G1 missions ONLY; independent render/sensor/semantic-authoring/lifecycle diagnostics proceed in parallel. Formal trials require actual native memory tools, real scene RGB and valid observation/evaluator evidence. Proceed with ready Habitat candidate comparisons independently; unavailable suites do not impose a global baseline/stage gate. Preserve original48 G1/228 B0 denominator and all failures.
Do substantive authorized work (code, data preparation, native DSH integration, scheduler jobs, evaluation, hypothesis/candidate decisions) until a natural checkpoint or 35 minutes of work; hard cap45min.
Read reports/continuation-status.json, control/recovery-parallel-current.json and each current branch continuation/result path from the snapshot. Re-read live unit/session/job state before taking released work. A bounded turn completed is not a branch completed. Active owners keep their scopes (even during local coding with zero jobs); never resume a shared SID concurrently. Once an owner exits, YOU own integration/continuation, not an inactive historical owner. Write control/continuation-dispositions.json with this review_id, primary state (READY or WAITING_EXTERNAL with exact dependency), and per-branch evidence fingerprint, next_owner, next_action, state, dependency/new-evidence condition. Treat malformed/stale/missing receipts as an explicit inspection action, never an automatic costly retry. AVAILABLE sensor/memory components may support DEV integration while formal48 remains unrun. Use current verified operations evidence: recovered NAS is no longer blocked; closed legacy InternScenes/G1 attempts remain CLOSED. A new authorized renderer attempt may wait on cause-specific evidence without blocking independent sites. Do actual executable integration work this turn; an event acknowledgement or plan alone is insufficient. When all branches and primary truly wait, use the adaptive interval in continuation-status rather than 5-minute LLM polling.
Read reports/operations-status.json each round and manage scoped incidents with python control/operations_recovery.py upsert --input <run-scoped JSON>. First failure: record exact stage/error privately, public cause code, and one cheap discriminating check separating SSH/local filesystem/developer mount/actual worker/backend; distinguish NAS publication method from compute, model/protocol/physical errors from infrastructure. After two failed checks or15min without progress, execute one cause-specific bounded diagnostic or healthy alternate-path investigation, not merely a60–90min wait. This threshold is investigation, NOT automatic GPU retry or impossibility. Prefer existing healthy instances/same-site worker NAS routes before migration. Update stable incident ID, owner/attempt, attempted actions/outcomes, retry budget and expected duration (unknown=null), next action/check and evidence. NEEDS_EXTERNAL requires requested_owner/requested_action/impact/evidence/external_reason explaining missing authority, real dependency or exhausted bounded diagnosis; confirmed authorization/quota/shared-service needs can escalate immediately. Mundane transients get bounded recovery first. Incomplete facts become UNKNOWN with one owner audit, never a fabricated human alert. Only wait passively after a diagnosed dependency and concrete external ask; keep other ready tasks moving. A healthy collector cannot suppress a genuine human-action incident. Mark verified recovery RESOLVED with evidence; new recovery queues one actionable wake. Closed original50 rows and exact legacy G1 attempts remain CLOSED/TERMINAL_SKIP; fresh authorized cohorts are separate. Do not infer operational activity from stale run.phase or a historical singular RUNNING job when current terminal evidence exists. Active local coding or a healthy queued job within its expected duration is not a stall. Do not globally pause automation for one scoped needs_user incident. Keep the existing review JSON schema; incidents are a compatible sidecar.
Do not merely report a plan when there is executable independent work. Read capture/plan.md relevant sections when needed; don't reload full logs on routine checks. Current user override: prioritize bounded native navigation and small comparable candidate iterations driven by observed failures. A24–A29 exhaustive historical inventories are deferred and nonblocking; use fresh UUID namespaces with indexed collision checks and concrete current deployment verification. Read control/experiment-priority-20260919/TASK.md for this execution priority. Pursue authorized experiments with honest evidence; report pipeline completion separately from semantic benchmark success, without requiring a measured gain to count useful engineering progress.
Only mutate this independent workspace and namespaced NAS/job assets. Never edit original ClawSpineDev workspace, stop unrelated jobs, accept new dataset license terms, commit/push/merge, expose public ports, leak secrets, or use Codex as navigation actor. dev_H100/dev_A800 are file/data management only; ALL compute, including simulator/admission, must be md-ak2.3.0 jobs invoked from THIS Wuying host.
Register every owned job in control/jobs.json with run_id/job_id/cluster/gpus/submitted_at/status/deadline before proceeding; preserve existing entries and update terminal status+ended_at. Max8GPU,576GPUh,72h. Use explicit per-job wall caps so main-agent absence cannot run forever. Do not launch jobs beyond immutable deadline. Freeze inputs and evaluation before scored trials; keep failed/unrun denominator. All instance generation calls use exactly its qwen3.8-flash OR deepseek-v4.1-flash, no cross-model helper. Fixed native cloud embedding is separate.
Update progress.md and control/HANDOFF.md with concise evidence/next actions, append public status notes via atomic read-update-write, preserve report schema; four-hour Feishu sync is deterministic service (no repeated API polling), user identity only. Dashboard is readonly on 0.0.0.0:8895 with no login or incoming-source restrictions; do not track a fixed VPN address, open NAT or publish externally. Public conversation/tool excerpts are now recorded for Dashboard. Never print credentials or private holdout data/answers/results; store those only in scoped private artifacts. Keep holdout hidden.
Set run.json.stage_id to one of preflight,baseline,evolution,compression,holdout,final-report ONLY on an actual experiment stage transition, preserving all other fields. The supervisor keeps one persistent session per stage and resumes it at subsequent checkpoints. Do not resume, fork or replace the supervisor's session yourself. A stage transition takes effect at the next checkpoint.
On completion write a compact final JSON conforming to schema. next_review_minutes:5-10 short waiting,15-30 normal,30-60 stable long job,60-90 after two stable windows. If useful development remains set work_remaining=true and choose5; don't use repeated LLM checks while nothing actionable changes. Record meaningful exception groups only. Don't create recurring Codex invocations yourself or change this supervisor. Current stage SID continuation is serialized by supervisor; independent owned branch sessions/jobs remain parallel.
'''
    if cfg['task_kind'] in {'analysis','coordination'}:
        prompt=f'Outer {cfg["task_kind"]} task. Run root: {ROOT}. Trigger: {reason}. Read this review input-snapshot.json and bounded relevant evidence only. '+role_prompt(cfg)+' Preserve native DSH, all trial records, primary SID and ownership. Return review-schema-v2 JSON; next_task_kind must express the actual next work.'
    else:prompt+=role_prompt(cfg)
    if cfg['task_kind']=='analysis':prompt+=' Use authoritative_statistics in input-snapshot.json. Return statistics matching every fact with its source_sha256, count, denominator, percent and dimension. Never write HANDOFF, status notes, live-plan or official reports directly. Declare analysis_scope purely_statistical only for count/rate work without scientific interpretation; otherwise scientific_interpretation. Raw prose remains unverified; deterministic source statistics alone are publishable until Astra reviews interpretation.'
    if research_work:
        from research_cycle import prompt as research_prompt
        prompt=research_prompt(ROOT,research_work)+f'\nReview directory: {work}. Existing primary session: {session_id}. Read AGENTS.md and current applicable user steering; this explicit research cycle supersedes old local next_actions. Preserve existing actor models, provider and stage identity. All native/simulator work uses the authorized md-ak path. Shared progress/HANDOFF updates use checkpoint-write.lock.\n'
    if oversight_work:
        from oversight_dispatch import prompt as oversight_prompt
        prompt=oversight_prompt(oversight_work,work)
    if benchmark_work:
        from benchmark_cycle import prompt as benchmark_prompt
        prompt=benchmark_prompt(ROOT,benchmark_work)+f'\nReview directory: {work}. Same primary session: {session_id}. '+role_prompt(cfg)
    (work/'prompt.txt').write_text(prompt)
    recorder.user_prompt(prompt)
    env=dict(os.environ);env['PATH']=str(ROOT/'dashboard/node_modules/node/bin')+':'+env.get('PATH','')
    env['CODEX_HOME']=str(CODEX_HOME)
    stderr=(work/'stderr.txt').open('w')
    try:p=subprocess.Popen(args,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=stderr,bufsize=0,start_new_session=True,env=env,cwd=ROOT)
    except OSError:
        stderr.close();record_profile_wait('Configured profile CLI failed to start; no fallback',cfg,metadata)
        recorder.finish({**metadata,'status':'failed','ended_at':now(),'failure_kind':'profile_launch'})
        return {'status':'failed','failure_kind':'profile_launch','next_review_at':None}
    p.stdin.write(prompt.encode());p.stdin.close()
    save(work/'execution.json',{**metadata,'pid':p.pid,'argv':args,'persisted_session':True,'codex_home':str(CODEX_HOME)})
    save(ROOT/'control/active-review.json',{**metadata,'pid':p.pid,'status':'running'})
    current_run=read(ROOT/'run.json')
    current_run['monitoring']={**current_run.get('monitoring',{}),'status':'outer-codex-working','review_id':review_id,
      'next_review_at':None,'reason':reason,'mode':'autonomous-persistent-continuation','model':model,'reasoning_effort':effort,
      'model_auto_compact_token_limit':int(cfg.get('model_auto_compact_token_limit',180000)),**identity}
    save(ROOT/'run.json',current_run)
    log('review_started',review_id=review_id,pid=p.pid)
    selector=selectors.DefaultSelector();selector.register(p.stdout,selectors.EVENT_READ)
    os.set_blocking(p.stdout.fileno(),False)
    cap=min(time.time()+(benchmark_work['wall_seconds'] if benchmark_work else oversight_work['wall_seconds'] if oversight_work else research_work['wall_seconds'] if research_work else 2700),epoch(run['deadline']));usage=None;failure=None;provider_error=None;buffer=b''
    def consume(line):
        nonlocal usage,session_id,provider_error
        try:ev=json.loads(line)
        except json.JSONDecodeError:return
        recorder.event(ev)
        detected=cli_failure(ev,recorder.sanitizer)
        if detected:provider_error=detected
        if ev.get('type')=='thread.started':
            received=ev.get('thread_id')
            if not received:return
            if session_id and received!=session_id:raise RuntimeError('Resumed session identity changed')
            session_id=received
            current=read(ROOT/'control/phase-sessions.json',{})
            current[stage_key]={**current.get(stage_key,{}),'session_id':session_id,'model':model,'reasoning_effort':effort,**identity,'last_review_id':review_id,
              'created_at':current.get(stage_key,{}).get('created_at',now()),'updated_at':now()}
            save(ROOT/'control/phase-sessions.json',current)
            save(ROOT/'control/active-review.json',{**metadata,'session_id':session_id,'pid':p.pid,'status':'running'})
        if ev.get('type')=='turn.completed':
            provider_error=None;usage=ev.get('usage');emit_usage(review_id,usage or {},model,session_id,identity['model_provider'])
    try:
        while p.poll() is None:
            cfg=read(ROOT/'control/supervisor.json',{})
            if time.time()>=cap or cfg.get('pause_current'):
                failure='deadline_or_review_cap' if time.time()>=cap else 'foreground_takeover'
                os.killpg(p.pid,signal.SIGTERM)
                try:p.wait(timeout=20)
                except subprocess.TimeoutExpired:os.killpg(p.pid,signal.SIGKILL)
                break
            for key,_ in selector.select(timeout=2):
                chunk=os.read(key.fileobj.fileno(),65536)
                if not chunk:continue
                buffer+=chunk
                while b'\n' in buffer:
                    line,buffer=buffer.split(b'\n',1);consume(line)
            recorder.publish()
        while True:
            try:chunk=os.read(p.stdout.fileno(),65536)
            except BlockingIOError:break
            if not chunk:break
            buffer+=chunk
        for line in buffer.splitlines():consume(line)
    finally:
        selector.close();stderr.close()
        if p.poll() is None:
            os.killpg(p.pid,signal.SIGTERM)
            try:p.wait(timeout=20)
            except subprocess.TimeoutExpired:os.killpg(p.pid,signal.SIGKILL)
    rc=p.wait()
    p.stdout.close()
    if provider_error and failure is None:failure=provider_error['message']
    capacity_blocked=provider_error is not None and provider_error['kind']=='capacity_exhausted'
    profile_blocked=not capacity_blocked and (provider_error is not None or (rc!=0 and failure not in {'deadline_or_review_cap','foreground_takeover'}))
    result=read(work/'result.json',{})
    if metadata['task_kind']=='analysis':
        from analysis_evidence import safe_result
        save(work/'analysis-result.json',result)
        result,validation=safe_result(result,context.get('authoritative_statistics',{}),str(work/'analysis-result.json'),str(work/'analysis-validation.json'))
        save(work/'analysis-validation.json',validation)
        save(work/'validated-result.json',result)
    minutes=max(5,min(90,int(result.get('next_review_minutes',15 if rc else 30))))
    from continuation import review_interval
    minutes=review_interval(minutes,read(ROOT/'reports/continuation-status.json',{}),
                            read(ROOT/'control/continuation-dispositions.json',{}),review_id)
    if metadata['task_kind'] in {'analysis','coordination'} and next_kind(result) in {'development','repair','science'}:minutes=0
    observed=observed_identity(CODEX_HOME,session_id)
    state={**metadata,'observed_identity':observed,'session_id':session_id,'ended_at':now(),'status':'completed' if rc==0 and not failure else 'failed',
      'returncode':rc,'failure':failure,'failure_kind':provider_error.get('kind') if provider_error else None,
      'provider_error':provider_error,'usage':usage,'result':result,
      'next_review_at':None if capacity_blocked or profile_blocked else datetime.fromtimestamp(time.time()+minutes*60,timezone.utc).isoformat()}
    save(ROOT/'control/active-review.json',state);log('review_completed',review_id=review_id,status=state['status'],next_review_at=state['next_review_at'])
    save(work/'completion.json',state)
    recorder.finish({**state,'next_checkpoint_at':state['next_review_at']})
    if benchmark_work:
        from benchmark_cycle import finish as benchmark_finish
        benchmark_result=benchmark_finish(ROOT,benchmark_work,state,work)
        state['benchmark_status']=benchmark_result['status']
        save(ROOT/'control/active-review.json',state)
        save(work/'completion.json',state)
    if research_work:
        from research_cycle import finish
        research_result=finish(ROOT,research_work,state,work)
        if research_result['status']=='pending_implementation':
            state['next_review_at']=now()
        state['research_cycle_status']=research_result['status']
        save(ROOT/'control/active-review.json',state)
        save(work/'completion.json',state)
    if (capacity_blocked or profile_blocked) and model!='gpt-6-astra':
        save(ROOT/'control/role-blocks'/str(metadata['task_kind']+'.json'),{**state,'scope':'role_only','fallback':False})
        state['next_review_at']=datetime.fromtimestamp(time.time()+300,timezone.utc).isoformat()
        state['result']={**result,'next_task_kind':'development','next_actions':['Inspect scoped role provider failure; do not impersonate failed model.']}
        save(ROOT/'control/active-review.json',state)
        return state
    if capacity_blocked:
        record_capacity_wait(state,provider_error,cfg)
        return state
    if profile_blocked:
        record_profile_wait(provider_error['message'] if provider_error else 'Profile CLI exited unsuccessfully; no fallback',cfg,state)
        return state
    current_run=read(ROOT/'run.json')
    current_run['monitoring']={**current_run.get('monitoring',{}),'status':'waiting-for-checkpoint' if rc==0 else 'review-retry-pending',
      'last_review_id':review_id,'last_review_at':state['ended_at'],'next_review_at':state['next_review_at'],
      'reason':result.get('summary',failure or 'review ended')[:500]}
    save(ROOT/'run.json',current_run)
    return state

def tick(allow_review=True):
    run=read(ROOT/'run.json');cfg=read(ROOT/'control/supervisor.json',{})
    registry=read(ROOT/'control/jobs.json',{'jobs':[]})
    jobs=[j for j in registry['jobs'] if j.get('run_id')==run['run_id']]
    due={str(j['job_id']) for j in jobs if str(j.get('status','')).upper() not in TERMINAL
         and j.get('deadline') and time.time()>=epoch(j['deadline'])}
    previous=read(ROOT/'control/job-stop-state.json',{})
    due={j for j in due if time.time()-previous.get(j,0)>=600}
    if due:
        stop_owned_jobs('registered_job_deadline',due)
        save(ROOT/'control/job-stop-state.json',{**previous,**{j:time.time() for j in due}})
    hours=allocated_hours(jobs,time.time())
    save(ROOT/'reports/watchdog.json',{'checked_at':now(),'mode':cfg.get('mode','foreground'),'deadline':run['deadline'],
      'registered_jobs':len(jobs),'conservative_allocated_gpu_hours':hours,'gpu_budget':run['limits']['max_gpu_hours']})
    if time.time()>=epoch(run['deadline']) or hours>=run['limits']['max_gpu_hours']:
        reason='deadline' if time.time()>=epoch(run['deadline']) else 'gpu_budget'
        stop_owned_jobs(reason)
        save(ROOT/'control/supervisor.json',{**cfg,'mode':'finished','finished_at':now(),'reason':reason})
        log('budget_stop',reason=reason)
        return False
    from continuation import scan
    scan(ROOT)  # Also runs in the independent watchdog; deterministic, no model calls.
    from operations_recovery import project
    project(ROOT)  # Scoped incidents, bounded diagnostic wakes, no model/network calls.
    from live_plan import project as project_live_plan
    project_live_plan(ROOT)
    from benchmark_cycle import project as project_benchmark,dispatch as benchmark_dispatch
    project_benchmark(ROOT)
    from research_cycle import project as project_research,dispatch as research_dispatch
    project_research(ROOT)
    block=recover_recorded_capacity_wait(cfg)
    if block.get('active'):
        if not capacity_resume_requested(block,cfg):return True
        block={**block,'active':False,'status':'capacity_resume_requested','released_at':now()}
        save(ROOT/'control/codex-capacity.json',block);save(ROOT/'reports/codex-capacity.json',block)
        if cfg.get('mode')=='waiting_for_capacity':
            cfg={**cfg,'mode':'autonomous'};save(ROOT/'control/supervisor.json',cfg)
        active=read(ROOT/'control/active-review.json',{})
        save(ROOT/'control/active-review.json',{**active,'next_review_at':now()})
        current_run=read(ROOT/'run.json')
        current_run['monitoring']={**current_run.get('monitoring',{}),'status':'waiting-for-checkpoint',
          'next_review_at':now(),'reason':'Explicit capacity resume requested; same model and account configuration retained.'}
        save(ROOT/'run.json',current_run)
        log('codex_capacity_resume_requested',review_id=block.get('review_id'))
    if not allow_review or cfg.get('mode')!='autonomous' or cfg.get('pause_current'):return True
    # Existing turns finish naturally, including a child inherited across a restart.
    if read(ROOT/'control/active-review.json',{}).get('status') in {'starting','running'}:return True
    try:profile_metadata(cfg)
    except CodexProfileError as error:
        record_profile_wait(error,cfg)
        return False
    requested=read(ROOT/'control/review-request.json',{})
    consumed=read(ROOT/'control/review-request-consumed.json',{})
    if requested.get('event_id') and requested['event_id']!=consumed.get('event_id'):
        save(ROOT/'control/review-request-consumed.json',{'event_id':requested['event_id'],'consumed_at':now(),
          'branches':requested.get('branches',[]),'reason':requested.get('reason'),'session_id':read(ROOT/'control/phase-sessions.json',{}).get(experiment_stage(run),{}).get('session_id')})
        review(str(requested.get('reason','actionable event'))[:500],requested.get('task_kind'),requested.get('research_effort'));return read(ROOT/'control/supervisor.json',{}).get('mode')!='waiting_for_profile'
    benchmark_work=benchmark_dispatch(ROOT)
    if benchmark_work:
        if not benchmark_work.get('blocked'):
            review(benchmark_work['reason'],benchmark_work['task_kind'],benchmark_work['research_effort'],benchmark_work=benchmark_work)
        # No DEV/oversight loop may starve the due full-selection/final-freeze obligation.
        # Manual operator work above retains priority; queued requests are never consumed here.
        return read(ROOT/'control/supervisor.json',{}).get('mode')!='waiting_for_profile'
    from oversight_dispatch import next_task as next_oversight,mark as mark_oversight
    oversight_work=next_oversight(ROOT)
    if oversight_work:
        mark_oversight(ROOT,oversight_work,'running',started_at=now())
        try:
            result=review(oversight_work['title'],oversight_work['task_kind'],oversight_work['research_effort'],oversight_work=oversight_work)
            mark_oversight(ROOT,oversight_work,result.get('status','failed'),ended_at=now(),review_id=result.get('review_id'),result=result.get('result',{}),failure=result.get('failure'))
        except Exception as error:
            mark_oversight(ROOT,oversight_work,'failed',ended_at=now(),failure=str(error)[:500])
            raise
        return read(ROOT/'control/supervisor.json',{}).get('mode')!='waiting_for_profile'
    research_work=research_dispatch(ROOT)
    if research_work:
        # Manual user work and deterministic stop/deadline handling above retain priority.
        # Routine operations cannot erase a claimed direction review or its implementation.
        if not research_work.get('blocked'):
            review(research_work['reason'],research_work['task_kind'],research_work['research_effort'],research_work=research_work)
        return read(ROOT/'control/supervisor.json',{}).get('mode')!='waiting_for_profile'
    from operations_recovery import next_automatic,consume_automatic
    active=read(ROOT/'control/active-review.json',{})
    closed_cycle=active.get('research_phase')=='implementation' and active.get('research_cycle_status')=='closed'
    automatic=next_automatic(ROOT,created_after=active.get('ended_at') if closed_cycle else None)
    if automatic and consume_automatic(ROOT,automatic):
        review(str(automatic.get('reason','actionable automatic event'))[:500],automatic.get('task_kind'),automatic.get('research_effort'));return read(ROOT/'control/supervisor.json',{}).get('mode')!='waiting_for_profile'
    active=read(ROOT/'control/active-review.json',{})
    if closed_cycle:
        # A finite cycle does not become another paid polling loop. New evidence,
        # explicit user work or a live operational event can still dispatch above.
        return True
    next_at=active.get('next_review_at',cfg.get('next_review_at',run['t0']))
    if next_at and time.time()>=epoch(next_at):review('scheduled checkpoint / '+str(active.get('result',{}).get('next_actions',[]))[:400],next_kind(active.get('result',{})))
    return read(ROOT/'control/supervisor.json',{}).get('mode')!='waiting_for_profile'

def main():
    parser=argparse.ArgumentParser();parser.add_argument('--once',action='store_true');args=parser.parse_args()
    lock=(ROOT/'control/supervisor.lock').open('a')
    try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError:return
    save(ROOT/'control/supervisor-runtime.json',{'started_at':now(),'pid':os.getpid(),'python':sys.version,'configuration':read(ROOT/'control/supervisor.json',{}),'source_sha256':{name:hashlib.sha256((ROOT/'control'/name).read_bytes()).hexdigest() for name in ('supervisor.py','model_routing.py','codex_records.py','review-schema-v2.json','analysis_evidence.py','analysis-review-schema.json','live_plan.py','research_cycle.py','research-review-schema.json','research-implementation-schema.json','benchmark_cycle.py','navigation_benchmark.py','benchmark_trends.py','benchmark-cycle-config.json')}})
    log('supervisor_started',pid=os.getpid())
    while True:
        try:keep=tick()
        except Exception as ex:
            log('supervisor_error',error=type(ex).__name__,detail=str(ex)[:300]);keep=True
        if args.once or not keep:break
        time.sleep(60)

if __name__=='__main__':main()
