// Display-only static labels. Original operational instructions remain in source details.
export function operationLabels(summary={}){
 const headline=({'Primary CLI is working':'主执行器正在推进任务','Registered jobs active':'已登记作业正在运行','Independent work ready':'后续任务已就绪'})[summary.headline]||({WORKING:'任务正在推进',READY:'后续任务已就绪',NEEDS_EXTERNAL:'需要外部协助',RECOVERING:'正在自动恢复',INVESTIGATING:'正在调查',UNKNOWN:'运行状态待核验',IDLE:'等待下一步安排'})[summary.state]||'运行状态待核验';
 const cli=({running:'运行中',idle:'空闲',stopped:'已停止',unknown:'未知',completed:'已完成'})[summary.primary_cli_state]||'待核验';
 const action=summary.next_action||'';
 let next='查看下一步原始安排';
 if(/^(Continue bounded collection of existing jobs|Collect paired-a5 native receipts)/.test(action))next='收集现有作业回执，核验完整对照及停止 / 释放证据';
 else if(/^Materialize complete deployment\/source manifests/.test(action))next='准备并核验成对试验配置，再提交已登记的对照任务';
 else if(/[\u3400-\u9fff]/.test(action)&&action.length<=90)next=action;
 else if(!action)next='等待来源补充下一步安排';
 return {headline,cli,next};
}
