import fs from 'node:fs';
import path from 'node:path';

const read=file=>{try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}};
const web=url=>typeof url==='string'&&/^https:\/\/[^/]+\.feishu\.cn\/(?:docx|wiki)\/[A-Za-z0-9]+$/.test(url);
export function reportInputs(root,snapshot){
 const inputs=[path.join(root,'reporting.json'),path.join(root,'reports/feishu-sync.json')];
 const campaign=snapshot.experiment_phase?.campaign;
 if(campaign){
  const plan=read(path.join(campaign,'phase-plan.json'));
  if(plan?.phases?.some(p=>path.resolve(p.root)===path.resolve(root)))inputs.push(path.join(campaign,'reports/campaign-summary.json'),path.join(campaign,'reports/campaign-summary.md'));
 }
 return inputs;
}
export function reportInputStamp(root,snapshot){return reportInputs(root,snapshot).map(file=>{try{const s=fs.statSync(file);return file+':'+s.mtimeMs+':'+s.size;}catch{return file+':absent';}}).join('|');}

export function reportFacts({root,packageRoot,snapshot,addReport}){
 const reports=[],config=read(path.join(root,'reporting.json')),receipt=read(path.join(root,'reports/feishu-sync.json'));
 const runId=snapshot.run?.id;
 const confirmed=receipt?.status==='published'?receipt:receipt?.run_id===runId?receipt?.last_success:null;
 const matched=!!confirmed&&typeof runId==='string'&&confirmed.run_id===runId&&confirmed.identity==='user'&&confirmed.status==='published'&&web(confirmed.document_url)&&typeof confirmed.snapshot_id==='string'&&Number.isFinite(Date.parse(confirmed.synced_at));
 const target=config&&config.run_id===runId&&web(config.document_url)?config.document_url:null;
 const sync={status:receipt?.run_id===runId&&receipt?.status==='failed'?'failed':matched?'synced':target?'pending':'not_configured',
  document_url:matched?confirmed.document_url:target,last_synced_at:matched?confirmed.synced_at:null,last_snapshot_id:matched?confirmed.snapshot_id:null,
  current_snapshot_synced:matched&&confirmed.snapshot_id===snapshot.snapshot_id,identity:matched?'user':null,
  note:matched?'已确认以 soarlab 用户身份发布；同步时点与当前快照分别保留。':target?'本轮飞书目标已配置，尚无完整发布回执。':'本轮飞书同步尚未配置；本地报告可直接查看。',
  error:receipt?.run_id===runId&&receipt?.status==='failed'?receipt.error:null};
 if(receipt&&receipt.run_id!==runId)sync.note='忽略其他运行的同步回执；不能作为本轮已发布证据。';
 if(sync.document_url)reports.push({id:'current-progress',title:'本轮进度与结果（飞书）',url:sync.document_url,external:true,current_run_synced:matched});
 if(packageRoot){
  const repo=path.resolve(packageRoot,'../..');
  const references=config?.run_id===runId&&Array.isArray(config?.local_documents)?config.local_documents:
   ['docs/self-evolution/overnight-iteration-20260923.md','docs/self-evolution/dashboard-observability-repair-20260923.md','docs/self-evolution/dashboard-wiring-audit-20260923.md','docs/self-evolution/minimal-trial-20260921.md','docs/self-evolution/minimal-continuation-20260922.md','docs/self-evolution/dashboard-restoration-20260922.md','docs/self-evolution/infrastructure-repair-20260923.md','docs/token_cost_accounting_2026_9_18.md'];
  for(const relative of references)addReport(path.join(repo,relative),path.basename(relative),repo);
 }
 let delivery={completed:false,source:null,reason:'尚无本轮已结束的汇总报告'};
 const files=reportInputs(root,snapshot);
 const summaryPath=files.find(p=>p.endsWith('/campaign-summary.json'));
 if(summaryPath){
  const base=path.dirname(path.dirname(summaryPath));
  addReport(summaryPath,'本次八小时汇总（JSON）',base);
  addReport(path.join(base,'reports/campaign-summary.md'),'本次八小时汇总报告',base);
  const summary=read(summaryPath),phase=summary?.phases?.find(p=>path.resolve(p.root)===path.resolve(root));
  if(summary&&phase)delivery={completed:summary.campaign?.status==='finished'&&['finished','completed'].includes(phase.status),source:summaryPath,
   generated_at:new Date(fs.statSync(summaryPath).mtimeMs).toISOString(),reason:summary.campaign?.status==='finished'?'汇总报告记录了当前阶段终态':'运行中汇总，尚未收尾'};
 }
 return {reports,report_sync:sync,report_delivery:delivery};
}
