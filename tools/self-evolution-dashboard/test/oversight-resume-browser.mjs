import {chromium} from 'playwright';import assert from 'node:assert/strict';import fs from 'node:fs';
const out='../reports/oversight-agent-20260920',before=JSON.parse(fs.readFileSync('../control/maintenance/oversight-agent-20260920/restart-before.json','utf8'));
const browser=await chromium.launch({executablePath:'/home/user/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',headless:true,args:['--no-sandbox']});
try{
 const page=await browser.newPage({viewport:{width:1440,height:1060}}),errors=[];page.on('pageerror',e=>errors.push(e.message));await page.goto('http://198.51.100.76:8895/#oversight');await page.getByRole('heading',{name:'运行监督 · 与 agent 对话',exact:true}).waitFor();
 let snapshot;for(let i=0;i<30;i++){snapshot=await page.evaluate(async()=>await(await fetch('/api/oversight')).json());if(snapshot.thread_id)break;await new Promise(r=>setTimeout(r,500));}
 assert.equal(snapshot.thread_id,before.thread_id);assert.equal(snapshot.effort,'low');assert.equal(snapshot.context_compaction_threshold,240000);assert(snapshot.messages.some(m=>m.text.includes('网页对话已接通')));
 await page.getByLabel('与监督 agent 对话',{exact:true}).fill('会话续接验收：请只回答我们之前网页联调要求你回复的确认短语。不要读取文件、调用工具、派单或启动实验。');await page.locator('.oversight-composer button[type=submit]').click();
 const priorIds=new Set(snapshot.messages.map(m=>m.id));let answer=null;
 for(let i=0;i<120;i++){snapshot=await page.evaluate(async()=>await(await fetch('/api/oversight')).json());answer=snapshot.messages.find(m=>!priorIds.has(m.id)&&m.role==='assistant'&&m.status==='completed'&&m.text.includes('网页对话已接通'));if(answer)break;await new Promise(r=>setTimeout(r,1000));}
 assert(answer,'Native resumed conversation must recall prior phrase');assert.equal(snapshot.thread_id,before.thread_id);
 await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:out+'/desktop.png',fullPage:true});await page.setViewportSize({width:390,height:844});await page.evaluate(()=>window.scrollTo(0,0));await page.screenshot({path:out+'/mobile.png',fullPage:true});
 const result={at:new Date().toISOString(),same_thread_after_restart:true,thread_id:snapshot.thread_id,native_recalled_prior_phrase:true,answer:answer.text,model:snapshot.model,effort:snapshot.effort,context_threshold:snapshot.context_compaction_threshold,mobile_overflow:await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),errors};assert(!result.mobile_overflow);assert.deepEqual(errors,[]);fs.writeFileSync(out+'/resume-verification.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result));
}finally{await browser.close();}
