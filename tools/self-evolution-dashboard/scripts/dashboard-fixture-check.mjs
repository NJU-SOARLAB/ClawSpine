/** Exercises writes solely in an in-browser fake backend. The real server is
 * contacted with GET/HEAD only. No real key, task enqueue or model call. */
import {parseArgs} from 'node:util';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {chromium} from 'playwright';
const {values}=parseArgs({options:{'base-url':{type:'string'},'chromium-path':{type:'string'},output:{type:'string'}}});
if(!values['base-url'])throw new Error('Explicit --base-url required');
const base=new URL(values['base-url']),response=await fetch(new URL('/api/snapshot',base));if(!response.ok)throw new Error('Preview snapshot unavailable');const snapshot=await response.json();
const browser=await chromium.launch({executablePath:values['chromium-path'],headless:true,args:['--no-sandbox']});
const media=fs.readFileSync(new URL('../test/fixtures/dashboard-synthetic.webm',import.meta.url));
const errors=[],operations=[],checks=[];let messages=[],sid='fixture-native-sid-1',history=[],status='idle',checkState='NOT_RUN';
const owner=()=>({mode:'controller_live',read_only:false,service_connected:true,status,controller_id:'fixture-owner',thread_id:sid,model:'gpt-6-astra',provider:'fixture-provider',profile:'fixture',effort:'high',csrf_token:'fixture-csrf',session_history:history,messages,activity:{items:[],total:0,running:0},actions:[],context_compaction_threshold:60000,memory:'Fixture evidence only',queue_note:'Fixture: steer / side / queue'});
const integrity=()=>({...snapshot.integrity,manual_check:{enabled:true,algorithms:['quick','full','canary'],status:checkState,periodic:false,...(checkState==='FAILED'?{error:'FIXTURE_UPSTREAM_HTTP_503'}:{})},csrf_token:'fixture-csrf',presentation:{mode:'live',read_only:false},configuration:{status:'CONFIGURED',model:'gpt-6-astra',provider:'fixture-provider',protocol:'responses',reasoning_effort:'high',profile:'fixture',endpoint:'https://fixture.invalid',credential_available:true,model_calls:0,modeltrace:{exact_reference_covered:false},aig:{configured:true}},capability_canary:{version:'controller-capability-v1',status:'NOT_RUN'}});
try{
 const context=await browser.newContext({viewport:{width:1440,height:1000}}),page=await context.newPage();page.setDefaultTimeout(12000);page.on('pageerror',error=>errors.push(error.message));
 await context.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url()),method=request.method();if(url.origin!==base.origin)return route.abort();
  const json=value=>route.fulfill({status:200,contentType:'application/json',body:JSON.stringify(value)});
  if(url.pathname==='/fixture-video.webm'){const range=request.headers().range?.match(/^bytes=(\d+)-(\d*)$/),start=range?Number(range[1]):0,end=range&&range[2]?Math.min(Number(range[2]),media.length-1):media.length-1;return route.fulfill({status:range?206:200,contentType:'video/webm',headers:{'Accept-Ranges':'bytes',...(range?{'Content-Range':`bytes ${start}-${end}/${media.length}`}:{})},body:media.subarray(start,end+1)});}
  if(url.pathname==='/api/health'&&method==='GET')return json({status:'healthy',read_only:false,archive_only:false,background_model_calls:false});
  if(url.pathname==='/api/oversight'&&method==='GET')return json(owner());
  if(url.pathname==='/api/integrity'&&method==='GET')return json(integrity());
  if(url.pathname==='/api/snapshot'&&method==='GET')return json({...snapshot,integrity:integrity(),demos:[{media_id:'synthetic-video',url:'/fixture-video.webm',model:'fixture',suite:'UI fixture only',title:'Synthetic color bars, not a robot result',recording_kind:'synthetic_fixture',instruction:'UI fixture: observe the original task before replay.'}],media_status:{indexed_count:1,original_video_count:0}});
  if(method==='POST'){
   const value=request.postDataJSON();operations.push({path:url.pathname,value});
   if(url.pathname==='/api/oversight/messages'){
    let row=messages.find(m=>m.id===value.id);if(!row){row={id:value.id,role:'user',text:value.text,at:new Date().toISOString(),delivery:'queued',session_id:sid,mode:value.mode};messages.push(row);}status='queued';return route.fulfill({status:202,contentType:'application/json',body:JSON.stringify(row)});
   }
   if(url.pathname==='/api/oversight/control'){assert.equal(value.action,'stop_reply');status='idle';return json({status:'interrupted',controller_id:'fixture-owner'});}
   if(url.pathname==='/api/integrity/check'){assert.equal(value.algorithm,'canary');checkState='QUEUED';return route.fulfill({status:202,contentType:'application/json',body:JSON.stringify({task_id:'fixture-canary-task',status:'QUEUED'})});}
   throw new Error('Unexpected fixture mutation '+url.pathname);
  }
  if(!['GET','HEAD'].includes(method))throw new Error('Non-read request escaped fixture');return route.continue();
 });
 await page.goto(String(base),{waitUntil:'domcontentloaded'});
 await page.getByRole('heading',{name:'实际执行进度',exact:true}).waitFor();
 assert.equal(await page.locator('main > .panel').first().getAttribute('class'),'panel execution-progress');
 await page.getByLabel('0925 方案架构与实时活动').waitFor();
 assert.equal(await page.locator('.conversation-modes button[aria-pressed=true]').textContent(),'引导 ↗');
 assert.equal(await page.getByText('阶段 — · Codex原生自主进化 · 首周',{exact:true}).count(),0);
 checks.push('overview puts execution first, architecture and controller conversation together, default steer');
 await page.getByLabel('与监督 agent 对话',{exact:true}).fill('第一条隔离消息');await page.locator('.oversight-composer button[type=submit]').click();await page.getByText('第一条隔离消息',{exact:true}).waitFor();
 assert.equal(messages.length,1);assert.equal(messages[0].mode,'steer');messages[0].delivery='delivered';messages.push({id:messages[0].id+':reply',role:'assistant',text:'同一负责人实际回复 fixture\n\n| 工作 | 状态 |\n| --- | --- |\n| 测试 | 已核验 |',at:new Date().toISOString(),session_id:sid});status='running';
 await page.getByText('同一负责人实际回复 fixture',{exact:true}).waitFor();await page.getByRole('cell',{name:'已核验',exact:true}).waitFor();await page.getByRole('button',{name:'排队 ↓',exact:true}).click();await page.getByLabel('与监督 agent 对话',{exact:true}).fill('第二条隔离消息');await page.locator('.oversight-composer button[type=submit]').click();await page.getByText('第二条隔离消息',{exact:true}).waitFor();assert.equal(messages.at(-1).delivery,'queued');assert.equal(messages.at(-1).mode,'queue');checks.push('default steer and explicit queue preserve mode; assistant tables render as tables');
 await page.getByRole('button',{name:'旁聊咨询 ◇',exact:true}).click();await page.getByLabel('与监督 agent 对话',{exact:true}).fill('隔离旁聊');await page.locator('.oversight-composer button[type=submit]').click();await page.getByText('隔离旁聊',{exact:true}).waitFor();assert.equal(messages.at(-1).mode,'side');checks.push('side talk sends explicit independent consultation mode');
 await page.reload();await page.getByRole('button',{name:'监督与对话',exact:true}).click();await page.getByText('第二条隔离消息',{exact:true}).waitFor();assert.equal(sid,'fixture-native-sid-1');assert.equal(operations.filter(o=>o.path.endsWith('/messages')).length,3);checks.push('reload preserves SID/history without duplicate submission');
 status='running';await page.getByRole('button',{name:'停止当前回复',exact:true}).waitFor();await page.waitForFunction(()=>![...document.querySelectorAll('button')].find(b=>b.textContent==='停止当前回复')?.disabled);await page.getByRole('button',{name:'停止当前回复',exact:true}).click();assert.equal(operations.filter(o=>o.path.endsWith('/control')).length,1);checks.push('interrupt does not stop workers or experiment');
 history=[{session_id:sid,reason:'fixture phase handoff',started_at:new Date().toISOString()}];sid='fixture-native-sid-2';await page.getByText('会话与更新',{exact:true}).click();await page.getByText('fixture-native-sid-2',{exact:true}).waitFor();await page.getByLabel('负责人会话交接历史').waitFor();checks.push('explicit SID handoff retains stable owner and reason');
 await page.getByRole('button',{name:'Model Integrity',exact:true}).click();await page.getByLabel('检测算法',{exact:true}).selectOption('canary');await page.getByRole('button',{name:'立即检测',exact:true}).click();await page.getByText('检测请求已提交',{exact:true}).waitFor();assert.equal(operations.filter(o=>o.path.endsWith('/check')).length,1);checkState='FAILED';await page.getByText('FIXTURE_UPSTREAM_HTTP_503',{exact:true}).waitFor();checks.push('manual canary queue and failed diagnostic rendered');
 await page.getByRole('button',{name:'任务 Demo',exact:true}).click();const video=page.locator('video');await video.waitFor();await video.evaluate(async v=>{v.muted=true;await v.play();});await page.waitForFunction(()=>document.querySelector('video')?.currentTime>0);await video.evaluate(async v=>{v.pause();v.currentTime=.6;await new Promise((resolve,reject)=>{const timeout=setTimeout(()=>reject(new Error('seek failed')),6000);v.addEventListener('seeked',()=>{clearTimeout(timeout);resolve();},{once:true});});});assert((await video.evaluate(v=>v.currentTime))>=.5);checks.push('synthetic media fixture playback and seek');
 assert.equal(errors.length,0,JSON.stringify(errors));const result={status:'passed',checks,mutations:'isolated browser fixture only',real_model_calls:0,real_mutations:0,operations:operations.length,js_errors:errors};if(values.output)fs.writeFileSync(values.output,JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result));
}finally{await browser.close();}
