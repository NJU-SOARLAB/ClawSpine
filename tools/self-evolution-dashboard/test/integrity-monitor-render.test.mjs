import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {build} from 'esbuild';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

const require=createRequire(import.meta.url);
const built=await build({entryPoints:[new URL('../src/integrity-pane.jsx',import.meta.url).pathname],bundle:true,write:false,format:'esm',platform:'node',loader:{'.css':'empty'},plugins:[{name:'shared-react',setup(b){b.onResolve({filter:/^react$/},()=>({path:pathToFileURL(require.resolve('react')).href,external:true}));}}]});
const {default:Pane,integritySubmissionError}=await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
const integrity={presentation:{mode:'live'},manual_check:{enabled:true},periodic_monitor:{enabled:true,status:'SCHEDULED',interval_seconds:1800,profile:'krill',last_task_state:'completed',last_check_at:'2026-09-26T09:50:00Z',next_due_at:'2026-09-26T10:20:00Z',checked_at:'2026-09-26T09:59:55Z'}};
const render=(value,props={})=>renderToStaticMarkup(React.createElement(Pane,{integrity:value,...props}));
test('periodic card shows actual schedule separately from observations and manual actions',()=>{
  const html=render(integrity);
  for (const label of ['持续模型检测','定期检测已启用','每 30 分钟','最近提交检测','下次检测时间','最近调度更新','Quick / AIG','已完成','立即检测','Token 计量不能证明模型能力正常']) assert.ok(html.includes(label),label);
  assert.ok(render(integrity,{compact:true}).includes('定期检测已启用'));
});
test('archive hides periodic activity and paid controls even when saved evidence includes enabled flags',()=>{
  const archive={...integrity,presentation:{mode:'archive'}};
  for (const props of [{},{compact:true}]) {
    const html=render(archive,props);
    assert.equal(html.includes('定期检测已启用'),false);
    assert.equal(html.includes('持续模型检测'),false);
    assert.equal(html.includes('立即检测'),false);
  }
});
test('stale controller cannot render green active periodic status',()=>{
  const stale={...integrity,periodic_monitor:{...integrity.periodic_monitor,status:'STALE'}};
  const html=render(stale);
  assert.ok(html.includes('控制器状态未更新'));assert.ok(html.includes('暂不能确认持续检测运行中'));
  assert.equal(render(stale,{compact:true}).includes('class="active"'),false);
});
test('enqueue failures translate public reason codes and never display raw subprocess details',()=>{
  assert.equal(integritySubmissionError({error:'INTEGRITY_CONTROLLER_ENQUEUE_FAILED',diagnostic:{reason:'CONTROLLER_MODULE_UNAVAILABLE',stderr:'private-secret'}}),'检测任务未能进入控制器队列：控制器所在目录或模块配置失效');
  assert.equal(integritySubmissionError({error:'INTEGRITY_CONTROLLER_ENQUEUE_FAILED',diagnostic:{reason:'private-secret',message:'private-secret'}}),'检测任务未能进入控制器队列');
  assert.equal(integritySubmissionError({error:'private-secret'}),'提交检测失败');
});
