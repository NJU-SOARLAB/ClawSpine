import React from 'react';
import {displayTime} from './time.mjs';

export default function ControllerWaitSummary({value,showLabel=false}) {
  if(!value)return null;
  const summary=String(value.summary||'');
  const concise=summary.length>110?summary.slice(0,110)+'…':summary;
  const detail=value.detail||summary;
  return <div className="controller-wait-summary" data-wait-kind={value.kind}>
    <p>{showLabel&&<strong>{value.label} · </strong>}{concise}{value.kind==='timer'&&value.wake_at&&<> · {displayTime(value.wake_at)}</>}</p>
    {(detail&&detail!==concise||value.task_ids?.length>0)&&<details><summary>等待依据与完整说明</summary><p>{detail}</p>{value.wake_at&&<p>唤醒时间：{displayTime(value.wake_at)}</p>}{value.task_ids?.length>0&&<p>等待任务：{value.task_ids.map(id=><code key={id}>{id} </code>)}</p>}</details>}
  </div>;
}
