import {chromium} from 'playwright';
import fs from 'node:fs';
import path from 'node:path';
const root=path.resolve('..'),base='http://198.51.100.76:8895';
const browser=await chromium.launch({executablePath:'/home/user/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',headless:true,args:['--no-sandbox']});
const page=await browser.newPage({viewport:{width:1440,height:1100}}),errors=[],requests=[],checks=[];
page.on('pageerror',e=>errors.push(e.message));page.on('console',m=>{if(m.type()==='error')errors.push(m.text());});page.on('request',r=>requests.push(r.url()));
try{
 await page.goto(base,{waitUntil:'networkidle'});
 await page.getByRole('heading',{name:'赛博神指导下的光荣进化'}).waitFor();
 await page.screenshot({path:path.join(root,'reports/dashboard-audit-overview.png'),fullPage:true});
 for(const name of ['开发任务对照','指标与模型','进化谱系','任务与资源','任务 Demo','Codex执行记录','报告与同步']){
  await page.getByRole('button',{name,exact:true}).click();
  await page.locator('main h1').waitFor();
  const body=await page.locator('main').innerText();
  if(body.includes('Invalid isoformat')||body.includes('Invalid Date'))throw Error('Invalid timestamp visible');
  checks.push({tab:name,rendered:true,text_excerpt:body.slice(0,250)});
  if(name==='进化谱系'){
   for(const id of ['B0','P1-progress','P2-route-recovery','B0-local-v1'])if(await page.locator('[data-candidate-id="'+id+'"]').count()!==1)throw Error('Missing historical candidate '+id);
   await page.getByText('原始时间、提示词与证据来源',{exact:true}).first().click();
   await page.getByRole('heading',{name:'已核验模块身份',exact:true}).first().waitFor();
   await page.screenshot({path:path.join(root,'reports/dashboard-audit-lineage.png'),fullPage:true});
  }
  if(name==='任务与资源'){
   await page.getByRole('heading',{name:'完整作业登记',exact:true}).waitFor();
   if(!body.includes('硬件未知')||!body.includes('调度已释放'))throw Error('Resource unknown/release states absent');
   await page.screenshot({path:path.join(root,'reports/dashboard-audit-workers.png'),fullPage:true});
  }
  if(name==='任务 Demo'){
   if(!body.includes('观察帧')||!body.includes('连续'))throw Error('Timelapse distinction missing');
   const video=page.locator('video');if(await video.count()!==1)throw Error('Missing public timelapse');
   await video.evaluate(async v=>{v.muted=true;await v.play();});
   await page.waitForFunction(()=>document.querySelector('video')?.currentTime>0);
   const media=await video.evaluate(v=>({currentTime:v.currentTime,duration:v.duration,videoWidth:v.videoWidth,videoHeight:v.videoHeight,error:v.error?.message||null}));
   if(media.error||media.duration!==6)throw Error('Video failed to decode');checks.push({media});
   await page.screenshot({path:path.join(root,'reports/dashboard-audit-media.png'),fullPage:true});
   await video.evaluate(v=>v.pause());
  }
  if(name==='Codex执行记录'){
   await page.getByText('maintenance-dashboard-audit-20260918T024428Z',{exact:true}).click();
   await page.getByText('01a0b267-eee3-7ce3-99a1-8df995a4a7be',{exact:true}).waitFor();
   await page.screenshot({path:path.join(root,'reports/dashboard-audit-codex.png'),fullPage:true});
  }
  if(name==='报告与同步'){
   await page.getByText('synced',{exact:true}).waitFor();
   if(!body.includes('snapshot-3b4c1033f94498cf2a98'))throw Error('Real Feishu receipt snapshot absent');
   await page.screenshot({path:path.join(root,'reports/dashboard-audit-reports.png'),fullPage:true});
  }
 }
 await page.getByRole('button',{name:'实验总览',exact:true}).click();await page.setViewportSize({width:390,height:844});
 await page.screenshot({path:path.join(root,'reports/dashboard-audit-mobile.png'),fullPage:true});
 const overflow=await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth);
 const external=requests.filter(u=>!u.startsWith(base+'/'));
 const result={status:errors.length||external.length||overflow?'failed':'passed',checked_at:new Date().toISOString(),browser:'local headless Chromium; in-app browser bootstrap unavailable',checks,errors,external_requests:external,mobile_horizontal_overflow:overflow};
 fs.writeFileSync(path.join(root,'reports/dashboard-integration-browser.json'),JSON.stringify(result,null,2)+'\n');
 console.log(JSON.stringify({status:result.status,tabs:checks.length,errors,external_requests:external,mobile_horizontal_overflow:overflow}));
 if(result.status!=='passed')process.exitCode=1;
}finally{await browser.close();}
