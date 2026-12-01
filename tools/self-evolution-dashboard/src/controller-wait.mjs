const asList=value=>Array.isArray(value)?value:[];
const activeStates=new Set(['ready','running','waiting_external']);

/** Describe saved wait receipts only; reading the dashboard never schedules work. */
export function controllerWaitState(controller={},tasks=null) {
  const wait=controller.wait||{},liveness=controller.liveness||{};
  const waitIds=asList(wait.task_ids),byId=new Map(asList(tasks).map(task=>[task.id,task]));
  const liveWaitIds=tasks===null?waitIds:waitIds.filter(id=>activeStates.has(byId.get(id)?.state));
  const external=wait.external_dependency;
  const validExternal=external&&['external','operator'].includes(external.kind)&&external.scope&&external.needed_action;
  const reason=typeof wait.reason==='string'?wait.reason:'';
  const rawWake=wait.wake_at||controller.next_wake_at;
  const wakeAt=typeof rawWake==='number'&&Number.isFinite(rawWake)?new Date(rawWake<1e12?rawWake*1000:rawWake).toISOString():rawWake||null;
  const result=(kind,label,summary,detail=reason)=>({kind,label,summary,detail,task_ids:liveWaitIds,
    wake_at:wakeAt,external_dependency:validExternal?external:null});
  if(liveness.status==='needs_attention')return result('needs_attention','需要处理','负责人未提供可推进的工作或等待条件，需要检查后继续。',liveness.message||reason);
  if(liveness.status==='recovery_pending')return result('needs_planning','需要继续规划','等待条件未绑定有效触发，负责人正在重新规划。',liveness.message||reason);
  if(controller.status==='blocked')return result('blocked','负责人暂时阻塞',`负责人执行受阻${controller.last_error?.code?`（${controller.last_error.code}）`:''}。`,controller.last_error?.message||reason);
  if(controller.status==='recovering')return result('needs_planning','需要继续规划','负责人正在恢复并重新安排后续工作。',liveness.message||reason);
  if(['running','starting'].includes(controller.status))return result('planning','负责人规划中','负责人正在处理任务与安排后续工作。');
  if(validExternal)return result('external',external.kind==='operator'?'等待用户处理':'等待外部条件',`${external.scope}：${external.needed_action}`);
  if(liveWaitIds.length)return result('tasks','等待任务',`等待 ${liveWaitIds.length} 项已登记任务的回执。`);
  if(wait.wake_at||controller.next_wake_at)return result('timer','等待定时唤醒','已记录下一次唤醒时间。');
  const liveWork=asList(tasks).filter(task=>!['controller','conversation','integrity'].includes(task.kind)&&activeStates.has(task.state));
  if(liveWork.length)return result('tasks','等待任务',`${liveWork.length} 项已登记工作尚未终结。`);
  if(controller.status==='waiting')return result('needs_planning','需要继续规划','当前没有有效等待任务、唤醒时间或外部条件。');
  if(controller.status==='queued')return result('tasks','等待任务','负责人后续工作已排队。');
  return result('idle','等待任务','当前没有正在执行或排队的实验任务。');
}
