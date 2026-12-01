import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {buildSync} from 'esbuild';
import {projectUsage} from '../src/usage.mjs';
import {buildExpenses,expensesCsv,expensesExport} from '../src/expenses.mjs';
import {subscriptionObservationConfig} from '../src/quota-observations.mjs';
import {usageCsv,usageExport} from '../src/usage-export.mjs';

function fixture(){
  const events=[{type:'usage',event_id:'native-test',source_id:'local-baseline',occurred_at:'2026-09-18T07:05:00Z',model:'qwen3.8-flash',payload:{role:'native_navigation',request_id:'test',input_tokens:100,cached_tokens:20,output_tokens:10,total_tokens:110}}];
  const facts={subscription_observation_config:subscriptionObservationConfig,experiment_t0:'2026-09-17T18:30:02.152112Z',foreground_quota_snapshots:[{session_id:'01a0b02d-ad73-75f1-8b23-a14b2181a87d',origin:'authorized_foreground_token_count',actual_provider_id:'openai',occurred_at:'2026-09-18T07:07:00Z',plan_type:'pro',limit_id:'codex',primary:{window_minutes:10080,resets_at:1790296244,used_percent:52}}]};
  const usage=projectUsage(events,[],facts),snapshot={snapshot_id:'fixed-correction-ui',generated_at:'2026-09-18T07:10:00Z',usage,workers:[],run:{}};
  snapshot.expenses=buildExpenses(snapshot);return snapshot;
}

test('subscription account reference travels unchanged across expense and usage exports without model allocation',()=>{
  const s=fixture(),u=usageExport(s),e=expensesExport(s),ucsv=usageCsv(s),ecsv=expensesCsv(s);
  assert.equal(u.subscription_accounting_version,s.usage.subscription_accounts.version);
  assert.equal(u.subscription_observations_as_of,s.usage.subscription_accounts.as_of);
  assert.equal(u.selected_expenses.selected_subtotal_cny,e.expenses.selected_subtotal_cny);
  assert.ok(ucsv.includes('subscription_selected_model_cny'));
  assert.ok(ucsv.includes('not_apportioned_account_gauge_not_model_cost'));
  assert.ok(ucsv.includes('unselected_legacy_plan_base_allocated_cny'));
  assert.ok(ecsv.includes(s.expenses.version));
  assert.ok(ecsv.includes(s.usage.subscription_accounts.version));
  assert.equal(s.expenses.components.filter(c=>c.id==='openai_subscription').length,1);
  assert.equal(s.expenses.components.filter(c=>c.id==='bailian_generation').length,1);
  assert.equal(s.usage.known_total_tokens,110);
});

test('token account component uses confirmed tier and dated observations without repeating them on Expenses',async(t)=>{
  t.mock.method(Date,'now',()=>Date.parse('2026-09-18T08:00:00Z'));
  const root=path.dirname(path.dirname(fileURLToPath(import.meta.url))),tmp=fs.mkdtempSync(path.join(root,'.subscription-render-'));
  try{
    const file=path.join(tmp,'accounts.mjs');
    buildSync({entryPoints:[path.join(root,'src/subscription-accounts.jsx')],bundle:true,platform:'node',format:'esm',external:['react'],outfile:file,logLevel:'silent'});
    const {default:Accounts}=await import(pathToFileURL(file));
    const snapshot=fixture();
    const html=renderToStaticMarkup(React.createElement(Accounts,{accounts:snapshot.usage.subscription_accounts}));
    const expenseFile=path.join(tmp,'expenses.mjs');
    buildSync({entryPoints:[path.join(root,'src/expenses-pane.jsx')],bundle:true,platform:'node',format:'esm',external:['react'],outfile:expenseFile,logLevel:'silent'});
    const {default:Expenses}=await import(pathToFileURL(expenseFile));
    const expenseHtml=renderToStaticMarkup(React.createElement(Expenses,{snapshot}));
    assert.ok(!expenseHtml.includes('data-subscription-account='),'Expenses must link to Token rather than duplicate account panels');
    assert.ok(html.includes('52%'));
    assert.ok(html.includes('¥162.05'));
    assert.ok(html.includes('¥96.92'));
    assert.ok(!html.includes('¥80.61'),'unselected legacy estimate is not a selected account reference');
    assert.ok(html.includes('略高于 70%'));
    assert.ok(html.includes('20x / $200'));
    assert.ok(html.includes('观测截至'));
    assert.ok(html.includes('定日参考，等待新读数'));
    assert.ok(html.includes('不按模型分摊'));
    assert.ok(html.includes('仅有同一账户池、有效重置边界和基线证据的窗口增量才能累计'));
    assert.ok(!html.includes('用户未指定实际档位'));
    assert.ok(!html.includes('默认传统 $200 档'));
    assert.ok(!html.includes('70.000'));
    assert.equal((html.match(/data-subscription-account="openai"/g)||[]).length,1);
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
});
