#!/usr/bin/env python3
"""Reusable bounded outer maintenance. Uses the same role policy and CLI as supervisor."""
import argparse,json,os,subprocess,sys,fcntl
from pathlib import Path
from supervisor import ROOT,CODEX_HOME,read,save,now,codex_command,profile_metadata,emit_usage,cli_failure
from model_routing import select,role_prompt,observed_identity
from codex_records import Recorder

def launch(work,task_kind,prompt,timeout=180,research_effort=None,evidence_path=None):
    work=Path(work).resolve();work.relative_to(ROOT/'control/maintenance')
    work.mkdir(parents=True,exist_ok=True)
    with (work/'launch.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if (work/'dispatch.json').exists():raise ValueError('Dispatch already exists; never overwrite history or silently retry')
        cfg=select(read(ROOT/'control/supervisor.json',{}),task_kind,research_effort)
        identity=profile_metadata(cfg);args=codex_command(cfg,work)
        meta={**identity,'model':cfg['model'],'reasoning_effort':cfg['reasoning_effort'],
          'task_kind':cfg['task_kind'],'routing_policy':cfg['routing_policy'],'review_id':work.name,
          'execution_mode':'bounded-maintenance','started_at':now(),'status':'starting'}
        save(work/'dispatch.json',{**meta,'argv':args,'timeout_seconds':timeout})
        rec=Recorder(ROOT,work.name,meta)
        if cfg['task_kind']=='analysis':
            from analysis_evidence import packet
            evidence=packet(ROOT,evidence_path);save(work/'analysis-input.json',evidence)
            prompt+=' Authoritative source-bound statistics: '+json.dumps(evidence)+'. Return statistics with exact counts, denominator, percent, dimension and source_sha256. Do not publish prose to official reports or handoffs.'
        prompt=role_prompt(cfg)+prompt+' Return review-schema-v2 JSON, including next_task_kind.'
        (work/'prompt.txt').write_text(prompt);rec.user_prompt(prompt)
        env=dict(os.environ);env['CODEX_HOME']=str(CODEX_HOME)
        env['PATH']=str(ROOT/'dashboard/node_modules/node/bin')+':'+env.get('PATH','')
        failure=None;usage=None
        with (work/'cli.jsonl').open('w') as out,(work/'stderr.txt').open('w') as err:
            process=subprocess.Popen(args,stdin=subprocess.PIPE,stdout=out,stderr=err,text=True,cwd=ROOT,env=env,start_new_session=True)
            try:process.communicate(prompt,timeout=timeout)
            except subprocess.TimeoutExpired:
                import signal
                os.killpg(process.pid,signal.SIGTERM)
                try:process.wait(timeout=15)
                except subprocess.TimeoutExpired:os.killpg(process.pid,signal.SIGKILL);process.wait()
                failure={'kind':'bounded_timeout','message':'Authorized role validation wall cap reached'}
        for line in (work/'cli.jsonl').read_text().splitlines():
            try:event=json.loads(line)
            except ValueError:continue
            rec.event(event)
            failure=cli_failure(event,rec.sanitizer) or failure
            if event.get('type')=='turn.completed':
                usage=event.get('usage',{})
                emit_usage(work.name,usage,cfg['model'],rec.meta.get('session_id'),identity['model_provider'])
        observed=observed_identity(CODEX_HOME,rec.meta.get('session_id'))
        mismatch=any(observed.get(k)!=v for k,v in [('model',cfg['model']),('effort',cfg['reasoning_effort']),('model_provider',identity['model_provider'])])
        final={**meta,'session_id':rec.meta.get('session_id'),'status':'completed' if process.returncode==0 and not failure and not mismatch else 'failed',
          'ended_at':now(),'returncode':process.returncode,'failure':failure,'observed_identity':observed,
          'identity_verified':not mismatch,'identity_scope':'CLI session metadata; upstream serving implementation not independently attested',
          'usage':usage,'billing':{'actual_cost':None,'status':'unknown'},'result':read(work/'result.json',{})}
        if cfg['task_kind']=='analysis':
            from analysis_evidence import safe_result
            save(work/'analysis-result.json',final['result'])
            final['result'],validation=safe_result(final['result'],evidence,str(work/'analysis-result.json'),str(work/'analysis-validation.json'))
            save(work/'analysis-validation.json',validation)
        save(work/'completion.json',final);rec.finish(final)
        return final
if __name__=='__main__':
    p=argparse.ArgumentParser();p.add_argument('--work',required=True);p.add_argument('--task-kind',required=True)
    p.add_argument('--prompt-file',required=True);p.add_argument('--timeout',type=int,default=180);p.add_argument('--research-effort');p.add_argument('--evidence-path')
    a=p.parse_args();r=launch(a.work,a.task_kind,Path(a.prompt_file).read_text(),a.timeout,a.research_effort,a.evidence_path)
    print(json.dumps({k:r.get(k) for k in ('review_id','model','reasoning_effort','status','session_id','observed_identity','usage','failure')}))
    sys.exit(0 if r['status']=='completed' else 1)
