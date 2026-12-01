import React,{useEffect,useState} from 'react';
import {resourceCapacity} from './tree-search-state.mjs';
import './tree-search.css';
const number=value=>value===null||value===undefined?'—':value.toLocaleString('zh-CN');
export default function ResourceCapacityPane({snapshot,readOnly=false}){
 const [receipt,setReceipt]=useState(null),[draft,setDraft]=useState(''),[editing,setEditing]=useState(false),[busy,setBusy]=useState(false),[message,setMessage]=useState(''),[error,setError]=useState('');
 const projected=snapshot.resource_policy;
 useEffect(()=>{let active=true;fetch('/api/resource-policy').then(async response=>{if(!response.ok)throw new Error('容量配置暂不可用');return response.json();}).then(value=>{if(active){setReceipt(value);setDraft(value.max_gpus===null?'':String(value.max_gpus));}}).catch(value=>{if(active)setError(value.message);});return()=>{active=false;};},[snapshot.run?.run_id]);
 useEffect(()=>{if(projected?.revision)setReceipt(old=>old?.configured_at>(projected.configured_at??0)?old:{...old,...projected});},[projected?.revision,projected?.applied_revision,projected?.status]);
 useEffect(()=>{if(!editing&&receipt)setDraft(receipt.max_gpus==null?'':String(receipt.max_gpus));},[receipt?.revision,editing]);
 const policy=receipt||projected||{},state=resourceCapacity({...snapshot,resource_policy:policy});
 async function save(event){event.preventDefault();if(busy)return;setBusy(true);setError('');setMessage('');try{
  const value=Number(draft);if(!/^\d+$/.test(draft)||!Number.isSafeInteger(value))throw new Error('请输入非负整数');
  const response=await fetch('/api/resource-policy',{method:'POST',headers:{'Content-Type':'application/json','X-Oversight-Token':policy.csrf_token},body:JSON.stringify({max_gpus:value,expected_revision:policy.revision})});
  const result=await response.json();if(!response.ok){if(response.status===409){const fresh=await fetch('/api/resource-policy');if(fresh.ok)setReceipt(await fresh.json());}throw new Error(result.error||'保存失败');}
  setReceipt({...result,csrf_token:policy.csrf_token});setEditing(false);setMessage('已保存，等待调度器应用');
 }catch(value){setError(value.message);}finally{setBusy(false);}}
 return <section className="panel resource-capacity" aria-label="弹性资源容量">
  <div className="section-head"><div><span className="tree-search-kicker">ELASTIC CAPACITY</span><h3>按需求派工，按上限用卡</h3></div><span className={'pill '+(state.shrinking?'amber':'')}>{state.shrinking?'收缩中':state.ceiling===0?'暂停新增 GPU':policy.status==='applied'?'配置已应用':policy.status==='invalid'?'配置待修复':'等待配置应用'}</span></div>
  <div className="resource-capacity-grid">{[['GPU 总上限',state.ceiling],['已分配 GPU',state.allocated],['云端排队 GPU',state.pending],['执行中任务',state.activeEpisodes],['内部待测任务',state.internalQueued]].map(([label,value])=><div key={label}><span>{label}</span><strong>{number(value)}</strong></div>)}</div>
  <form className="resource-capacity-edit" onSubmit={save}><label htmlFor="gpu-ceiling">总 GPU 上限</label><input id="gpu-ceiling" aria-label="总 GPU 上限" type="number" min="0" step="1" value={draft} disabled={readOnly||!policy.editable||busy} onChange={event=>{setDraft(event.target.value);setEditing(true);setMessage('');}}/><button type="submit" disabled={readOnly||!policy.editable||!editing||busy}>{busy?'保存中…':'保存'}</button><span>每作业卡数与每卡任务量由 Controller 调整</span></form>
  {state.shrinking&&<p className="resource-capacity-note">当前占用高于新上限；已开始的试验完成后释放，暂停超额新增申请。</p>}
  {state.unknown>0&&<p className="resource-capacity-note">另有 {number(state.unknown)} 张卡的作业状态待核对，仍保留资源预留。</p>}
  {Object.keys(state.providers).length>0&&<div className="resource-provider-strip">{Object.entries(state.providers).map(([name,value])=><span key={name}>{name}<strong>{number(value.in_use??value.active)} / {number(value.limit)}</strong>模型请求</span>)}</div>}
  {(error||policy.error)&&<p className="notice danger" role="alert">{error||policy.error}</p>}{message&&<p className="resource-capacity-note" role="status">{message}</p>}
 </section>;
}
