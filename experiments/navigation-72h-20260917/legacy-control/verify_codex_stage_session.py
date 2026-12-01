#!/usr/bin/env python3
"""Bounded real configured medium + durable-session + resume verification; no robot calls."""
from pathlib import Path
from datetime import datetime,timezone
import json,os,subprocess,sys,uuid
from supervisor import ROOT,CODEX_HOME,codex_command,profile_metadata,read,save,emit_usage,now
from codex_records import Recorder

def run_review(review_id,prompt,session_id=None):
    cfg=read(ROOT/'control/supervisor.json',{})
    identity=profile_metadata(cfg)  # No profile/default fallback, even in manual diagnostics.
    work=ROOT/'control/reviews'/review_id;work.mkdir(mode=0o700)
    meta={'review_id':review_id,'stage':'preflight','session_id':session_id,'model':cfg.get('model'),'reasoning_effort':cfg.get('reasoning_effort'),**identity,
      'execution_mode':'persistent-stage-resume' if session_id else 'persistent-stage-new',
      'status':'starting','started_at':now(),'transcript_available':True,
      'reason':'Bounded transport verification, no navigation/evaluation or file mutations by model'}
    rec=Recorder(ROOT,review_id,meta);rec.user_prompt(prompt)
    args=codex_command(cfg,work,session_id)
    save(work/'execution.json',{**meta,'argv':args,'persisted_session':True})
    env=dict(os.environ);env['PATH']=str(ROOT/'dashboard/node_modules/node/bin')+':'+env.get('PATH','')
    env['CODEX_HOME']=str(CODEX_HOME)
    p=subprocess.run(args,input=prompt,text=True,capture_output=True,timeout=180,cwd=ROOT,env=env)
    (work/'stderr.txt').write_text(p.stderr)
    sid=None;usage=None
    for line in p.stdout.splitlines():
        try:event=json.loads(line)
        except json.JSONDecodeError:continue
        rec.event(event)
        if event.get('type')=='thread.started':sid=event.get('thread_id')
        if event.get('type')=='turn.completed':usage=event.get('usage');emit_usage(review_id,usage or {},cfg['model'],sid,identity['model_provider'])
    result=json.loads((work/'result.json').read_text()) if (work/'result.json').exists() else None
    final={**meta,'session_id':sid,'status':'completed' if p.returncode==0 else 'failed','ended_at':now(),'returncode':p.returncode,'usage':usage}
    save(work/'completion.json',final);rec.finish(final)
    if p.returncode or not sid or session_id and sid!=session_id:raise RuntimeError('Actual persistent/resume verification failed; see private receipt')
    return sid,result,final

def main():
    cfg=read(ROOT/'control/supervisor.json',{})
    marker='NAVCHECK_'+uuid.uuid4().hex[:12]
    suffix=datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    common='Do not use tools, access files, browse, edit anything, or call any robot/model API beyond answering this request. Return the required JSON with evidence_paths=[],next_actions=[],work_remaining=true,next_review_minutes=5,needs_user=false,blocker=null. '
    sid,a,first=run_review('stage-session-initialize-'+suffix,
      'This initializes the persistent Codex+GPT6 outer developer session for the authorized navigation72h preflight stage. The research work will be resumed later. For this turn only, remember the diagnostic marker '+marker+'. '+common+'Set summary to SESSION_READY.')
    sid,b,second=run_review('stage-session-resume-check-'+suffix,
      'Transport continuity check of the preceding turn. '+common+'Set summary to the exact diagnostic marker I supplied in my previous message. Do not infer it from a filename or environment.',sid)
    if not b or b.get('summary')!=marker:raise RuntimeError('Resumed session did not retain the prior turn marker')
    # Read ONLY this exact owned session's metadata, never unrelated histories.
    metadata=[];rollout=None
    for day in ['2026/09/17','2026/09/18','2026/09/19']:
        for file in (Path.home()/'.codex/sessions'/day).glob('*'+sid+'*.jsonl'):
            rollout=str(file)
            with file.open() as stream:
                for line in stream:
                    event=json.loads(line)
                    if event.get('type')=='turn_context':
                        payload=event.get('payload',{})
                        metadata.append({k:payload.get(k) for k in ['model','effort','reasoning_effort','cwd'] if k in payload})
    if not metadata or not all(m.get('model')=='gpt-6-astra' and (m.get('effort') or m.get('reasoning_effort'))==cfg.get('reasoning_effort','medium') for m in metadata):
        raise RuntimeError('Persistent session model/effort metadata not verified')
    state=json.loads((ROOT/'control/phase-sessions.json').read_text()) if (ROOT/'control/phase-sessions.json').exists() else {}
    if state.get('preflight',{}).get('session_id') not in [None,sid]:raise RuntimeError('Refusing to replace another registered preflight session')
    state['preflight']={'session_id':sid,'model':'gpt-6-astra','reasoning_effort':cfg.get('reasoning_effort','medium'),'created_at':first['started_at'],
      'updated_at':now(),'last_review_id':second['review_id'],'continuity_verified':True,'rollout_file':rollout}
    save(ROOT/'control/phase-sessions.json',state)
    receipt={'status':'passed','session_id':sid,'model':'gpt-6-astra','reasoning_effort':cfg.get('reasoning_effort','medium'),'same_id_across_two_turns':True,
      'previous_turn_marker_recalled':True,'turn_context':metadata,'rollout_file':rollout,
      'reviews':[first['review_id'],second['review_id']],'task_score':False,'gpu_used':False}
    save(ROOT/'reports/codex-stage-session-verification.json',receipt)
    print(json.dumps(receipt,ensure_ascii=False))

if __name__=='__main__':main()
