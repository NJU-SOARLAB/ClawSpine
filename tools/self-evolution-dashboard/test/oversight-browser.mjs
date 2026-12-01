import {chromium} from 'playwright';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const out='../reports/oversight-agent-20260920';fs.mkdirSync(out,{recursive:true});
const browser=await chromium.launch({executablePath:'/home/user/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',headless:true,args:['--no-sandbox']});
const result={at:new Date().toISOString(),errors:[]};
try{
 const page=await browser.newPage({viewport:{width:1440,height:1060}});page.on('pageerror',e=>result.errors.push(e.message));
 await page.goto('http://198.51.100.76:8895/#oversight');
 await page.getByRole('heading',{name:'运行监督 · 与 agent 对话',exact:true}).waitFor();
 await page.getByLabel('与监督 agent 对话',{exact:true}).waitFor();
 let before=await page.evaluate(async()=>await(await fetch('/api/oversight')).json());
 if(!before.turn_id){const response=await page.evaluate(async()=>{const s=await(await fetch('/api/oversight')).json();return await(await fetch('/api/oversight/messages',{method:'POST',headers:{'Content-Type':'application/json','X-Oversight-Token':s.csrf_token},body:JSON.stringify({id:'browser_active_'+Date.now(),text:'网页对话验证：请核对现有派单当前状态，暂不新增派单或实验。'})})).json();});for(let i=0;i<40;i++){before=await page.evaluate(async()=>await(await fetch('/api/oversight')).json());if(before.turn_id)break;await new Promise(r=>setTimeout(r,500));}assert(before.turn_id,'Need actual active native turn for steer verification');}
 result.thread_before=before.thread_id;result.turn_before=before.turn_id;result.status_before=before.status;
 result.crypto_uuid_available=await page.evaluate(()=>typeof crypto.randomUUID==='function');
 const text='网页联调验收：请继续当前监督工作，并在回复中附上“网页对话已接通”。不要因本条验收消息额外启动实验或新增派单。';
 await page.getByLabel('与监督 agent 对话',{exact:true}).fill(text);
 const responsePromise=page.waitForResponse(r=>r.url().endsWith('/api/oversight/messages')&&r.request().method()==='POST');
 await page.locator('.oversight-composer button[type=submit]').click();
 const response=await responsePromise;assert.equal(response.status(),202);const message=await response.json();result.message_id=message.id;
 for(let i=0;i<60;i++){const s=await page.evaluate(async()=>await(await fetch('/api/oversight')).json());if(['steered','delivered'].includes(s.messages.find(m=>m.id===message.id)?.delivery))break;await new Promise(r=>setTimeout(r,500));}
 const after=await page.evaluate(async()=>await(await fetch('/api/oversight')).json());const delivered=after.messages.find(m=>m.id===message.id);assert(['steered','delivered'].includes(delivered.delivery));result.delivery=delivered.delivery;result.message_turn=delivered.turn_id;result.thread_after=after.thread_id;
 assert.equal(after.thread_id,before.thread_id);if(before.turn_id){assert.equal(delivered.delivery,'steered');assert.equal(delivered.turn_id,before.turn_id);}
 assert.equal(after.messages.filter(m=>m.id===message.id).length,1);
 await page.screenshot({path:out+'/desktop.png',fullPage:true});
 await page.setViewportSize({width:390,height:844});
 await page.screenshot({path:out+'/mobile.png',fullPage:true});
 result.mobile_overflow=await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1);assert.equal(result.mobile_overflow,false);
 assert.deepEqual(result.errors,[]);result.same_session_chat=true;
 fs.writeFileSync(out+'/browser-verification.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result));
}finally{await browser.close();}
