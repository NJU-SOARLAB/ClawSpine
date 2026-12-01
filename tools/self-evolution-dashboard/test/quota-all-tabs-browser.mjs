import {chromium} from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
const root=path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))),out=path.join(root,'reports/lineage-quota');
fs.mkdirSync(out,{recursive:true});
const base='http://198.51.100.76:8895';
const browser=await chromium.launch({executablePath:'/home/user/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',headless:true,args:['--no-sandbox']});
const errors=[],consoleErrors=[],checks=[];
try{
 const page=await browser.newPage({viewport:{width:1536,height:1050}});
 let rendered;
 page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')consoleErrors.push(m.text());});
 page.on('response',async response=>{if(response.url()===base+'/api/snapshot'&&response.ok())rendered=await response.json();});
 await page.goto(base,{waitUntil:'networkidle'});
 const tabs=['实验总览','开发任务对照','指标与模型','Token 用量','费用','进化谱系','任务与资源','任务 Demo','Codex执行记录','报告与同步'];
 for(const tab of tabs){await page.getByRole('navigation').getByRole('button',{name:tab,exact:true}).click();await page.locator('main h1').waitFor();assert.ok((await page.locator('main').innerText()).length>300,tab+' unexpectedly blank');checks.push('tab:'+tab);}
 await page.getByRole('button',{name:'查看资源等效费用',exact:true}).click();await page.locator('.subscription-accounts').waitFor();
 assert.ok(rendered?.expenses?.version.endsWith('.v2'));
 const expected=rendered.expenses.selected_subtotal_cny.toLocaleString('zh-CN',{maximumFractionDigits:2});
 assert.ok((await page.getByRole('button',{name:'查看资源等效费用',exact:true}).innerText()).includes(expected));
 assert.ok((await page.locator('.expense-hero h2').innerText()).includes(expected));checks.push('header and expense hero use rendered snapshot subtotal');
 const oa=rendered.usage.subscription_accounts.openai,ba=rendered.usage.subscription_accounts.bailian;
 assert.ok((await page.locator('[data-subscription-account="openai"]').innerText()).includes(oa.current_window.used_percent+'%'));
 assert.ok((await page.locator('[data-subscription-account="bailian"]').innerText()).includes('略高于 70%'));
 assert.equal(ba.current_window.used_percent,null);assert.equal(ba.current_window.reference_percent,70);
 assert.equal(await page.locator('[data-subscription-account="openai"]').count(),1);
 const htmlText=await page.locator('body').innerText();assert.ok(!htmlText.includes('用户未指定实际档位'));assert.ok(!htmlText.includes('169%'));checks.push('confirmed Pro tier, current gauge, approximate Bailian observation, no duplicated account cards');
 await page.screenshot({path:path.join(out,'expenses-after-desktop.png'),fullPage:false});
 await page.locator('.subscription-accounts').screenshot({path:path.join(out,'subscription-observations-after.png')});
 const buttons=page.locator('.expense-components').getByRole('button',{name:'展开',exact:true});
 for(let i=0;i<await page.locator('.expense-components > tbody > tr').count()&&await buttons.count();i++){const button=buttons.nth(Math.min(i,await buttons.count()-1));await button.click();await page.locator('.expense-components').getByRole('button',{name:'收起',exact:true}).click();}
 checks.push('expense component details render');
 await page.getByLabel('用量 Provider',{exact:true}).selectOption('krill');await page.getByLabel('用量实际模型',{exact:true}).selectOption('gpt-6-astra');
 assert.equal(await page.locator('.usage-matrix').first().locator('tbody > tr').count(),1);
 await page.getByLabel('用量矩阵指标',{exact:true}).selectOption('costs');await page.locator('.usage-matrix').first().getByRole('button',{name:'展开',exact:true}).click();
 assert.ok((await page.locator('.usage-row-detail').first().innerText()).includes('未选入费用'));checks.push('usage provider/model/cost filters and details work');
 await page.getByRole('navigation').getByRole('button',{name:'进化谱系',exact:true}).click();await page.locator('.lineage-node').first().waitFor();
 const lineageIds=await page.locator('.lineage-node').evaluateAll(nodes=>nodes.map(n=>n.dataset.candidateId));
 assert.equal(lineageIds.length,rendered.candidates.length);assert.equal(await page.locator('.lineage-error').count(),0);checks.push('lineage has every live candidate');
 await page.getByRole('navigation').getByRole('button',{name:'费用',exact:true}).click();await page.setViewportSize({width:390,height:844});await page.screenshot({path:path.join(out,'expenses-after-mobile.png'),fullPage:false});
 const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth+2);assert.equal(overflow,false);checks.push('mobile no document overflow');
 assert.deepEqual(errors,[]);assert.deepEqual(consoleErrors,[]);
 fs.writeFileSync(path.join(out,'all-tabs-browser.snapshot.json'),JSON.stringify(rendered,null,2)+'\n');
 const result={at:new Date().toISOString(),snapshot_id:rendered.snapshot_id,tabs:tabs.length,checks,header_cny:rendered.expenses.selected_subtotal_cny,openai_used_percent:oa.current_window.used_percent,openai_observed_at:oa.current_window.observed_at,bailian_reference_percent:70,bailian_precision:ba.current_window.precision,candidates:lineageIds,mobile_horizontal_overflow:overflow,page_errors:errors,console_errors:consoleErrors};
 fs.writeFileSync(path.join(out,'all-tabs-browser.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result,null,2));
}finally{await browser.close();}
