/** Free, read-only monitoring. Detect regressions, never decide experiments. */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
export const preservedPages=[['overview','实验总览'],['oversight','监督与对话'],['development','开发任务对照'],['metrics','指标与模型'],['usage','Token 消耗及费用'],['expenses','费用'],['evolution','进化谱系'],['workers','任务与资源'],['demos','任务 Demo'],['codex','Codex执行记录'],['reports','报告与同步']];
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
// Self-contained: Playwright serializes this function into the page.
export async function seekVideoForCheck(v){
 v.pause();
 if(!Number.isFinite(v.duration)||v.duration<=0)throw new Error('INVALID_DURATION');
 const target=v.currentTime<v.duration*.5?v.duration*.7:v.duration*.3;
 await new Promise((resolve,reject)=>{
  let timer;
  const cleanup=()=>{clearTimeout(timer);v.removeEventListener('seeked',done);v.removeEventListener('error',failed);};
  const done=()=>{if(v.seeking||Math.abs(v.currentTime-target)>.1)return;cleanup();resolve();};
  const failed=()=>{cleanup();reject(new Error('VIDEO_DECODE_ERROR'));};
  // Register before assigning currentTime, including cached/very short media.
  v.addEventListener('seeked',done);v.addEventListener('error',failed);
  timer=setTimeout(()=>{cleanup();reject(new Error('SEEK_TIMEOUT '+JSON.stringify({target,time:v.currentTime,duration:v.duration,seeking:v.seeking,ready:v.readyState,network:v.networkState,connected:v.isConnected,src:v.currentSrc})));},8000);
  try{v.currentTime=target;}catch(error){cleanup();reject(error);}
 });
 return {time:v.currentTime,duration:v.duration,width:v.videoWidth,error:v.error?.message||null};
}
export async function checkDashboardApi(base,{fetcher=fetch}={}){
 const checks=[],data={};
 for(const endpoint of ['/api/health','/api/snapshot','/api/oversight','/api/integrity','/api/codex','/api/lineage.json','/api/usage.json','/api/expenses.json','/api/expense-trends.json']){
  try{const response=await fetcher(new URL(endpoint,base),{method:'GET',signal:AbortSignal.timeout(12000)});const value=await response.json();if(!response.ok)throw new Error('HTTP_'+response.status);data[endpoint]=value;checks.push({id:endpoint,status:'pass'});}
  catch(error){checks.push({id:endpoint,status:'fail',reason:error.name==='TimeoutError'?'REQUEST_TIMEOUT':String(error.message).slice(0,180)});}
 }
 const health=data['/api/health'],snapshot=data['/api/snapshot'];
 if(health&&snapshot){
  // A new projection may be published between requests. Retry health before calling it a mismatch.
  let revision=health.snapshot_id;
  if(revision!==snapshot.snapshot_id)try{const response=await fetcher(new URL('/api/health',base),{method:'GET',signal:AbortSignal.timeout(12000)});revision=(await response.json()).snapshot_id;}catch{}
  checks.push({id:'same_fact_revision',status:revision===snapshot.snapshot_id?'pass':'inconclusive',reason:revision===snapshot.snapshot_id?undefined:'PROJECTION_CHANGED_DURING_READ'});
  checks.push({id:'private_listener_contract',status:health.authentication==='none'&&health.source_allowlist===false&&health.background_model_calls===false?'pass':'fail'});
  checks.push({id:'controller_health',status:['healthy','stale'].includes(health.status)?health.status==='healthy'?'pass':'fail':'fail',reason:health.status});
 }
 if(data['/api/oversight']){const owner=data['/api/oversight'];checks.push({id:'conversation_contract',status:Array.isArray(owner.messages)&&typeof owner.service_connected==='boolean'?'pass':'fail'});}
 if(data['/api/integrity']){const integrity=data['/api/integrity'];checks.push({id:'integrity_contract',status:Array.isArray(integrity.epochs)&&integrity.probe_cost&&integrity.manual_check?'pass':'fail'});}
 return {kind:'api',checked_at:new Date().toISOString(),status:checks.some(c=>c.status==='fail')?'failed':checks.some(c=>c.status==='inconclusive')?'inconclusive':'passed',checks,model_calls:0,mutations:0,snapshot_id:snapshot?.snapshot_id||null};
}
export async function checkDashboardBrowser(base,{chromium,executablePath,timeout=15000,screenshotDirectory}={}){
 if(!chromium)({chromium}=await import('playwright'));
 const browser=await chromium.launch({executablePath,headless:true,args:['--no-sandbox']}),checks=[],errors=[],blocked=[];
 try{
  const page=await browser.newPage({viewport:{width:1440,height:1000}});page.setDefaultTimeout(timeout);
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',async route=>{const request=route.request(),url=new URL(request.url());if(!['GET','HEAD'].includes(request.method())||url.origin!==new URL(base).origin){blocked.push({method:request.method(),path:url.pathname});return route.abort();}return route.continue();});
  await page.goto(String(base),{waitUntil:'domcontentloaded'});await page.locator('aside nav button').first().waitFor();
  checks.push({id:'preserved_navigation',status:await page.locator('aside nav button').count()===preservedPages.length?'pass':'fail'});
  for(const [id,label] of preservedPages){
   try{const projected=id==='overview'?Promise.resolve(null):page.waitForResponse(response=>{const url=new URL(response.url());return url.pathname==='/api/snapshot'&&url.searchParams.get('page')===id;},{timeout}).catch(()=>null);await page.locator('aside nav').getByRole('button',{name:label,exact:true}).click();await projected;await page.locator('main h1').waitFor();
    await page.waitForFunction(label=>[...document.querySelectorAll('aside nav button.active')].some(e=>e.getAttribute('aria-label')===label),label);
    await page.waitForTimeout(120);const text=await page.locator('main').evaluate(element=>{const copy=element.cloneNode(true);for(const node of copy.querySelectorAll('pre,code,.conversation-messages,.oversight-messages,.oversight-memory'))node.remove();return copy.textContent;});
    if(text.length<80||/Invalid (?:isoformat|Date)|\bNaN\b/.test(text))throw new Error('INVALID_RENDERED_CONTENT');
    if(id==='oversight'){await page.getByLabel('监督 agent 对话记录').waitFor();if(await page.locator('.oversight-composer').count())await page.locator('.oversight-composer textarea').waitFor({state:'visible'});}
    if(id==='usage')await page.getByRole('region',{name:'模型自动检测'}).waitFor();
    if(id==='evolution'){
     const selector=page.getByLabel('选择任意候选详情',{exact:true});
     if(await selector.count()){
      const options=await selector.locator('option').evaluateAll(rows=>rows.map(row=>({value:row.value,text:row.textContent})).filter(row=>row.value));
      if(options.length){await selector.selectOption(options[0].value);await page.locator('[data-lineage-selected-id]:not([data-lineage-selected-id=""])').waitFor();checks.push({id:'lineage_node_details',status:'pass'});}
      else checks.push({id:'lineage_node_details',status:'inconclusive',reason:'NO_CANDIDATE_RECORDS'});
     }
    }
    if(id==='expenses'||id==='metrics'){
     const select=page.locator('main select:visible').first();if(await select.count()){const options=await select.locator('option').evaluateAll(rows=>rows.map(row=>row.value));if(options.length>1){const original=await select.inputValue();await select.selectOption(options.find(value=>value!==original));await select.selectOption(original);checks.push({id:id+'_filters',status:'pass'});}}
    }
    if(id==='demos'){
     const firstImage=page.locator('.demo-grid img').first();if(await firstImage.count()){await firstImage.evaluate(image=>{image.loading='eager';});await firstImage.waitFor();await page.waitForFunction(()=>{const img=document.querySelector('.demo-grid img');return img?.complete&&img.naturalWidth>0;});checks.push({id:'media_image_decode',status:'pass'});}

     const video=page.locator('video').first();
     if(await video.count()){
      await video.evaluate(async element=>{element.muted=true;await element.play();});
      await page.waitForFunction(()=>{const v=document.querySelector('video');return v&&v.currentTime>0&&v.videoWidth>0;});
      const media=await video.evaluate(seekVideoForCheck);
      if(media.error)throw new Error('VIDEO_DECODE_ERROR');checks.push({id:'media_play_and_seek',status:'pass',...media});
     }else checks.push({id:'media_play_and_seek',status:'inconclusive',reason:'NO_INDEXED_VIDEO'});
    }
    if(screenshotDirectory){fs.mkdirSync(screenshotDirectory,{recursive:true});await page.screenshot({path:path.join(screenshotDirectory,id+'.png'),fullPage:true});}
    checks.push({id:'page:'+id,status:'pass'});
   }catch(error){checks.push({id:'page:'+id,status:'fail',reason:String(error.message).slice(0,240)});}
  }
  // Integrity remains a preserved deep link under Usage even though it is not a sidebar button.
  try{
   await page.goto(new URL('/#integrity',base).href,{waitUntil:'domcontentloaded'});
   await page.locator('main .integrity-compact').waitFor({state:'visible'});
   checks.push({id:'page:integrity',status:'pass'});
  }catch(error){checks.push({id:'page:integrity',status:'fail',reason:String(error.message).slice(0,240)});}
  checks.push({id:'browser_js_errors',status:errors.length?'fail':'pass',errors});
  checks.push({id:'read_only_same_origin',status:blocked.length?'fail':'pass',blocked});
  return {kind:'browser',checked_at:new Date().toISOString(),status:checks.some(c=>c.status==='fail')?'failed':checks.some(c=>c.status==='inconclusive')?'inconclusive':'passed',checks,model_calls:0,mutations:0};
 }finally{await browser.close();}
}
/** One incident per stable set of failures. A successful sample resolves it;
 * inconclusive evidence does not falsely close an existing failure. */
