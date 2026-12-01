// Live private Dashboard check, using installed local Chromium. Zero model calls.
import {chromium} from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';

const root=path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const out=path.join(root,'reports/expense-charts');fs.mkdirSync(out,{recursive:true});
const base=process.env.DASHBOARD_URL||'http://198.51.100.76:8895';
const browser=await chromium.launch({executablePath:'/home/user/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',headless:true,args:['--no-sandbox']});
const report={at:new Date().toISOString(),browser:'Installed Chromium / Playwright',browser_fallback:'Browser skill bootstrap failed before browser creation: BROWSER_USE_SECURITY_MODE undefined',tabs:[],checks:[]};
try{
 const page=await browser.newPage({viewport:{width:1536,height:1000}}),errors=[],consoleErrors=[],requests=[];
 page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error'&&!m.text().includes('409 (Conflict)'))consoleErrors.push(m.text());});
 page.on('request',r=>requests.push({url:r.url(),method:r.method()}));
 await page.goto(base,{waitUntil:'networkidle'});
 for(const name of ['实验总览','开发任务对照','指标与模型','Token 用量','费用','进化谱系','任务与资源','任务 Demo','Codex执行记录','报告与同步']){
  await page.getByRole('button',{name,exact:true}).click();await page.locator('main .title h1').waitFor();
  assert.ok((await page.locator('main .title h1').innerText()).length>0);report.tabs.push(name);
  if(name==='进化谱系'){
   assert.ok(await page.locator('[data-candidate-id]').count()>0);
   const details=page.locator('.lineage-panel details');
   for(let i=0;i<await details.count();i++){const item=details.nth(i);if(!await item.getAttribute('open'))await item.locator(':scope > summary').click();}
   assert.equal(await page.locator('.lineage-error').count(),0);
   report.lineage_candidates=await page.locator('[data-candidate-id]').count();
   await page.evaluate(()=>document.querySelectorAll('.lineage-panel details').forEach(node=>node.open=false));
   await page.screenshot({path:path.join(out,'lineage-regression-desktop.png'),fullPage:false});
  }
 }
 await page.getByRole('button',{name:'费用',exact:true}).click();
 const charts=page.getByRole('region',{name:'费用与用量图表',exact:true});
 async function ready(){await charts.locator('.expense-charts-grid').waitFor({timeout:30000});await page.waitForFunction(()=>document.querySelector('.expense-charts')?.getAttribute('aria-busy')==='false');}
 await ready();assert.equal(await charts.locator('.expense-chart-card').count(),6);
 assert.equal(await page.locator('main > .local-condition').count(),0);
 const grid=await charts.locator('.expense-charts-grid').evaluate(el=>getComputedStyle(el).gridTemplateColumns);assert.equal(grid.split(' ').length,2);
 const first=charts.locator('.expense-chart-donut-list button').first();await first.hover();
 assert.ok(await charts.locator('.expense-chart-tooltip[data-active="true"]').count()>0);
 await first.focus();assert.ok(await charts.locator('.expense-chart-tooltip[data-active="true"]').count()>0);
 await charts.screenshot({path:path.join(out,'charts-desktop.png')});
 async function select(label,value){
  const request=page.waitForResponse(r=>r.url().includes('/api/expense-trends.json')&&r.status()===200,{timeout:30000});
  await page.getByLabel(label,{exact:true}).selectOption(value);await request;await ready();
 }
 for(const window of ['1h','6h','24h','all'])await select('趋势时间范围',window);
 for(const bucket of ['5','60','15'])await select('趋势时间桶',bucket);
 await select('趋势 Provider','krill');await select('趋势模型','gpt-6-astra');
 const exportUrl=await charts.getByRole('link',{name:'导出费用趋势 JSON'}).getAttribute('href');
 const filteredResponse=await page.request.get(base+exportUrl);
 assert.equal(filteredResponse.status(),200);const filtered=await filteredResponse.json();
 assert.equal(filtered.filters.provider,'krill');assert.equal(filtered.filters.model,'gpt-6-astra');
 assert.ok(filtered.tokens.composition.every(r=>r.provider==='krill'&&r.model==='gpt-6-astra'));
 assert.equal(filtered.composition.reconciles,true);
 assert.ok(filtered.cost.anchors.every(a=>a.expense_version.endsWith('.v2')));
 assert.equal(filtered.cost.latest_anchor.total_cny,filtered.composition.subtotal_cny);
 const csv=await page.request.get(base+exportUrl.replace('.json?','.csv?'));assert.equal(csv.status(),200);assert.ok((await csv.text()).includes(filtered.pin.snapshot_id));
 report.snapshot_id=filtered.pin.snapshot_id;report.header_total_cny=filtered.composition.subtotal_cny;report.anchors=filtered.cost.anchors.length;report.token_coverage=filtered.tokens.coverage;report.quota_pools=filtered.quota.pools.length;
 for(const mode of ['interval','requests','cache','composition','rate']){
  await page.getByLabel('Token 计量视图',{exact:true}).selectOption(mode);
 }
 await select('趋势 Provider','all');
 await page.getByLabel('费用增量视图',{exact:true}).selectOption('rate');
 await page.getByLabel('费用增量视图',{exact:true}).selectOption('increment');
 await page.setViewportSize({width:390,height:844});await ready();
 assert.equal((await charts.locator('.expense-charts-grid').evaluate(el=>getComputedStyle(el).gridTemplateColumns)).split(' ').length,1);
 assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+2),false);
 await charts.screenshot({path:path.join(out,'charts-mobile.png')});
 await charts.locator('.expense-chart-donut-list button').first().click();assert.ok(await charts.locator('.expense-chart-tooltip[data-active="true"]').count()>0);
 await charts.locator('.expense-chart-card').nth(2).screenshot({path:path.join(out,'donut-mobile-tooltip.png')});
 const beforePoll=requests.filter(r=>r.url.includes('/api/snapshot')).length;
 await page.waitForResponse(r=>r.url().endsWith('/api/snapshot')&&r.status()===200,{timeout:15000});await ready();
 assert.ok(requests.filter(r=>r.url.includes('/api/snapshot')).length>beforePoll);
 assert.ok(requests.every(r=>new URL(r.url).origin===base));assert.ok(requests.every(r=>r.method==='GET'));
 assert.equal((await page.request.get(base+'/api/expense-trends.json?snapshot_id=stale')).status(),409);
 assert.equal((await page.request.get(base+'/api/expense-trends.json?file=/etc/passwd')).status(),400);
 assert.equal((await page.request.get(base+'/api/expense-trends.json?bucket_minutes=1')).status(),400);
 assert.equal((await page.request.post(base+'/api/expense-trends.json')).status(),405);
 const doc=await page.request.get(base+'/docs/token-cost-accounting.md');assert.equal(doc.status(),200);assert.ok((await doc.text()).includes('/api/expense-trends.json'));
 assert.deepEqual(errors,[]);assert.deepEqual(consoleErrors,[]);
 report.checks=['all ten tabs','all lineage details expandable','six chart groups','desktop two columns / mobile one column','hover/focus/touch tooltip','all four time windows and 5/15/60-minute buckets','model/provider filters and token modes','JSON/CSV snapshot pin and known subtotal reconciliation','automatic refresh with only same-origin GET requests','stale pin/invalid query/POST rejected','docs include chart contract'];
 report.page_errors=errors;report.console_errors=consoleErrors;report.requests_observed=requests.length;report.external_requests=0;
 fs.writeFileSync(path.join(out,'browser-verification.json'),JSON.stringify(report,null,2)+'\n');console.log(JSON.stringify({snapshot_id:report.snapshot_id,checks:report.checks,page_errors:errors,console_errors:consoleErrors},null,2));
}finally{await browser.close();}
