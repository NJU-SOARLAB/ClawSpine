import React from 'react';
import {FactTable} from './fact-presentation.jsx';
import {displayTime} from './time.mjs';

const labels={passed:'通过',failed:'未通过',runtime_check:'回执检查中',running:'检查中',pending:'待检查',uncertain:'证据不足',unavailable:'服务不可用',cancelled:'已取消'};

function SmokeTable({rows, purpose}) {
  return <div className="table-wrap"><table><thead><tr><th>Benchmark / 主模型</th><th>用途 / 版本</th><th>检查结论</th><th>实际证据</th></tr></thead><tbody>{rows.map((row,index)=><tr key={row.task_id||`${row.scope}|${row.model}|${row.candidate_id}|${index}`} data-smoke-candidate={row.candidate_id} data-smoke-state={row.state}>
    <td>{row.benchmark||row.scope||'范围未记录'}<small>{row.model||'模型未记录'}</small></td>
    <td>{purpose(row)}<small>{row.candidate_id||'版本未记录'}</small></td>
    <td><span className={`pill ${row.state==='passed'?'blue':'amber'}`}>{labels[row.state]||row.state||'待检查'}</span></td>
    <td><details><summary>{row.summary||'等待检查回执'}</summary>{row.task_id&&<p>任务：<code>{row.task_id}</code></p>}{row.updated_at&&<p>记录时间：{displayTime(row.updated_at)}</p>}<FactTable value={row.checks}/>{row.checker==='native_receipts'?<p>原生回执检查 · 无模型审阅会话</p>:<FactTable value={row.reviewer}/>}<FactTable value={row.diagnostics}/></details></td>
  </tr>)}</tbody></table></div>;
}

export default function CurrentSmoke({checks,execution}) {
  const history=Array.isArray(checks)?checks:[];
  const bindings=execution?.workflow?.baseline_bindings;
  const bound=Array.isArray(bindings)&&bindings.length>0;
  if(!bound&&!history.length)return null;
  const initial=bound?bindings.map(binding=>({...binding.check,scope:binding.scope,model:binding.model,
    candidate_id:binding.candidate_id,task_id:binding.task_id,state:binding.state})):[];
  const initialTaskIds=new Set(initial.map(row=>row.task_id).filter(Boolean));
  const candidateSmoke=execution?.workflow?.nodes?.find(node=>node.id==='candidate-smoke');
  const candidateIds=new Set([...(candidateSmoke?.candidate_ids||[]),...(candidateSmoke?.checks||[]).map(row=>row.candidate_id)]);
  const purpose=row=>initialTaskIds.has(row.task_id)?'初始基线':candidateIds.has(row.candidate_id)?'候选版本冒烟':'其他历史检查';
  return <section className="panel current-smoke" aria-label={bound?'初始基线冒烟与候选检查历史':'冒烟检查历史'}>
    <div className="section-head"><h3>{bound?'初始基线冒烟接入':'冒烟检查记录'}</h3>{bound&&<span className="pill" data-initial-smoke-summary>{initial.filter(row=>row.state==='passed').length} / {initial.length} 通过</span>}</div>
    <p className="subtle">{bound?'初始接入按声明的基线版本与回执保留。每个新版本的小型可运行检查记录在对应版本下；导航表现与记忆检索质量属于评测诊断。':'历史快照未提供初始基线绑定；以下按原记录展示，不从最新候选推断初始接入结果。'}</p>
    {bound&&<SmokeTable rows={initial} purpose={()=>'初始基线'}/>}
    <details className="smoke-history"><summary>全部冒烟历史 · {history.length} 条（含候选版本冒烟）</summary><p className="subtle">保留初始接入、候选检查及失败记录；按版本和任务分别查看。</p><SmokeTable rows={history} purpose={purpose}/></details>
  </section>;
}
