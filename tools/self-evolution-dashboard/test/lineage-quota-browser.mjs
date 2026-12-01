// Focused, zero-model-call regression proof. Fixture requests are intercepted;
// --live additionally verifies the deployed private app after the owner builds.
import {chromium} from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {build} from 'esbuild';
const dashboard=path.dirname(path.dirname(fileURLToPath(import.meta.url))),root=path.dirname(dashboard),out=path.join(root,'reports/lineage-quota');
fs.mkdirSync(out,{recursive:true});
const base=process.env.DASHBOARD_URL||'http://198.51.100.76:8895',live=process.argv.includes('--live');
const snapshot=JSON.parse(fs.readFileSync(path.join(out,'before-snapshot.json'))),fixture=snapshot.candidates;
const browser=await chromium.launch({executablePath:'/home/user/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',headless:true,args:['--no-sandbox']});
const report={at:new Date().toISOString(),before_snapshot_id:snapshot.snapshot_id,fixture_candidate_count:fixture.length,browser:'Installed Chromium / Playwright',browser_skill:'Bootstrap failed before agent creation: BROWSER_USE_SECURITY_MODE undefined. Existing installed-local browser fallback.',checks:[]};
async function expandAll(page){
 let count=0;const details=page.locator('.lineage-panel details');
 for(let i=0;i<await details.count();i++){const detail=details.nth(i);if(!await detail.getAttribute('open')){await detail.locator(':scope > summary').click();count++;}}
 return count;
}
try{
 const fixtureBundle=await build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';import Pane from './src/lineage-pane.jsx';
 const fixture=${JSON.stringify(fixture)};let fault=true;
 const broken=()=>{const c={candidate_id:'future-broken-node',parent_candidate_id:'B0',cohort:'development_authoring',hypothesis:'Future malformed observation',decision:'pending'};Object.defineProperty(c,'per_model',{enumerable:true,get(){if(fault)throw Error('Intentional fixture node failure');return {m:{native_status:'recovered',known_native_tokens:42}}}});return c;};
 function Harness(){const [bad,setBad]=React.useState(()=>broken());return <><nav><button>Fixture navigation intact</button><button onClick={()=>{fault=false}}>Clear fixture fault</button><button onClick={()=>{fault=true;setBad(broken())}}>Break fixture again</button><button onClick={()=>setBad({candidate_id:'future-broken-node',parent_candidate_id:'B0',cohort:'development_authoring',hypothesis:'Recovered after refreshed snapshot',per_model:{m:{native_status:'refreshed'}}})}>Refresh corrected candidate</button></nav><Pane candidates={[...fixture,null,bad]}/></>};createRoot(document.getElementById('root')).render(<Harness/>);`,resolveDir:dashboard,loader:'jsx'},bundle:true,minify:true,define:{'process.env.NODE_ENV':'"production"'},write:false,format:'iife'});
 const page=await browser.newPage({viewport:{width:1536,height:1000}}),errors=[],consoleErrors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')consoleErrors.push(m.text())});
 await page.route('http://lineage-fixture.test/**',async route=>{const url=route.request().url();if(url.endsWith('/app.js'))return route.fulfill({contentType:'application/javascript',body:fixtureBundle.outputFiles[0].text});if(url.endsWith('/app.css'))return route.fulfill({contentType:'text/css',body:fs.readFileSync(path.join(dashboard,'src/style.css'),'utf8')});return route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh"><head><meta charset="UTF-8"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>'})});
 await page.goto('http://lineage-fixture.test/',{waitUntil:'networkidle'});
 await page.getByRole('button',{name:'Fixture navigation intact'}).waitFor();await page.getByRole('button',{name:'重试此候选'}).waitFor();
 for(const candidate of fixture){const node=page.locator(`[data-candidate-id="${candidate.candidate_id}"]`);assert.equal(await node.count(),1);assert.equal(await node.getAttribute('data-parent-id'),candidate.parent_candidate_id||'');}
 report.checks.push('all 13 actual candidate identities and parents remain present alongside a failed node');
 const eqa=page.locator('[data-candidate-id="EQA-aux-distance-authoring-v1"]');assert.equal(await eqa.locator('[data-observation-kind="single"]').count(),2);assert.equal(await eqa.locator('table').count(),0);
 assert((await eqa.innerText()).includes('698374'));assert((await eqa.innerText()).includes('1514637'));assert((await eqa.innerText()).includes('answer_accuracy'));assert((await eqa.innerText()).includes('false'));
 await eqa.screenshot({path:path.join(out,'lineage-eqa-after-fixture.png')});report.checks.push('live EQA map renders two real single-model observations, zero paired comparison tables');
 await page.getByRole('button',{name:'Clear fixture fault'}).click();await page.getByRole('button',{name:'重试此候选'}).click();await page.getByText('recovered',{exact:true}).first().waitFor();assert.equal(await page.getByRole('alert').count(),0);report.checks.push('candidate-local retry recovers after fault clears');
 await page.getByRole('button',{name:'Break fixture again'}).click();await page.getByRole('alert').waitFor();await page.getByRole('button',{name:'Refresh corrected candidate'}).click();await page.getByText('Recovered after refreshed snapshot',{exact:true}).first().waitFor();assert.equal(await page.getByRole('alert').count(),0);report.checks.push('new snapshot candidate clears the boundary automatically');
 report.fixture_expanded_details=await expandAll(page);report.checks.push('all fixture candidate evidence and nested comparison details expanded');
 await page.getByRole('button',{name:'Fixture navigation intact'}).click();assert.equal(await page.getByRole('button',{name:'Fixture navigation intact'}).count(),1);
 assert.deepEqual(errors,[]);assert(consoleErrors.length>=2);assert(consoleErrors.every(message=>message.includes('Intentional fixture node failure')));report.fixture_page_errors=errors;report.expected_injected_boundary_errors=consoleErrors.length;
 await page.close();
 if(live){
  const page=await browser.newPage({viewport:{width:1536,height:1000}}),errors=[],consoleErrors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')consoleErrors.push(m.text())});
  await page.goto(base,{waitUntil:'networkidle'});await page.getByRole('button',{name:'进化谱系',exact:true}).click();await page.getByRole('heading',{name:'Codex 提出假设 → DSH 执行 → Codex 采纳 / 回退',exact:true}).waitFor();
  const actual=await(await page.request.get(base+'/api/snapshot')).json();report.live_snapshot_id=actual.snapshot_id;report.live_candidate_count=actual.candidates.length;
  for(const c of actual.candidates){const node=page.locator(`[data-candidate-id="${c.candidate_id}"]`);assert.equal(await node.count(),1);assert.equal(await node.getAttribute('data-parent-id'),c.parent_candidate_id||'');}
  report.live_expanded_details=await expandAll(page);assert.equal(await page.locator('.lineage-error').count(),0);report.checks.push('deployed live lineage expands every candidate and nested evidence without fallback');
  // The complete-record disclosure must retain every primitive value, not merely
  // the handful of columns used by the compact metric table.
  let leavesChecked=0;
  function leaves(value){if(value===null||value===undefined)return [];if(typeof value!=='object')return [String(value)];return Object.values(value).flatMap(leaves);}
  for(const candidate of actual.candidates){const text=await page.locator(`[data-candidate-id="${candidate.candidate_id}"]`).textContent();for(const leaf of leaves(candidate)){assert(text.includes(leaf),`${candidate.candidate_id}: missing source scalar ${leaf}`);leavesChecked++;}}
  report.live_source_scalar_values_retained=leavesChecked;report.checks.push('all actual source scalar values retained, including hypotheses, decisions, parents, metrics and provenance');
  // Keep screenshots reviewable without a many-thousand-pixel raw JSON expansion.
  await page.evaluate(()=>document.querySelectorAll('.lineage-panel details').forEach(node=>node.open=false));
  const eqa=page.locator('[data-candidate-id="EQA-aux-distance-authoring-v1"]');await eqa.screenshot({path:path.join(out,'lineage-eqa-after-live.png')});
  await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:path.join(out,'lineage-after-live-desktop.png'),fullPage:false});
  await page.setViewportSize({width:390,height:844});await eqa.evaluate(node=>node.scrollIntoView({block:'start'}));await page.screenshot({path:path.join(out,'lineage-after-live-mobile.png'),fullPage:false});
  report.mobile_horizontal_overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+2);assert.equal(report.mobile_horizontal_overflow,false);
  assert.deepEqual(errors,[]);assert.deepEqual(consoleErrors,[]);report.live_page_errors=errors;report.live_console_errors=consoleErrors;
 }
 const target=path.join(out,live?'lineage-after-browser.json':'lineage-fixture-browser.json');fs.writeFileSync(target,JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify(report,null,2));
}finally{await browser.close();}
