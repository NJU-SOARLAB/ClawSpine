import {chromium} from 'playwright';import assert from 'node:assert/strict';import fs from 'node:fs';
const base='http://127.0.0.1:8895',out='../reports/metrics-live-repair';fs.mkdirSync(out,{recursive:true});
const browser=await chromium.launch({executablePath:'/home/user/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',headless:true,args:['--no-sandbox']});
try {
 const p=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[],snapshots=[];
 p.on('pageerror',e=>errors.push(e.message));p.on('response',async r=>{if(r.url()===base+'/api/snapshot')snapshots.push(await r.json());});
 await p.goto(base);await p.getByRole('button',{name:'指标与模型',exact:true}).click();await p.locator('.metrics-diagnostics>summary').click();await p.getByLabel('指标更新状态').waitFor();
 const first=snapshots.at(-1);assert(first.evolution.groups.some(g=>g.kind==='modern_development'));
 assert.match(await p.getByLabel('趋势比较条件').inputValue(),/^modern:/);
 const before=await p.locator('footer').innerText();
 // Observe the real 10s poll and 30s collector, without reload or mocked live data.
 await p.waitForFunction(previous=>document.querySelector('footer')?.innerText!==previous,before,{timeout:45000});
 assert(snapshots.length>=2);const after=await p.locator('footer').innerText();
 await p.screenshot({path:out+'/metrics-desktop.png',fullPage:true});
 const measured=snapshots.at(-1).evolution.points.find(x=>x.source_kind==='modern_development'&&x.metrics.spl!==null);assert(measured);
 const g=snapshots.at(-1).evolution.groups.find(x=>x.id===measured.group_id);
 await p.getByLabel('趋势套件',{exact:true}).selectOption(g.suite);await p.getByLabel('趋势划分',{exact:true}).selectOption(g.split);await p.getByLabel('趋势比较条件').selectOption(g.id);
 await p.locator('.frontier-chart circle').first().waitFor();assert.match(await p.getByLabel('指标更新状态').innerText(),/正在查看历史筛选/);
 await p.getByLabel('选择趋势点').selectOption(measured.id);await p.getByRole('button',{name:'打开谱系节点详情 ↗'}).click();await p.getByLabel('所选候选详情').waitFor();
 assert((await p.getByLabel('所选候选详情').innerText()).includes(measured.candidate_id));
 await p.getByRole('button',{name:'指标与模型',exact:true}).click();await p.locator('.metrics-diagnostics>summary').click();await p.setViewportSize({width:390,height:844});await p.screenshot({path:out+'/metrics-mobile.png',fullPage:true});assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
 // An isolated browser fixture checks that a newly discovered cohort follows live,
 // while a deliberate history selection is not overwritten by subsequent polls.
 const q=await browser.newPage();q.on('pageerror',e=>errors.push(e.message));let fixture=structuredClone(snapshots.at(-1));
 await q.addInitScript(()=>{const old=window.setInterval;window.setInterval=(fn,ms,...args)=>old(fn,ms===10000?150:ms,...args);});
 await q.route('**/api/snapshot',r=>r.fulfill({json:fixture}));await q.route('**/api/health',r=>r.fulfill({json:{status:'healthy'}}));await q.goto(base);await q.getByRole('button',{name:'指标与模型',exact:true}).click();await q.locator('.metrics-diagnostics>summary').click();await q.getByLabel('指标更新状态').waitFor();
 const next={...fixture.evolution.groups.find(x=>x.kind==='modern_development'),id:'modern:isolated-next',cohort_id:'isolated-next',candidate_id:'V-next'};fixture.evolution.groups.push(next);fixture.evolution.current={...fixture.evolution.current,id:'isolated-next'};
 await q.waitForFunction(()=>document.querySelector('[aria-label="趋势比较条件"]')?.value==='modern:isolated-next');
 await q.getByLabel('趋势比较条件').selectOption(fixture.evolution.groups.find(x=>x.id!==next.id&&x.suite===next.suite&&x.split===next.split).id);const pinned=await q.getByLabel('趋势比较条件').inputValue();
 fixture.evolution.groups.push({...next,id:'modern:isolated-later',cohort_id:'isolated-later'});fixture.evolution.current.id='isolated-later';fixture.snapshot_id='isolated-later';await q.waitForFunction(()=>document.querySelector('footer')?.innerText.includes('isolated-later'));assert.equal(await q.getByLabel('趋势比较条件').inputValue(),pinned);
 await q.getByRole('button',{name:'跟随最新队列',exact:true}).click();assert.equal(await q.getByLabel('趋势比较条件').inputValue(),'modern:isolated-later');assert.deepEqual(errors,[]);
 const result={at:new Date().toISOString(),before,after,snapshot_requests:snapshots.length,first_snapshot:first.snapshot_id,last_snapshot:snapshots.at(-1).snapshot_id,modern_groups:first.evolution.groups.filter(g=>g.kind==='modern_development').length,modern_points:first.evolution.points.filter(p=>p.source_kind==='modern_development').length,measured_candidate:measured.candidate_id,live_poll_without_reload:true,new_cohort_follow:true,manual_selection_preserved:true,mobile_overflow:false,errors};fs.writeFileSync(out+'/verification.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result));
}finally{await browser.close();}
