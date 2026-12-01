import {chromium} from 'playwright';import fs from 'node:fs';import assert from 'node:assert/strict';
const browser=await chromium.launch({executablePath:'/home/user/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',headless:true,args:['--no-sandbox']});
const errors=[],page=await browser.newPage({viewport:{width:1536,height:1000}});page.on('pageerror',e=>errors.push(String(e)));page.on('console',m=>{if(m.type()==='error')errors.push(m.text());});
try{
 await page.goto('http://198.51.100.76:8895',{waitUntil:'networkidle'});await page.getByRole('button',{name:'查看资源等效费用'}).waitFor();
 const snap=await (await page.request.get('http://198.51.100.76:8895/api/snapshot')).json();
 const expected=Number(snap.expenses.selected_subtotal_cny).toLocaleString('zh-CN',{maximumFractionDigits:2});assert.ok((await page.getByRole('button',{name:'查看资源等效费用'}).innerText()).includes(expected));
 await page.getByRole('button',{name:'查看资源等效费用'}).click();await page.getByText('190', {exact:false}).first().waitFor();
 assert.ok((await page.locator('body').innerText()).includes('资源消耗与费用口径'));
 await page.screenshot({path:'../reports/usage-pricing-expenses-desktop.png',fullPage:true});
 await page.getByLabel('用量 Provider',{exact:true}).selectOption('krill');await page.getByLabel('用量实际模型',{exact:true}).selectOption('gpt-6-astra');assert.equal(await page.locator('.usage-matrix').first().locator('tbody > tr').count(),1);
 await page.getByLabel('用量矩阵指标',{exact:true}).selectOption('costs');await page.locator('.usage-matrix').first().getByRole('button',{name:'展开'}).click();assert.ok((await page.locator('.usage-row-detail').first().innerText()).includes('ChatGPT Pro'));
 await page.setViewportSize({width:390,height:844});await page.screenshot({path:'../reports/usage-pricing-expenses-mobile.png',fullPage:true});
 const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth+2);assert.equal(overflow,false);
 const docs=await page.request.get('http://198.51.100.76:8895/docs/token-cost-accounting');assert.equal(docs.status(),200);assert.ok((await docs.text()).includes('190 / 840'));assert.equal((await page.request.get('http://198.51.100.76:8895/docs/../../control/active-review.json')).status(),404);
 assert.deepEqual(errors,[]);fs.writeFileSync('../reports/usage-pricing-browser-verification.json',JSON.stringify({at:new Date().toISOString(),snapshot_id:snap.snapshot_id,header_cny:snap.expenses.selected_subtotal_cny,desktop:true,mobile:true,filters:true,details:true,docs:true,arbitrary_file_rejected:true,page_errors:errors},null,2)+'\n');
}finally{await browser.close();}