export function monitorTransition(previous,result){
 const failures=result.checks.filter(c=>c.status==='fail').map(c=>({id:c.id,reason:c.reason||null})).sort((a,b)=>a.id.localeCompare(b.id));
 const key=failures.length?hash(failures):null;
 const old=previous?.incident||null;
 if(key&&old?.fingerprint===key&&old.status==='open')return {changed:false,incident:old};
 if(key)return {changed:true,incident:{id:'dashboard-'+key.slice(0,16),fingerprint:key,status:'open',first_seen:result.checked_at,updated_at:result.checked_at,failures}};
 if(old?.status==='open'&&(result.status==='passed'||old.failures.every(f=>result.checks.some(c=>c.id===f.id&&c.status==='pass'))))return {changed:true,incident:{...old,status:'resolved',updated_at:result.checked_at}};
 return {changed:false,incident:old};
}
export function saveMonitorResult(directory,result){
 fs.mkdirSync(directory,{recursive:true});const file=path.join(directory,result.kind+'.json');let previous;try{previous=JSON.parse(fs.readFileSync(file,'utf8'));}catch{}
 const transition=monitorTransition(previous,result),value={...result,incident:transition.incident};
 const temporary=file+'.tmp';fs.writeFileSync(temporary,JSON.stringify(value,null,2)+'\n');fs.renameSync(temporary,file);
 if(transition.changed)fs.appendFileSync(path.join(directory,'transitions.jsonl'),JSON.stringify({kind:result.kind,...transition.incident})+'\n');
 return {...value,incident_changed:transition.changed};
}
export function readDashboardChecks(directory){
 const results=['api','browser'].map(kind=>{try{return JSON.parse(fs.readFileSync(path.join(directory,kind+'.json'),'utf8'));}catch{return {kind,status:'not_run',checks:[],model_calls:0,mutations:0};}});
 return {source:'programmatic_read_only_checks',results,incidents:results.map(r=>r.incident).filter(i=>i?.status==='open'),model_calls:0,mutations:0};
}
