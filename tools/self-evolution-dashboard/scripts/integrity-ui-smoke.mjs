// Local UI verification; no model requests. browser plugin bootstrap was unavailable.
import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const browser=await chromium.launch({headless:true});
try{
  const page=await browser.newPage({viewport:{width:1440,height:1100}}),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  await page.goto('http://127.0.0.1:8895/',{waitUntil:'networkidle'});
  await page.getByText('模型与 Token 观测',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Token 消耗及费用',exact:true}).click();
  await page.getByRole('region',{name:'独立检测开销'}).waitFor();
  assert.equal(await page.getByText('模型身份与服务质量',{exact:true}).count(),0);
  assert.equal(await page.getByLabel('显示已隔离记录').count(),0);
  await page.getByRole('button',{name:'Model Integrity',exact:true}).click();
  await page.getByText('模型身份与服务质量',{exact:true}).waitFor();
  await page.getByRole('region',{name:'实时 Token 质量观测'}).waitFor();
  await page.getByText(/路由历史与调用证据/).click();
  await page.getByLabel('显示已隔离记录').check();
  await page.getByLabel('显示已隔离记录').uncheck();
  const epoch=page.locator('.integrity-panel table button').first();
  await epoch.click();
  await page.getByRole('heading',{name:'AIG 服务检测',exact:true}).waitFor();
  fs.mkdirSync('review',{recursive:true});
  await page.screenshot({path:'review/model-integrity-desktop.png',fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:'review/model-integrity-mobile.png',fullPage:true});
  assert.deepEqual(errors,[]);
  console.log('UI smoke passed: overview, tokens, integrity, filter and epoch detail; no page errors');
}finally{await browser.close();}
