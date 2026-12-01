import React from 'react';
import {treeSearchSummary} from './tree-search-state.mjs';
import './tree-search.css';
const labels={running:'执行中',measured:'已有 DEV 测量',unstarted:'尚未测量',closed:'已关闭',active:'探索中',ready:'待实施',proposed:'待评估',accepted:'已接受',implementing:'实施中',measuring:'测量中',evaluating:'测量中',queued:'排队中',planned:'已安排',blocked:'有阻塞',waiting_external:'等待外部',deferred:'暂缓',dormant:'休眠',rejected:'不采纳',abandoned:'已放弃',completed:'已完成',done:'已完成'};
export default function TreeSearchPane({tree,onCandidate,compact=false}){
 const state=treeSearchSummary(tree);if(!state.enabled)return null;
 const pick=id=>onCandidate?.(id);
 return <section className={'panel tree-search-summary'+(compact?' tree-search-summary--compact':'')} aria-label="树搜索总览">
  <div className="section-head"><div><span className="tree-search-kicker">ASYNC TREE SEARCH</span><h3>多个方向，同一棵算法树</h3></div><span className="pill">{state.frontier.length} 个{state.stopped?'停止时前沿':'前沿'}分支</span></div>
  <div className="tree-search-summary-row"><div><span>当前最佳</span><strong>{state.champion?<button onClick={()=>pick(state.champion)}>{state.champion} ↗</button>:'尚待完整比较'}</strong></div><div><span>待处理建议</span><strong>{state.waiting}</strong></div><div><span>阻塞建议</span><strong>{state.blocked}</strong></div></div>
  {state.frontier.length>0&&<div className="tree-frontier" aria-label={state.stopped?'停止时保留的前沿':'探索前沿'}>{state.frontier.map(branch=><button key={branch.candidate_id} onClick={()=>pick(branch.candidate_id)} title={branch.reason||''}><i/>{branch.candidate_id}<small>{state.stopped?'已停止 · ':''}{labels[branch.state]||branch.state||'待核验'}</small></button>)}</div>}
  {!compact&&state.proposals.length>0&&<details className="tree-proposals"><summary>方案去向 · {state.proposals.length} 项</summary><div className="table-wrap"><table><thead><tr><th>方案 / 来源</th><th>状态</th><th>处置</th></tr></thead><tbody>{state.proposals.map(proposal=><tr key={proposal.id}><td>{proposal.title||proposal.id}<small>{proposal.parent_candidate_id&&<button onClick={()=>pick(proposal.parent_candidate_id)}>{proposal.parent_candidate_id} ↗</button>}</small></td><td>{labels[proposal.state]||proposal.state||'待处理'}</td><td>{proposal.disposition_reason||'—'}</td></tr>)}</tbody></table></div></details>}
 </section>;
}
