import {chromium} from 'playwright';import assert from 'node:assert/strict';import fs from 'node:fs';
const base='http://127.0.0.1:8895',dir='../reports/benchmark-history-redesign';fs.mkdirSync(dir,{recursive:true});
const browser=await chromium.launch({executablePath:'/home/user/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',headless:true,args:['--no-sandbox']});
try{
 const p=await browser.newPage({viewport:{width:1500,height:1100}}),errors=[];p.on('pageerror',e=>errors.push(e.message));await p.goto(base);await p.getByRole('button',{name:'指标与模型',exact:true}).click();await p.getByRole('heading',{name:'Benchmark 最佳成绩随时间',exact:true}).waitFor();
 assert.equal(await p.locator('.benchmark-card').count(),7);assert.equal(await p.locator('.metrics-diagnostics').getAttribute('open'),null);assert.equal(await p.getByLabel('当前实验进度').count(),0);
 const r2r=p.getByLabel('R2R-CE 最佳成绩',{exact:true});assert.match(await r2r.innerText(),/50.0%/);assert.match(await r2r.innerText(),/\+37.5 pp/);assert.equal(await r2r.locator('.benchmark-frontier').count(),2);
 await p.screenshot({path:dir+'/desktop.png',fullPage:true});await p.getByLabel('Benchmark 指标').selectOption('spl');assert.match(await r2r.innerText(),/0.387/);assert.match(await r2r.innerText(),/\+0.294/);
 await r2r.locator('circle').nth(1).click();await p.getByLabel('Benchmark 成绩详情').waitFor();assert.match(await p.getByLabel('Benchmark 成绩详情').innerText(),/P3-local-v1/);
 await p.getByRole('button',{name:'查看产物与谱系',exact:true}).click();await p.getByLabel('所选候选详情').waitFor();
 await p.getByRole('button',{name:'指标与模型',exact:true}).click();await p.setViewportSize({width:390,height:844});await p.screenshot({path:dir+'/mobile.png',fullPage:true});assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
 await p.locator('.metrics-diagnostics>summary').click();await p.getByLabel('指标更新状态').waitFor();assert.equal(await p.locator('.metrics-diagnostics').getAttribute('open'),'');
 // Change a bound result only in an isolated browser fixture; no experiment writes.
 const fixture=await(await fetch(base+'/api/snapshot')).json(),realSnapshotId=fixture.snapshot_id,q=await browser.newPage();q.on('pageerror',e=>errors.push(e.message));
 await q.addInitScript(()=>{const old=window.setInterval;window.setInterval=(fn,ms,...a)=>old(fn,ms===10000?150:ms,...a);});await q.route('**/api/snapshot',r=>r.fulfill({json:fixture}));await q.route('**/api/health',r=>r.fulfill({json:{status:'healthy'}}));await q.goto(base);await q.getByRole('button',{name:'指标与模型',exact:true}).click();await q.getByLabel('R2R-CE 最佳成绩',{exact:true}).waitFor();
 const original=fixture.evolution.points.find(p=>p.suite==='R2R-CE'&&p.model==='qwen3.8-flash'&&!p.control&&p.eligible);assert(original);fixture.evolution.points.push({...original,id:'isolated-next-result',candidate_id:'isolated-next-version',at:new Date(Date.parse(fixture.generated_at)-1000).toISOString(),metrics:{...original.metrics,sr:.75}});fixture.snapshot_id='isolated-new-result';
 await q.waitForFunction(()=>document.querySelector('[aria-label="R2R-CE 最佳成绩"]')?.textContent.includes('75.0%'));assert.match(await q.getByLabel('R2R-CE 最佳成绩',{exact:true}).innerText(),/\+62.5 pp/);assert.deepEqual(errors,[]);
 const receipt={at:new Date().toISOString(),snapshot_id:realSnapshotId,fixture_snapshot_id:fixture.snapshot_id,real_r2r_sr:{baseline:.125,best:.5,delta_pp:37.5},real_r2r_spl:{baseline:.09302822898875521,best:.38733787046026713},cards:7,diagnostics_collapsed:true,mobile_overflow:false,lineage_navigation:true,isolated_new_result_auto_update:true,errors};fs.writeFileSync(dir+'/verification.json',JSON.stringify(receipt,null,2));console.log(JSON.stringify(receipt));
}finally{await browser.close();}
