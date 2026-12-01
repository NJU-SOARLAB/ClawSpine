/** Actual stage and parallel work are evidence based. Clock time is plan-only. */
export const EXECUTION_STAGES = [
  {id:'preflight',label:'准入与开发准备',hours:'0–12h',start:0,end:12},
  {id:'baseline',label:'双模型本地基线',hours:'12–24h',start:12,end:24},
  {id:'evolution',label:'假设迭代与对照',hours:'24–40h',start:24,end:40},
  {id:'compression',label:'消融与冻结',hours:'40–46h',start:40,end:46},
  {id:'holdout',label:'封存集评测',hours:'46–70h',start:46,end:70},
  {id:'final-report',label:'审计与交付',hours:'70–72h',start:70,end:72},
];
const observedNumber=v=>Number.isFinite(v)&&v>=0?v:null;
const count=v=>observedNumber(v)??'—';
export function plannedTimetable(elapsedHours){
  return EXECUTION_STAGES.map(stage=>({...stage,planned_window_now:Number.isFinite(elapsedHours)&&elapsedHours>=stage.start&&elapsedHours<stage.end}));
}
export function buildParallelTracks(run,terminalTaskTrials=null){
  const tracks=run.tracks||{};
  return [
    {id:'development',label:'导航开发对照',status:tracks.navigation_development??'unknown',source:'run.json.tracks.navigation_development',detail:`${count(terminalTaskTrials)} 次开发任务已有终态回执；候选开发与正式演进阶段分别记录。`},
    {id:'formal',label:run.stage_id==='baseline'?'本地冻结基线执行中':'基线冻结与执行',status:tracks.baseline_freeze??'unknown',source:'run.json.tracks.baseline_freeze',detail:'按套件与执行队列冻结、准入；不代表全部基础设施就绪或 228 单元已完成。'},
    {id:'g1',label:'G1 场景与任务集成',status:tracks.g1_integration??'unknown',source:'run.json.tracks.g1_integration',detail:'独立并行状态；其他套件开始基线不会将 G1 标为已就绪。'},
  ];
}
export function buildExecutionProgress(run,progress){
  const explicit=EXECUTION_STAGES.find(stage=>stage.id===run.stage_id);
  const baseline={planned:observedNumber(progress.b0?.planned??progress.planned_b0),admitted:observedNumber(progress.b0?.admitted),completed:observedNumber(progress.b0?.completed),not_run:observedNumber(progress.not_run)};
  const baselineText=`已完成 ${count(baseline.completed)} / ${count(baseline.planned)} · 已准入 ${count(baseline.admitted)} · 历史未执行 ${count(baseline.not_run)}（非当前排队；处置见基线摘要）`;
  const milestones=EXECUTION_STAGES.map(({id,label})=>{
    const current=id===explicit?.id;
    let state=current?'current':'planned',detail=current?'由 run.json.stage_id 明确记录当前阶段。':'计划阶段；尚无该阶段当前或完成的明确记录。';
    if(id==='preflight'&&(baseline.admitted??0)>0){state=current?'current':'observed';detail='部分执行队列已有准入证据；不代表所有基础设施或 G1 已就绪。';}
    if(id==='baseline'){
      if((baseline.admitted??0)>0&&!current)state='observed';
      detail=baselineText+'。'+(baseline.completed!==null&&baseline.planned!==null&&baseline.completed<baseline.planned?'基线尚未全部完成。':'完成单元数不等于成功数，也不自动推进阶段。');
    }
    if(id==='holdout'&&(progress.holdout?.admitted??0)>0){state=current?'current':'observed';detail=`封存集已准入 ${count(progress.holdout.admitted)} · 已完成 ${count(progress.holdout.completed)} / ${count(progress.holdout.planned)}；仅工作量，不推断成功或揭盲。`;}
    return{id,label,state,detail,evidence_source:id==='baseline'||id==='preflight'&&state==='observed'||id==='holdout'&&state==='observed'?'run.json.stage_id + results/events/*.jsonl':'run.json.stage_id'};
  });
  return{version:'actual-stage-v1',stage_id:explicit?.id??null,declared_stage_id:run.stage_id??null,stage_label:explicit?.label??'阶段待核验',phase:run.phase??null,source:'run.json.stage_id',clock_advances_stage:false,baseline,baseline_count_source:'report_snapshot.progress.b0 / not_run; results/events/*.jsonl',milestones,limitations:['阶段变更不自动证明前序工作全部完成；未来里程碑保留为计划。','候选开发、基线冻结与 G1 集成可并行；无明确证据不推断成功、晋级或整体就绪。']};
}
