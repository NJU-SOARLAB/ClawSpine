import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {buildSync} from 'esbuild';

test('actual workflow separates initial smoke from candidate regression and exposes the recurring experiment path', async()=>{
  const root=path.dirname(path.dirname(fileURLToPath(import.meta.url))),temp=fs.mkdtempSync(path.join(root,'.workflow-render-')),file=path.join(temp,'component.mjs');
  try {
    buildSync({entryPoints:[path.join(root,'src/execution-pane.jsx')],bundle:true,platform:'node',format:'esm',external:['react'],outfile:file});
    const {default:Pane}=await import(pathToFileURL(file));
    const nodes=[
      ['resource-preflight','资源与数据预检','completed',2,2],
      ['initial-smoke','初始基线冒烟接入','completed',2,2],
      ['baseline','固定基线测评','completed',72,72],
      ['hypothesis','假设与候选实现','completed',3,3],
      ['candidate-smoke','新版本冒烟','blocked',0,1],
      ['dev','DEV 测评','partial',118,240],
      ['selection','同条件配对复测','partial',58,120],
      ['decision','分析与版本决策','planned',0,1],
      ['ablation','按需消融','not_configured',0,0],
      ['freeze','产物冻结','not_configured',0,0],
      ['holdout','封存集评测','not_configured',0,0],
      ['final-report','报告与交付','planned',0,1],
    ].map(([id,label,state,done,planned])=>({id,label,state,done,planned,detail:id==='candidate-smoke'?'C3 的评审接口返回失败；初始基线接入结果保留。':`${label}依据`,task_ids:id==='candidate-smoke'?['smoke-c3-review']:[]}));
    const execution={stage_id:'candidate-smoke',stage_label:'新版本冒烟',planned_timetable:false,
      milestones:[{id:'preflight',label:'初始基线冒烟接入',state:'completed',done:2,planned:2,detail:'初始基线完整通过。',task_ids:['baseline-smoke']}],
      workflow:{version:'v1',nodes,current_node_ids:['candidate-smoke'],controller:{blocked:true,detail:'评审服务请求失败。'}}};
    const html=renderToStaticMarkup(React.createElement(Pane,{execution,controller:{status:'blocked'}}));
    assert.match(html,/data-stage="initial-smoke" data-state="completed"/);
    assert.match(html,/data-stage="candidate-smoke" data-state="blocked" data-current="true" aria-current="step" aria-expanded="true"/);
    assert.match(html,/初始基线接入结果保留/);
    assert.match(html,/smoke-c3-review/);
    assert.match(html,/负责人暂时阻塞/);
    assert.match(html,/评审服务请求失败/);
    assert.match(html,/分析后修订假设，返回下一轮/);
    assert.match(html,/每个新版本都先通过冒烟/);
    assert.match(html,/data-stage="ablation" data-state="not_configured"/);
    assert.match(html,/data-stage="freeze" data-state="not_configured"/);
    assert.match(html,/各阶段依据与执行记录/);
    assert.match(html,/baseline-smoke/);
    assert.doesNotMatch(html,/actual-timeline/);
    assert.doesNotMatch(html,/原定 72 小时时间表/);
    const finished=renderToStaticMarkup(React.createElement(Pane,{execution:{...execution,workflow:{...execution.workflow,run_finished:true,current_node_ids:[]}}}));
    assert.match(finished,/本轮已结束/);
    assert.doesNotMatch(finished,/负责人暂时阻塞|等待下一项任务|aria-current="step"/);
    const waiting=renderToStaticMarkup(React.createElement(Pane,{execution:{...execution,stage_id:'waiting',stage_label:'需要继续规划',workflow:{...execution.workflow,current_node_ids:[],controller:{status:'waiting'},wait_status:{kind:'needs_planning',label:'需要继续规划',summary:'当前没有有效等待任务、唤醒时间或外部条件。',detail:'这是保留在折叠说明中的完整交接理由。'}}}}));
    assert.match(waiting,/data-actual-stage="waiting"/);assert.match(waiting,/需要继续规划/);
    assert.doesNotMatch(waiting,/aria-current="step"/);
    assert.match(waiting,/<details><summary>等待依据与完整说明<\/summary><p>这是保留在折叠说明中的完整交接理由。/);
  } finally {fs.rmSync(temp,{recursive:true,force:true});}
});
