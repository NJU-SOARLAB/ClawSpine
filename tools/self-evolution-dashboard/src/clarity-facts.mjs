import {readCloseoutFacts,projectCloseout} from './blocker-closeout.mjs';
// Read-only, source-bound view metadata. Never modifies a freeze or score event.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
const read=(root,file)=>{try{return JSON.parse(fs.readFileSync(path.join(root,file),'utf8'));}catch{return null;}};
const suites=[['R2R-CE','local-b0-v1'],['RxR-CE','local-rxr-b0-v1'],['HM3D ObjectNav','local-objectnav-b0-v1'],['HM3D-OVON','local-ovon-b0-v1'],['GOAT','local-goat-b0-v1'],['MP3D-EQA','local-eqa-b0-v1']];
export function readClarityFacts(root,run,events=[]){
 const coverage=[],sources=[],failures=[];
 for(const [suite,ns] of [...suites,['R2R-CE','p3-selection-v1'],['RxR-CE','p3-rxr-selection-v1'],['HM3D ObjectNav','p3-objectnav-selection-v1'],['MP3D-EQA','eqa-aux-distance-a1/supplemental-v1']]){
  const file=`control/habitat/${ns}/freeze-receipt.json`,f=read(root,file);if(!f?.candidate_id)continue;
  const splits=f.cohorts?.map(c=>c.split)??((f.selection_prepared||ns==='p3-rxr-selection-v1'||ns==='p3-objectnav-selection-v1')?['selection']:[]);
  const source={path:file,at:f.at,sha256:createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex')};sources.push(source);
  for(const model of run.models)for(const split of splits)coverage.push({candidate_id:f.candidate_id,suite,model,split,condition:f.condition,baseline:suites.some(([s,n])=>s===suite&&n===ns),source});
  const completion=read(root,`control/habitat/${ns}/completion.json`);
  if(completion?.candidate_id===f.candidate_id)for(const g of completion.groups||[])if(g.pre_admission_terminal_failures)failures.push({candidate_id:f.candidate_id,suite,split:g.split,model:g.model,count:g.pre_admission_terminal_failures,source:`control/habitat/${ns}/completion.json`,at:completion.at});
 }
 const handoffPath='control/HANDOFF.md';let handoff=null;try{const body=fs.readFileSync(path.join(root,handoffPath),'utf8');handoff={path:handoffPath,sha256:createHash('sha256').update(body).digest('hex'),at:body.split('\n')[0],text:body.split(/(?=^## )/m).filter(section=>/^## (Sealed results|Prior native|Viewport|Prospective formal)/.test(section)).join('\n')};}catch{}
 const blockers=['control/g1/lightwheel-memory-native-a4/recovery/closure.json','control/g1/actor-memory-transport-a5/validation.json'].map(file=>{const d=read(root,file);return d?{path:file,at:d.at,sha256:createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex'),status:d.status,failure_evidence:d.failure_evidence,source_proven_blocker:d.source_proven_blocker,formal_G1_pending:d.formal_G1_pending,actual_scheduled_actor_uid_connect_test:d.actual_scheduled_actor_uid_connect_test,models:d.models?.map(m=>({model:m.model,native_dispatched:m.native_dispatched,observed_error:m.observed_error,native_session_visibility_receipt_returned:m.native_session_visibility_receipt_returned}))}:null;}).filter(Boolean);
 return {coverage,failures,sources,handoff,blockers,closeout:readCloseoutFacts(root,run,events)};
}
export function applyClarity(suiteMetrics,progress,facts={}){
 const declared=facts.coverage||[];
 for(const r of suiteMetrics){
  const matches=x=>x.candidate_id===r.candidate_id&&x.suite===r.suite&&x.model===r.model&&x.split===r.split;
  const c=declared.find(matches);r.declared_coverage=c||null;
  r.scope_status=c?'declared':r.admitted>0?'observed_coverage':'not_applicable';
  r.failed_before_admission=(facts.failures||[]).filter(matches).reduce((n,x)=>n+x.count,0);
  r.executed=r.completed;r.terminal=r.completed+r.failed_before_admission;r.invalid=Math.max(0,r.completed-r.valid);
  r.pending=c?Math.max(0,r.planned-r.terminal):0;
  r.status=r.scope_status==='not_applicable'?'not_applicable':r.pending?'pending':r.failed_before_admission?'terminal_with_pre_admission_failure':'terminal';
  if(r.condition_conflict){for(const k of ['success_rate','conservative_success_rate','spl','ne','ndtw','baseline_delta_pp'])r[k]=null;}
 }
 const rows=suiteMetrics.filter(r=>r.declared_coverage?.baseline&&['dev','selection'].includes(r.split));
 // G1 has a fixed inventory allocation, but no admitted baseline candidate yet.
 for(const r of suiteMetrics.filter(r=>r.suite==='G1 Sonic'&&r.candidate_id===r.baseline_candidate_id))rows.push({...r,scope_status:'planned_inventory',status:r.completed?'in_progress':'blocked_pending',pending:Math.max(0,r.planned-r.terminal),declared_coverage:{source:{path:'capture/plan.md + control/HANDOFF.md'},baseline:true},candidate_pending:!r.admitted});
 const sum=k=>rows.reduce((n,r)=>n+(r[k]||0),0);
 const family={version:'source-bound-baseline-family-v1',rows,planned:progress.planned_b0,completed:sum('completed'),executed:sum('executed'),valid:sum('valid'),invalid:sum('invalid'),failed_before_admission:sum('failed_before_admission'),terminal:sum('terminal'),blocked_pending:rows.filter(r=>r.status==='blocked_pending').reduce((n,r)=>n+r.pending,0),pending:sum('pending'),sources:facts.sources||[],blocker_source:facts.handoff||null,blocker_updates:facts.blockers||[]};
 family.reconciled=family.terminal+family.pending===family.planned&&family.completed===progress.b0.completed;
 family.closeout=projectCloseout(facts.closeout,family,progress);
 return family;
}
