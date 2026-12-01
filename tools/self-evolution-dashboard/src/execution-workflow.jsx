import React, {useId, useState} from 'react';
import ControllerWaitSummary from './controller-wait-summary.jsx';
import AlgorithmCoverage from './algorithm-coverage.jsx';
import './execution-workflow.css';

export const executionStateLabels = {
  ended_with_gaps:'已结束 · 有缺项', current:'执行中', observed:'已有执行证据',
  planned:'待运行', completed:'已完成', partial:'部分完成', blocked:'存在阻塞',
  not_completed:'本轮未完成', not_configured:'本轮未配置', waiting:'等待前置',
};

const setupIds = ['resource-preflight', 'initial-smoke'];
const loopIds = ['research', 'hypothesis', 'candidate-smoke', 'dev', 'selection', 'decision'];
const defaultCloseoutIds = ['freeze', 'holdout', 'final-report'];
const subtitles = {
  'resource-preflight':'资源、数据与运行时', 'initial-smoke':'初始基线接入 · 完成后保留',
  baseline:'固定参照 · 有效测量', hypothesis:'根据证据提出改动',
  'candidate-smoke':'每个新版本独立检查', dev:'开发集试验与反馈',
  selection:'同条件配对比较', decision:'保留、修订或结束本轮',
  ablation:'需要归因时开展', freeze:'选定版本与产物', holdout:'封存集独立评测',
  'final-report':'汇总证据与交付',
};

function Node({node, current, selected, detailId, onSelect}) {
  if (!node) return null;
  return <button type="button" className={`execution-node execution-node--${node.state}${current?' is-current':''}${selected?' is-selected':''}`}
    data-stage={node.id} data-state={node.state} data-current={current||undefined}
    aria-current={current?'step':undefined} aria-expanded={selected} aria-controls={detailId}
    onClick={()=>onSelect(node.id)} title={`${node.label}：${node.detail||executionStateLabels[node.state]||node.state}`}>
    <span className="execution-node-heading"><i className={`execution-state-dot execution-state-dot--${node.state}`}/><strong>{node.label}</strong><span className="execution-node-open" aria-hidden="true">↗</span></span>
    <span className="execution-node-subtitle">{node.subtitle||subtitles[node.id]}</span>
    <span className="execution-node-bottom"><span>{node.state_label||executionStateLabels[node.state]||node.state}</span>{node.planned>0&&<strong className="execution-node-count">{node.done??0}<small> / {node.planned}</small></strong>}</span>
    {node.count_label&&<span className="execution-node-measurement">{node.count_label}</span>}
    {node.unmeasured>0&&<span className="execution-node-measurement">有效测量 · {node.terminal??0} 项已终结</span>}
  </button>;
}

