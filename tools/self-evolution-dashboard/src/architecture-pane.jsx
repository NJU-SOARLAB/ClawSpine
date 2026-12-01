import React from 'react';
import {buildArchitectureState, architectureStatusLabels} from './architecture-state.mjs';
import ControllerResearchPane from './controller-research-pane.jsx';
import './architecture-pane.css';

const positions = {
  user: [18, 24], controller: [218, 24], memory: [418, 24],
  research: [218, 124],
  code: [18, 224], executor: [218, 224], worker: [418, 224],
  facts: [18, 324], evaluator: [218, 324], dsh: [418, 324],
};
const paths = {
  'user-controller': 'M182 60 H212', 'controller-memory': 'M382 60 H412',
  'controller-code': 'M248 96 V110 H100 V218', 'controller-executor': 'M352 96 H402 V208 H320 V218',
  'executor-worker': 'M382 260 H412', 'worker-dsh': 'M500 296 V318',
  'dsh-evaluator': 'M418 360 H388', 'evaluator-facts': 'M218 360 H188',
  'code-facts': 'M100 296 V318', 'facts-controller': 'M182 350 H198 V104 H278 V96',
  'facts-research':'M182 376 H188 V210 H270 V202',
  'memory-research':'M500 96 V160 H388',
  'research-controller':'M310 124 V102',
};

export default function ArchitecturePane({snapshot, onNavigate}) {
  const state = buildArchitectureState(snapshot);
  const recovery=state.nodes.find(node=>node.id==='recovery');
  return <section className="panel architecture-pane" aria-label="0925 方案架构与实时活动">
    <div className="architecture-heading"><div><span className="architecture-kicker">SYSTEM IN MOTION</span><h3>一个负责人，两条进化路径</h3></div><span className="architecture-design-date">09.25 方案</span></div>
    <div className="architecture-legend" aria-label="架构图状态图例">{['active', 'recent', 'ready', 'waiting', 'unknown'].map(status => <span key={status}><i className={`architecture-dot architecture-dot--${status}`}/>{architectureStatusLabels[status]}</span>)}</div>
    <div className="architecture-canvas-wrap">
      <svg className="architecture-canvas" viewBox="0 0 600 434" role="group" aria-label="Codex 负责人、独立方案评审、Hindsight 经验、Worker 与 DSH 被测系统架构">
        <defs>{['active', 'recent', 'waiting', 'unknown'].map(status => <marker key={status} id={`architecture-arrow-${status}`} markerWidth="7" markerHeight="7" refX="5" refY="3" orient="auto" markerUnits="userSpaceOnUse"><path className={`architecture-arrow architecture-arrow--${status}`} d="M0 0 L6 3 L0 6 Z"/></marker>)}</defs>
        <text x="20" y="13" className="architecture-zone-label">外层 · Codex 实验编排</text>
        <rect className="architecture-inner-boundary" x="408" y="314" width="184" height="112" rx="15"/>
        {state.edges.filter(edge=>paths[edge.id]).map(edge => <path key={edge.id} d={paths[edge.id]} className={`architecture-link architecture-link--${edge.state}`} markerEnd={`url(#architecture-arrow-${edge.state})`}><title>{edge.evidence}</title></path>)}
        {state.nodes.filter(node=>positions[node.id]).map(node => <foreignObject key={node.id} x={positions[node.id][0]} y={positions[node.id][1]} width="164" height="72"><button className={`architecture-node architecture-node--${node.state} architecture-node--${node.id}`} title={`${node.title}：${node.evidence}`} aria-label={`${node.title}，${node.status}。${node.evidence} 打开详情`} onClick={() => onNavigate?.(node.tab)}>
          <span className="architecture-node-title"><i className={`architecture-dot architecture-dot--${node.state}`}/>{node.title}<span className="architecture-node-open" aria-hidden="true">↗</span></span>
          <span className="architecture-node-subtitle">{node.subtitle}</span><span className="architecture-node-status">{node.status}</span>
        </button></foreignObject>)}
        <text x="500" y="415" textAnchor="middle" className="architecture-boundary-label">被测边界 · 机器人自主决策</text>
      </svg>
    </div>
    <ControllerResearchPane research={state.research} onNavigate={onNavigate}/>
    <div className="architecture-recovery-band" aria-label="故障恢复旁路：任务事实到恢复 Codex，再到负责人">
      <span className="architecture-recovery-endpoint">任务与事实<br/><small>故障事件</small></span>
      <span aria-hidden="true" className={`architecture-recovery-link architecture-recovery-link--${state.edges.find(edge=>edge.id==='facts-recovery').state}`}>→</span>
      <button className={`architecture-node architecture-node--${recovery.state} architecture-node--recovery`} title={recovery.evidence} aria-label={`恢复 Codex，${recovery.status}。打开恢复执行记录`} onClick={()=>onNavigate?.('codex')}>
        <span className="architecture-node-title"><i className={`architecture-dot architecture-dot--${recovery.state}`}/>{recovery.title}<span className="architecture-node-open" aria-hidden="true">↗</span></span><span className="architecture-node-subtitle">{recovery.subtitle}</span><span className="architecture-node-status">{recovery.status} · 故障时介入</span>
      </button>
      <span aria-hidden="true" className={`architecture-recovery-link architecture-recovery-link--${state.edges.find(edge=>edge.id==='recovery-controller').state}`}>→</span>
      <span className="architecture-recovery-endpoint">Controller<br/><small>恢复后验证</small></span>
    </div>
    <div className="architecture-targets">{state.targets.map(target => <button key={target.id} onClick={() => onNavigate?.('evolution')}><span><i className={`architecture-dot architecture-dot--${target.state}`}/>{target.label}</span><strong>{target.detail}</strong></button>)}</div>
    <p className="architecture-caption">高亮来自任务与作业回执；蓝色保留近 15 分钟的活动。机器人空间记忆属于 DSH，外层经验属于 Hindsight。</p>
  </section>;
}
