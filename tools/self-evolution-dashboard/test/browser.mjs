import {chromium} from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
const root=path.resolve('..');
const browser=await chromium.launch({executablePath:'/home/user/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',headless:true,args:['--no-sandbox']});
const context=await browser.newContext({viewport:{width:1440,height:1100}});
const page=await context.newPage();const errors=[],requests=[];
page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')errors.push(m.text())});page.on('request',r=>requests.push(r.url()));
await page.goto('http://198.51.100.76:8895',{waitUntil:'networkidle'});await page.getByRole('heading',{name:'赛博神指导下的光荣进化'}).waitFor();
await page.screenshot({path:path.join(root,'reports/dashboard-overview.png'),fullPage:true});
const checks=[];
for(const [name,text] of [['开发任务对照','开发任务对照'],['指标与模型','固定分母与有效试验分别报告'],['进化谱系','Codex 提出假设 → DSH 执行 → Codex 采纳 / 回退'],['任务与资源','运行实例'],['任务 Demo','30–90 秒真实任务片段'],['Codex执行记录','Codex 执行记录'],['报告与同步','同源报告快照']]){await page.getByRole('button',{name,exact:true}).click();await page.getByRole('heading',{name:text,exact:true}).waitFor();checks.push({tab:name,passed:true});}
await page.getByRole('button',{name:'开发任务对照',exact:true}).click();
const currentSnapshot=await(await page.request.get('http://198.51.100.76:8895/api/snapshot')).json();
const development=await(await page.request.get('http://198.51.100.76:8895/api/development')).json();
if(currentSnapshot.progress.planned_b0!==228||currentSnapshot.progress.b0.completed>currentSnapshot.progress.b0.admitted||currentSnapshot.progress.not_run!==Math.max(0,228-currentSnapshot.progress.b0.admitted))throw new Error('Formal baseline denominator/admission accounting inconsistent');
if(currentSnapshot.development.snapshot_id!==development.snapshot_id)throw new Error('Development snapshot mismatch');
await page.getByText('0 / 10 子目标成功',{exact:true}).first().waitFor();
checks.push({tab:'Development vs formal separation',development_terminal_trials:development.counts.terminal_task_trials,formal_completed:currentSnapshot.progress.b0.completed,formal_planned:228,formal_not_run:currentSnapshot.progress.not_run,development_snapshot_id:development.snapshot_id,passed:true});
await page.screenshot({path:path.join(root,'reports/dashboard-development.png'),fullPage:true});
await page.getByRole('button',{name:'Codex执行记录',exact:true}).click();
const codexIndex=await (await page.request.get('http://198.51.100.76:8895/api/codex')).json();
if(codexIndex.sessions?.length){const first=codexIndex.sessions[0];await page.getByText(first.review_id,{exact:true}).waitFor();await page.getByText(first.model+' / '+first.reasoning_effort,{exact:true}).waitFor();if(first.session_id===null)await page.getByText('历史记录未保留 / 尚未取得',{exact:true}).waitFor();checks.push({tab:'Codex actual published metadata',review_id:first.review_id,model:first.model,reasoning_effort:first.reasoning_effort,execution_mode:first.execution_mode,transcript_available:first.transcript_available,passed:true});}
const publishedTranscript=codexIndex.sessions?.find(s=>s.transcript_available);
if(publishedTranscript){await page.getByText(publishedTranscript.review_id,{exact:true}).click();await page.locator('.codex-message').first().waitFor();checks.push({tab:'Codex actual published transcript',review_id:publishedTranscript.review_id,messages:await page.locator('.codex-message').count(),passed:true});}
await page.screenshot({path:path.join(root,'reports/dashboard-codex.png'),fullPage:true});
await page.getByRole('button',{name:'实验总览',exact:true}).click();await page.setViewportSize({width:390,height:844});await page.screenshot({path:path.join(root,'reports/dashboard-mobile.png'),fullPage:true});
const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth);
const out={checked_at:new Date().toISOString(),browser:'Chromium 145 headless',checks,page_errors:errors,external_requests:requests.filter(u=>!u.startsWith('http://198.51.100.76:8895/')),mobile_horizontal_overflow:overflow};
fs.writeFileSync(path.join(root,'reports/dashboard-browser-verification.json'),JSON.stringify(out,null,2)+'\n');console.log(JSON.stringify(out,null,2));await browser.close();
if(errors.length||out.external_requests.length||overflow)process.exitCode=1;
