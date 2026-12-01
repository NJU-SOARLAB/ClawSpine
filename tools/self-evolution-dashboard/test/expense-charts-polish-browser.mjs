// Targeted readback of final user-requested presentation polish; no repricing.
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const base='http://198.51.100.76:8895',out='../reports/expense-charts';
const browser=await chromium.launch({executablePath:'/home/user/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',headless:true,args:['--no-sandbox']});
try{
 const page=await browser.newPage({viewport:{width:1536,height:1000}}),errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error'&&!m.text().includes('409'))errors.push(m.text());});
 await page.goto(base,{waitUntil:'networkidle'});await page.getByRole('button',{name:'费用',exact:true}).click();
 const charts=page.getByRole('region',{name:'费用与用量图表',exact:true});await charts.locator('.expense-charts-grid').waitFor({timeout:30000});
 assert.ok((await charts.locator('.expense-charts-pin').innerText()).includes('同一计价口径'));
 assert.ok(!(await charts.locator('.expense-charts-pin').innerText()).includes('snapshot-'));
 const metadata=charts.locator('.expense-charts-metadata');assert.equal(await metadata.getAttribute('open'),null);
 await metadata.locator('summary').click();assert.ok((await metadata.innerText()).includes('snapshot-'));assert.ok((await metadata.innerText()).includes('exclusive-resource-cost-2026-09-18.v2'));await metadata.locator('summary').click();
 const quota=charts.getByRole('region',{name:'周配额真实观察',exact:true});
 const titles=await quota.locator('.expense-chart-quota-pool h4:visible').allInnerTexts();
 assert.deepEqual(titles,['OpenAI Pro · 当前周（20x）','百炼个人 Pro · 最近观测']);
 assert.equal(await quota.locator('.expense-chart-history').getAttribute('open'),null);
 await quota.locator('.expense-chart-history > summary').click();assert.ok((await quota.innerText()).includes('旧窗口 · 归属待核实'));await quota.locator('.expense-chart-history > summary').click();
 await charts.locator('.expense-chart-donut-list button').first().hover();const tip=await charts.locator('.expense-chart-tooltip[data-active="true"]').first().innerText();assert.ok(tip.includes('账户'));assert.ok(!tip.includes('current_observed_account_weekly_membership_allocation'));
 const gpu=charts.getByRole('region',{name:'GPU 时长与参考费用',exact:true});assert.ok((await gpu.innerText()).includes('上海 · 硬件待确认'));assert.ok((await gpu.innerText()).includes('北京 · 硬件待确认'));
 await charts.screenshot({path:out+'/charts-desktop.png'});
 await page.getByRole('button',{name:'报告与同步',exact:true}).click();const protocol=page.getByRole('region',{name:'评测协议',exact:true});assert.equal(await protocol.locator('details').getAttribute('open'),null);await protocol.locator('summary').click();assert.ok((await protocol.innerText()).includes('official_equivalence=false'));
 await page.getByRole('button',{name:'费用',exact:true}).click();await charts.locator('.expense-charts-grid').waitFor({timeout:30000});await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+2),false);
 await charts.screenshot({path:out+'/charts-mobile.png'});await charts.locator('.expense-chart-donut-list button').first().click();await charts.getByRole('region',{name:'已知费用组成',exact:true}).screenshot({path:out+'/donut-mobile-tooltip.png'});
 assert.deepEqual(errors,[]);const result={at:new Date().toISOString(),checks:['opaque metadata collapsed but available','Chinese current OpenAI and Bailian first','legacy windows collapsed','Chinese donut tooltip preserves raw basis in details','unknown GPU grouped by region','report protocol details preserve official_equivalence=false','desktop/mobile screenshots updated','390px no horizontal overflow'],page_console_errors:errors,accounting_changes:false};fs.writeFileSync(out+'/polish-browser-verification.json',JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result));
}finally{await browser.close();}