export default function ExecutionWorkflow({workflow,compact=false}) {
  const detailId = useId();
  const [chosenId, setChosenId] = useState(null);
  const nodes = workflow.nodes||[];
  const pipeline=workflow.pipeline;
  const closeoutIds=pipeline?['selection',...defaultCloseoutIds]:defaultCloseoutIds;
  const byId = Object.fromEntries(nodes.map(node=>[node.id,node]));
  const activeLoopIds=(workflow.loop_node_ids||loopIds).filter(id=>byId[id]);
  const currentIds = (workflow.current_node_ids||[]).filter(id=>byId[id]);
  const initialId = currentIds[0]||nodes.find(node=>node.state==='blocked')?.id;
  const selectedId = chosenId===null?(compact?'':initialId):chosenId;
  const selected = byId[selectedId];
  const controllerBlocked = !workflow.run_finished&&workflow.controller?.blocked;
  const waitStatus=workflow.wait_status;
  const showWait=!workflow.run_finished&&waitStatus&&(currentIds.length===0||controllerBlocked);
  const needsAttention=showWait&&['needs_attention','needs_planning','blocked'].includes(waitStatus.kind);
  const select = id=>setChosenId(selectedId===id?'':id);
  const renderNode = id=><Node key={id} node={byId[id]} current={currentIds.includes(id)} selected={selectedId===id} detailId={detailId} onSelect={select}/>;
  const rows = (ids, group)=><div className={`execution-flow-row execution-flow-row--${group}`}>{ids.filter(id=>byId[id]).map((id,index)=><React.Fragment key={id}>{index>0&&<span className="execution-flow-arrow" aria-hidden="true">→</span>}{renderNode(id)}</React.Fragment>)}</div>;
  const preparationComplete=setupIds.every(id=>byId[id]?.state==='completed');
  const preparation=<section className="execution-flow-section execution-flow-section--setup" aria-label="一次性资源与初始接入">
    <div className="execution-flow-heading"><span className="execution-flow-index">01</span><h4>资源与初始接入</h4><span>初次接入完成后保留结果</span></div>{rows(setupIds,'setup')}
  </section>;
  const closeout=<section className="execution-flow-section execution-flow-section--closeout" aria-label="实验收尾与交付">
    <div className="execution-flow-heading"><span className="execution-flow-index">03</span><h4>收尾与交付</h4><span>按本轮配置执行</span></div>{rows(closeoutIds,'closeout')}
  </section>;
  const closeoutActive=closeoutIds.some(id=>currentIds.includes(id)||['blocked','ended_with_gaps'].includes(byId[id]?.state));
  return <div className="execution-workflow" data-workflow-version={workflow.version||'v1'}>
    <div className={`execution-current${controllerBlocked||needsAttention?' execution-current--blocked':''}${showWait&&!needsAttention?' execution-current--waiting':''}`}>
      <span className="execution-current-label"><i/>{workflow.run_finished?'本轮已结束':showWait?waitStatus.label:controllerBlocked?'负责人暂时阻塞':'当前步骤'}</span>
      <div className="execution-current-content">{currentIds.length>0?<div className="execution-current-steps">{currentIds.map(id=><button key={id} type="button" onClick={()=>setChosenId(id)}>{byId[id].label}<span>{byId[id].state_label||executionStateLabels[byId[id].state]||byId[id].state}</span></button>)}</div>:!showWait&&<span className="execution-current-empty">{workflow.run_finished?'各步骤保留实际完成情况。':workflow.controller?.detail||'等待下一项任务'}</span>}
        {showWait?<ControllerWaitSummary value={waitStatus}/>:controllerBlocked&&workflow.controller?.detail&&<p>{workflow.controller.detail}</p>}
      </div>
      <div className="execution-flow-legend" aria-label="流程状态图例"><span><i className="execution-state-dot execution-state-dot--completed"/>完成</span><span><i className="execution-state-dot execution-state-dot--current"/>执行中</span><span><i className="execution-state-dot execution-state-dot--blocked"/>阻塞</span></div>
    </div>

    {compact&&preparationComplete?<details className="execution-preparation-summary"><summary><i className="execution-state-dot execution-state-dot--completed"/>初始接入已完成 <span>资源 {byId['resource-preflight'].done}/{byId['resource-preflight'].planned} · 冒烟 {byId['initial-smoke'].done}/{byId['initial-smoke'].planned}</span></summary>{preparation}</details>:preparation}

    <div className="execution-parallel-fork"><span aria-hidden="true">⑂</span><strong>{pipeline?'基线先行 · 并行准备':'历史流程'}</strong><span>{pipeline?'完整 B0 后才开启候选 GPU 测量；研究与 CPU 实现可同步准备':'原记录中基线测评与版本迭代并行；保留当时工作与证据流转'}</span></div>
    <div className="execution-parallel-tracks" aria-label={pipeline?'基线测评与并行方案准备':'历史基线与候选迭代'}>
    <section className="execution-flow-section execution-flow-section--baseline" aria-label="并行路径：固定基线测评" data-parallel-track="baseline">
      <div className="execution-flow-heading"><span className="execution-track-label">对照线</span><h4>固定基线测评</h4><span>{pipeline?'全量 B0 是候选 GPU 测量前置':'原运行固定参照'}</span></div>
      <div className="execution-baseline-track">{renderNode('baseline')}<p>{pipeline?'基线通过可运行检查后完成固定 DEV 与 selection；导航失败也属于有效测量。':'原运行基线与候选按各自冒烟回执执行。'}<br/>{pipeline?'方案研究与 CPU 实现可以并行；候选 GPU 工作等待后端基线放行。':'保留当时覆盖与结果，不据此表示新运行的依赖关系。'}</p></div>
    </section>

    <section className="execution-flow-section execution-flow-section--loop" aria-label="每个新版本的进化循环" data-parallel-track="iteration">
      <div className="execution-flow-heading"><span className="execution-track-label">迭代线</span><h4>版本进化循环</h4><span>{pipeline?'小型可运行检查 → 局部 DEV → 按证据扩展':'原记录的版本迭代'}</span><span className="execution-loop-badge">↻ 反复迭代</span></div>
      {!workflow.algorithm_coverage&&<p className="execution-history-note">节点数量为历史累计；旧失败保留在历史记录中，不代表当前版本的补跑清单。</p>}
      <div className="execution-loop-track" style={{'--loop-edges':Math.max(0,activeLoopIds.length-1),'--loop-inset':`${50/Math.max(1,activeLoopIds.length)}%`}}>
        {rows(activeLoopIds,'loop')}
        <div className="execution-loop-return" aria-label={byId.research?'结果与证据返回方案评审，进入下一轮':'分析后修订假设，返回下一轮'}><span>{byId.research?'← 结果与证据回到方案评审 / 继续下一版':'← 修订假设 / 继续下一版'}</span></div>
      </div>
      {byId.research&&<div className="execution-research-context"><p>本版方案只看明确来源；新结果分析或后续方案研究可与测试并行。</p>{workflow.research_context?.history?.total>0&&<details><summary>研究历史 · 已完成 {workflow.research_context.history.completed} 次，共 {workflow.research_context.history.total} 次</summary><div className="execution-evidence-tasks">{workflow.research_context.history.task_ids.map(id=><code key={id}>{id}</code>)}</div></details>}</div>}
      {byId.ablation&&(compact&&byId.ablation.state==='not_configured'?<details className="execution-optional-summary"><summary>候选消融 · 本轮未配置</summary>{renderNode('ablation')}</details>:<div className={`execution-ablation-branch${byId.ablation.state==='not_configured'?' is-unconfigured':''}`}><span className="execution-branch-caption">分析需要归因时</span><span className="execution-optional-arrow" aria-hidden="true">⇢</span>{renderNode('ablation')}<span className="execution-optional-arrow" aria-hidden="true">⇢</span><span className="execution-branch-caption">带回分析结果<br/><small>必要时继续迭代</small></span></div>)}
      <AlgorithmCoverage coverage={workflow.algorithm_coverage} pipeline={pipeline} runStatus={workflow.run_finished?'stopped':pipeline?.run_status}/>
      {workflow.historical_nodes?.length>0&&<details className="execution-history-summary"><summary>历史累计与失败记录 · 保留原始结果</summary><div className="table-wrap"><table><thead><tr><th>阶段</th><th>历史完成 / 登记</th><th>原始任务</th></tr></thead><tbody>{workflow.historical_nodes.map(node=><tr key={node.id}><td>{node.label}</td><td>{node.done??0} / {node.planned??0}<small>{node.state==='ended_with_gaps'?'历史含未完成或失败记录':executionStateLabels[node.state]||node.state}</small></td><td><details><summary>关联 {node.task_ids?.length||0} 个任务</summary>{node.task_ids?.map(id=><p key={id}><code>{id}</code></p>)}</details></td></tr>)}</tbody></table></div></details>}
    </section>
    </div>

    <div className="execution-phase-connector execution-parallel-join"><span aria-hidden="true">⑃</span><span>{pipeline?'冻结最终 shortlist，再做全量 selection 配对与交付':'汇合基线与候选证据，决定收尾后执行交付步骤'}</span></div>

    {compact&&!closeoutActive?<details className="execution-closeout-summary"><summary>收尾与交付 <span>{closeoutIds.filter(id=>byId[id]?.state==='completed').length} 项完成 · {closeoutIds.filter(id=>byId[id]?.state==='not_configured').length} 项未配置</span></summary>{closeout}</details>:closeout}

    <div id={detailId} className={`execution-node-evidence${selected?' is-open':''}`} aria-live="polite">
      {selected?<><div className="execution-evidence-heading"><strong>{selected.label}</strong><span>{selected.state_label||executionStateLabels[selected.state]||selected.state}</span><button type="button" onClick={()=>setChosenId('')} aria-label="收起步骤依据">×</button></div><p>{selected.detail||'尚无执行依据。'}</p>
        {selected.task_ids?.length>0&&<details><summary>关联任务 · {selected.task_ids.length}</summary><div className="execution-evidence-tasks">{selected.task_ids.map(id=><code key={id}>{id}</code>)}</div></details>}
        {selected.evidence_source&&<small>来源：{selected.evidence_source}</small>}
      </>:<span>点击任一步骤，查看实际依据与关联任务。</span>}
    </div>
  </div>;
}
