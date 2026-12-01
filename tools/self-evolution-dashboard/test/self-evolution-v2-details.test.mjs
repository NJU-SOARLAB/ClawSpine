import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createDetailReader,readSession,redact} from '../src/self-evolution-v2-details.mjs';
function fixture() {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'v2-details-'));fs.mkdirSync(path.join(root,'reports'));fs.writeFileSync(path.join(root,'reports/evolution.md'),'# Current report');
 const db=new DatabaseSync(path.join(root,'state.sqlite'));db.exec(`CREATE TABLE events(id INTEGER); INSERT INTO events VALUES(1); CREATE TABLE attempts(id TEXT,task_id TEXT,started_at REAL,ended_at REAL,result TEXT,process TEXT,measured_gpu_hours REAL,reserved_gpu_hours REAL); CREATE TABLE usage(id TEXT,attempt_id TEXT,provider TEXT,model TEXT,input_tokens INTEGER,output_tokens INTEGER,cached_input_tokens INTEGER,cost_cny REAL); CREATE TABLE evaluations(id INTEGER,created_at REAL,candidate_id TEXT,scope TEXT,model TEXT,split TEXT,episode_id TEXT,valid INTEGER,metrics TEXT);`);
 const image=path.join(root,'frame.png');fs.writeFileSync(image,'png');
 const sid='01a0c4c0-0f2b-7733-9dcf-a87d27225298';const result={execution_model:{session_id:sid,provider:'krill',model:'gpt-6-astra'},episodes:[{integration_evidence:{observation:{before:{path:image},after:{path:'/etc/passwd'}}}}]};
 db.prepare('INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?)').run('a','t',1790000000,1790000100,JSON.stringify(result),'{}',null,1);
 db.prepare('INSERT INTO usage VALUES(?,?,?,?,?,?,?,?)').run('u','a','krill','gpt-6-astra',1000,100,100,null);
 db.prepare('INSERT INTO evaluations VALUES(?,?,?,?,?,?,?,?,?)').run(1,1,'c','r','m','dev','e',1,'{"spl":0.2,"distance_to_goal":3}');db.prepare('INSERT INTO evaluations VALUES(?,?,?,?,?,?,?,?,?)').run(2,2,'c','r','m','dev','e',1,'{"spl":0.9}');db.close();
 return {root,sid,snapshot:{snapshot_id:'s1',tasks:[{id:'t',kind:'proposal',state:'done'}],events:[{id:1}]}};
}
test('details use current revision, preserve unknown actual bills, bound assets and never mutate database',()=>{
 const {root,snapshot,sid}=fixture();try {
 const before=fs.readFileSync(path.join(root,'state.sqlite'));const reader=createDetailReader({root});const result=reader.project(snapshot);
 assert.equal(result.dashboard.sessions[0].id,sid);assert.equal(result.dashboard.media.length,1);assert.equal(result.dashboard.metrics[0].metrics.spl,0.2);assert.equal(result.dashboard.expenses.known_actual_cny,null);assert.equal(result.dashboard.expenses.unknown_cost_requests,1);assert(result.dashboard.expenses.components[0].amount>0);assert.equal(result.dashboard.expenses.components[0].selected,true);assert.equal(result.dashboard.usage_timeline.length,1);assert.equal(reader.project(snapshot),result);assert.equal(reader.asset('/etc/passwd'),undefined);assert.equal(reader.session('unknown'),null);assert.deepEqual(fs.readFileSync(path.join(root,'state.sqlite')),before);
 const pending=reader.project({...snapshot,snapshot_id:'old',events:[]});assert.equal(pending.dashboard.status,'awaiting_projection');assert.equal(pending.dashboard.sessions,undefined);
 } finally {fs.rmSync(root,{recursive:true,force:true});}
});
test('session reader excludes analysis and metadata, redacts keys, rejects arbitrary session paths',()=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'v2-codex-'));const id='01a0c4c0-0f2b-7733-9dcf-a87d27225298';try {
 const dir=path.join(home,'sessions','2026','09','21');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,`rollout-${id}.jsonl`),[
 {type:'session_meta',payload:{secret:'internal'}},
 {type:'response_item',payload:{type:'message',role:'assistant',channel:'analysis',content:[{type:'output_text',text:'hidden reasoning'}]}},
 {type:'response_item',payload:{type:'message',role:'assistant',channel:'final',content:[{type:'output_text',text:'Done sk-sp-H.abcdefghijklmnop'}]}},
 {type:'response_item',payload:{type:'function_call_output',output:'api_key=unknown-secret Bearer abcde'}},
 ].map(JSON.stringify).join('\n'));
 const result=readSession({id,started_at:'2026-09-21T16:00:00Z'},home);assert.equal(result.items.length,2);assert(!JSON.stringify(result).includes('hidden reasoning'));assert(!JSON.stringify(result).includes('abcdefghijklmnop'));assert(!JSON.stringify(result).includes('unknown-secret'));assert.equal(readSession({id:'../../secret',started_at:'2026-09-21'},home).items.length,0);assert(redact('sk-ws-H.123456789012345').includes('[REDACTED]'));
 }finally {fs.rmSync(home,{recursive:true,force:true});}
});
test('HTTP detail routes expose indexed media and sanitized linked sessions only, and reject writes',async()=>{
 const {root,snapshot}=fixture();let server;try {
 const {createV2Handler}=await import('../src/self-evolution-v2-server.mjs');const http=await import('node:http');
 fs.writeFileSync(path.join(root,'reports/evolution.json'),JSON.stringify({...snapshot,schema:'self-evolution.v2'}));
 server=http.createServer(createV2Handler({root,packageRoot:root}));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}`;
 const data=await(await fetch(base+'/api/snapshot',{headers:{'X-Forwarded-For':'8.8.8.8'}})).json();assert.equal(data.dashboard?.media?.length,1,JSON.stringify(data));
 const response=await fetch(base+data.dashboard.media[0].url,{headers:{Range:'bytes=0-1'}});assert.equal(response.status,206);assert.equal(await response.text(),'pn');
 assert.equal((await fetch(base+'/api/media/unknown')).status,404);assert.equal((await fetch(base+'/api/codex/../../etc/passwd')).status,404);assert.equal((await fetch(base+'/api/codex/unknown')).status,404);assert.equal((await fetch(base+data.dashboard.reports[0].url)).status,200);
 assert.equal((await fetch(base+'/api/snapshot',{method:'POST'})).status,405);assert.equal((await fetch(base+'/api/health')).headers.get('www-authenticate'),null);
 }finally {if(server)await new Promise(resolve=>server.close(resolve));fs.rmSync(root,{recursive:true,force:true});}
});
test('active session association requires persisted complete launch prompt and bounded start time',()=>{
 const {root,snapshot}=fixture();try {
 const home=path.join(root,'codex');const dir=path.join(home,'sessions','2026','09','21');fs.mkdirSync(dir,{recursive:true});const prompt='Exact current-run worker instruction '.repeat(8);
 const db=new DatabaseSync(path.join(root,'state.sqlite'));db.prepare('INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?)').run('active','t',1790000000,null,null,'{}',null,0);db.close();
 fs.mkdirSync(path.join(root,'attempts','active'),{recursive:true});fs.writeFileSync(path.join(root,'attempts','active','job.json'),JSON.stringify({kind:'codex',prompt,model:'gpt-6-astra',provider:'krill'}));
 for(const [id,text] of [['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',prompt+'\nWorker context'],['bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb','Unrelated task prompt']])fs.writeFileSync(path.join(dir,`rollout-${id}.jsonl`),[
 {type:'session_meta',payload:{id,timestamp:new Date(1790000000000).toISOString()}}, {type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}},].map(JSON.stringify).join('\n'));
 const reader=createDetailReader({root,codexHome:home});const out=reader.project(snapshot);assert(out.dashboard.sessions.some(s=>s.id==='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'));assert(!out.dashboard.sessions.some(s=>s.id==='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'));
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('explicit current-run replay manifest refreshes cached snapshot, confines MP4 files and replaces matching frames',()=>{
 const {root,snapshot}=fixture();try {
  const db=new DatabaseSync(path.join(root,'state.sqlite'));
  const receipt=JSON.parse(db.prepare('SELECT result FROM attempts WHERE id=?').get('a').result);
  receipt.episodes[0].integration_evidence.evaluation={episode_id:'episode'};
  db.prepare('UPDATE attempts SET result=? WHERE id=?').run(JSON.stringify(receipt),'a');db.close();
  const reader=createDetailReader({root}),first=reader.project(snapshot);
  assert.equal(first.dashboard.media[0].type,'image');
  const mp4=path.join(root,'replay.mp4');fs.writeFileSync(mp4,'test mp4');
  const manifest={media:[{file_path:mp4,media_id:'replay-a',attempt_id:'a',episode_id:'episode',candidate_id:'candidate',model:'actor',source_frame_count:6,recording_kind:'observation_frame_timelapse',limitations:['Frames are observations, not continuous recording.']},{file_path:'/etc/passwd'},{file_path:'../outside.mp4'},{file_path:mp4,split:'holdout',label:'sealed'}]};
  fs.writeFileSync(path.join(root,'reports/dashboard-replay-index.json'),JSON.stringify(manifest));
  const next=reader.project(snapshot);assert.notEqual(next,first);assert.equal(next.dashboard.media.length,1);
  const media=next.dashboard.media[0];assert.equal(media.type,'video');assert.equal(media.candidate_id,'candidate');assert.equal(media.source_frame_count,6);assert.equal(media.recording_kind,'observation_frame_timelapse');assert.equal(media.label,undefined);assert.equal(reader.asset(media.id).file,mp4);assert.deepEqual(media.limitations,manifest.media[0].limitations);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('scheduler journals and minimal task specs supply live facts without exposing prompts',()=>{
 const {root,snapshot}=fixture();try{
  const db=new DatabaseSync(path.join(root,'state.sqlite'));db.exec('CREATE TABLE tasks(id TEXT,spec TEXT)');
  db.prepare('INSERT INTO tasks VALUES(?,?)').run('t',JSON.stringify({split:'selection',units:[{instruction:'private instruction'}],prompt:'private prompt'}));db.close();
  const dir=path.join(root,'attempts','a');fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'scheduler.json'),JSON.stringify({job_id:37,state:'RUNNING',num_gpus:1,updated_at:1790000110,cluster:'test'}));
  const out=createDetailReader({root}).project(snapshot);
  assert.deepEqual(out.dashboard.task_specs,[{id:'t',split:'selection',units_count:1}]);
  assert.equal(out.dashboard.workers[0].scheduler_state,'RUNNING');assert.equal(out.dashboard.workers[0].job_id,37);
  assert.equal(out.dashboard.workers[0].gpus,1);assert(!JSON.stringify(out).includes('private instruction'));
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('terminal integrity receipt imports its five persisted probe facts once with the verified Krill route',()=>{
 const {root,snapshot}=fixture();try {
  const db=new DatabaseSync(path.join(root,'state.sqlite'));
  db.exec('CREATE TABLE integrity_epochs(id TEXT PRIMARY KEY,body TEXT); CREATE TABLE integrity_probes(id INTEGER PRIMARY KEY,epoch_id TEXT,at TEXT,body TEXT);');
  const taskId='integrity-task',attemptId='integrity-attempt',epochId='epoch';
  const start='2026-09-23T14:00:00.000Z',end='2026-09-23T14:05:00.000Z';
  const receipt={artifacts:{integrity_probe_usage:{request_purpose:'integrity_probe',modeltrace_requests:4,input_tokens:40,output_tokens:8,aig:{aig_checker_requests:1,aig_probe_requests:10,aig_input_tokens:100,aig_output_tokens:2}}}};
  db.prepare('INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?)').run(attemptId,taskId,Date.parse(start)/1000,Date.parse(end)/1000,JSON.stringify(receipt),'{}',null,0);
  db.prepare('INSERT INTO integrity_epochs VALUES(?,?)').run(epochId,JSON.stringify({epoch_id:epochId,start_time:start,requested_model:'gpt-6-astra',returned_model:'gpt-6-astra',provider:'krill'}));
  for(const [id,input,output] of [[1,10,2],[3,10,2],[4,10,2],[5,10,2]])db.prepare('INSERT INTO integrity_probes VALUES(?,?,?,?)').run(id,epochId,`2026-09-23T14:0${id}:00.000Z`,JSON.stringify({request_purpose:'integrity_probe',kind:'modeltrace',input_tokens:input,output_tokens:output}));
  db.prepare('INSERT INTO integrity_probes VALUES(?,?,?,?)').run(2,epochId,'2026-09-23T14:03:30.000Z',JSON.stringify({request_purpose:'integrity_probe',kind:'aig',detail:{test_info:{cache_read_tokens:90}},cost:{aig_checker_requests:1,aig_probe_requests:10,aig_input_tokens:100,aig_output_tokens:2}}));
  // This is the future controller mirror of the canonical fact. The view must
  // enrich it from the probe evidence rather than double count it.
  db.prepare('INSERT INTO usage VALUES(?,?,?,?,?,?,?,?)').run('integrity:unknown:1',attemptId,'krill','gpt-6-astra',10,2,null,null);
  db.prepare('INSERT INTO integrity_epochs VALUES(?,?)').run('later-epoch',JSON.stringify({epoch_id:'later-epoch',start_time:'2026-09-23T15:00:00.000Z',requested_model:'gpt-6-astra',returned_model:'gpt-6-astra',provider:'krill'}));
  db.prepare('INSERT INTO integrity_probes VALUES(?,?,?,?)').run(90,'later-epoch','2026-09-23T15:01:00.000Z',JSON.stringify({request_purpose:'integrity_probe',kind:'modeltrace',input_tokens:10,output_tokens:2}));
  db.close();
  fs.writeFileSync(path.join(root,'reports','integrity-current.json'),JSON.stringify({manual_check:{task_id:taskId,status:'COMPLETED',started_at:start,finished_at:end}}));
  const out=createDetailReader({root}).project({...snapshot,tasks:[...snapshot.tasks,{id:taskId,kind:'integrity',state:'done'}]});
  const probes=out.dashboard.usage_timeline.filter(r=>r.role==='integrity_probe');
  assert.equal(probes.length,5);assert.deepEqual(probes.map(r=>r.id),['integrity:unknown:1','integrity:unknown:3','integrity:unknown:4','integrity:unknown:5','integrity:unknown:2']);
  assert.deepEqual(probes.map(r=>r.actual_calls_known),[1,1,1,1,10]);assert.equal(probes.reduce((n,r)=>n+r.input_tokens,0),140);assert.equal(probes.reduce((n,r)=>n+r.output_tokens,0),10);
  assert.equal(probes.at(-1).cached_input_tokens,90);assert.ok(probes.every(r=>r.provider==='krill'&&r.model==='gpt-6-astra'&&r.at));
  assert.equal(out.dashboard.integrity_usage.mirrored_rows,1);assert.equal(probes.find(r=>r.id==='integrity:unknown:1').ledger_source,'controller_usage_mirror_enriched_from_integrity_probe');
 } finally {fs.rmSync(root,{recursive:true,force:true});}
});
test('replay previews require receipt-bound manifests and verified original frame bytes',async()=>{
 const {root,snapshot}=fixture();try {
  const {createHash}=await import('node:crypto');
  const mp4=path.join(root,'replay.mp4'),frame=path.join(root,'original.png'),manifest=path.join(root,'frames.json');
  fs.writeFileSync(mp4,'mp4');fs.writeFileSync(frame,'original pixels');
  const receipt=path.join(root,'receipt.json'),receiptHash='a'.repeat(64);
  fs.writeFileSync(manifest,JSON.stringify({receipt,receipt_sha256:receiptHash,frames:[{file:frame,sha256:createHash('sha256').update('original pixels').digest('hex')}]}));
  const index=path.join(root,'reports/dashboard-replay-index.json');
  fs.writeFileSync(index,JSON.stringify([{file_path:mp4,task_id:'t',attempt_id:'a',episode_id:'episode',source_evidence:{receipt_path:receipt,receipt_sha256:receiptHash,source_frame_manifest:manifest}}]));
  let reader=createDetailReader({root}),out=reader.project(snapshot),video=out.dashboard.media.find(m=>m.type==='video');
  assert.equal(video.source_images.length,1);assert.equal(reader.asset(video.source_images[0].id).file,frame);
  fs.writeFileSync(frame,'replaced pixels');reader=createDetailReader({root});out=reader.project(snapshot);video=out.dashboard.media.find(m=>m.type==='video');assert.equal(video.source_images.length,0);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('visible session records normalize tool calls/results and bind native image tags to confined assets',()=>{
 const {root,snapshot,sid}=fixture();try {
  const home=path.join(root,'codex'),dir=path.join(home,'sessions','2026','09','21');fs.mkdirSync(dir,{recursive:true});
  const file=path.join(root,'observation.png');fs.writeFileSync(file,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV3sAAAAASUVORK5CYII=','base64'));
  const sessionFile=path.join(dir,`rollout-${sid}.jsonl`);
  fs.writeFileSync(sessionFile,[
   {type:'response_item',timestamp:'2026-09-21T14:14:00Z',payload:{type:'message',role:'user',content:[{type:'input_text',text:`Inspect this. <image name=[Image #1] path="${file}"></image>`}]}},
   {type:'response_item',timestamp:'2026-09-21T14:14:01Z',payload:{type:'function_call',name:'inspect_frame',call_id:'call-1',arguments:'{"frame":"one","api_key":"secret-key-value"}'}},
   {type:'response_item',timestamp:'2026-09-21T14:14:02Z',payload:{type:'function_call_output',call_id:'call-1',output:'{"status":"ok","result":"observed"}'}},
   {type:'response_item',timestamp:'2026-09-21T14:14:03Z',payload:{type:'custom_tool_call',name:'apply_patch',call_id:'call-2',input:'patch text'}},
   {type:'response_item',timestamp:'2026-09-21T14:14:04Z',payload:{type:'custom_tool_call_output',call_id:'call-2',output:{isError:true,error:'rejected'}}},
   {type:'response_item',payload:{type:'message',role:'assistant',channel:'analysis',content:[{type:'output_text',text:`Hidden <image name="Hidden" path="${file}"></image>`}]}},
  ].map(JSON.stringify).join('\n'));
  const reader=createDetailReader({root,codexHome:home});reader.project(snapshot);const detail=reader.session(sid);
  assert.equal(detail.items.length,5);assert.equal(detail.items[0].text,'Inspect this. ');assert.equal(detail.items[0].attachments[0].name,'[Image #1]');
  const attachment=detail.items[0].attachments[0];assert.equal(attachment.status,'available');assert.equal(reader.asset(attachment.id).file,file);assert.equal(reader.asset(attachment.id).type,'image/png');
  assert.equal(detail.items[1].tool_name,'inspect_frame');assert.equal(detail.items[1].call_id,'call-1');assert.equal(detail.items[1].status,'completed');assert.equal(detail.items[1].arguments.api_key,'[REDACTED]');
  assert.equal(detail.items[2].tool_name,'inspect_frame');assert.equal(detail.items[2].output.result,'observed');assert.equal(detail.items[2].tool_phase,'result');
  assert.equal(detail.items[3].arguments,'patch text');assert.equal(detail.items[4].status,'failed');assert.equal(detail.items[4].tool_name,'apply_patch');
  assert(!JSON.stringify(detail).includes('secret-key-value'));assert(!JSON.stringify(detail).includes('Hidden'));
  // A projection refresh may occur before the browser requests the attachment.
  reader.project({...snapshot,snapshot_id:'refresh'});assert.equal(reader.asset(attachment.id).file,file);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('session image attachments reject outside paths, symlinks, non-images, oversized files and sealed attempts',()=>{
 const {root,snapshot,sid}=fixture();const outside=fs.mkdtempSync(path.join(os.tmpdir(),'session-outside-'));try {
  const home=path.join(root,'codex'),dir=path.join(home,'sessions','2026','09','21');fs.mkdirSync(dir,{recursive:true});
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aV3sAAAAASUVORK5CYII=','base64');
  const external=path.join(outside,'external.png');fs.writeFileSync(external,image);fs.symlinkSync(external,path.join(root,'link.png'));
  fs.writeFileSync(path.join(root,'fake.png'),'this is not an image');fs.writeFileSync(path.join(root,'huge.png'),image);fs.truncateSync(path.join(root,'huge.png'),16*1024*1024+1);
  const sealed=path.join(root,'attempts','sealed-a','frame.png');fs.mkdirSync(path.dirname(sealed),{recursive:true});fs.writeFileSync(sealed,image);
  const db=new DatabaseSync(path.join(root,'state.sqlite'));db.exec('CREATE TABLE tasks(id TEXT,spec TEXT)');db.prepare('INSERT INTO tasks VALUES(?,?)').run('sealed',JSON.stringify({split:'holdout'}));db.prepare('INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?)').run('sealed-a','sealed',1790000000,1790000100,'{}','{}',null,0);db.close();
  const paths=[external,path.join(root,'link.png'),path.join(root,'fake.png'),path.join(root,'huge.png'),sealed];
  fs.writeFileSync(path.join(dir,`rollout-${sid}.jsonl`),JSON.stringify({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text:paths.map((file,i)=>`<image name="Frame ${i}" path="${file}"></image>`).join('\n')}]}}));
  const reader=createDetailReader({root,codexHome:home});reader.project({...snapshot,tasks:[...snapshot.tasks,{id:'sealed',kind:'evaluate'}]});const detail=reader.session(sid);
  assert.equal(detail.items[0].attachments.length,5);assert(detail.items[0].attachments.every(a=>a.status==='unavailable'&&!a.url));assert(!detail.items[0].text.includes(root));assert(!detail.items[0].text.includes(outside));
 }finally{fs.rmSync(root,{recursive:true,force:true});fs.rmSync(outside,{recursive:true,force:true});}
});
test('released conversation sessions show bounded public task receipts while native owner prompts stay excluded',()=>{
 const {root,snapshot}=fixture();try {
  const sid='bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',nativeSid='cccccccc-cccc-cccc-cccc-cccccccccccc';
  const db=new DatabaseSync(path.join(root,'state.sqlite'));db.exec('CREATE TABLE tasks(id TEXT,spec TEXT)');
  for(const [id,session,kind,spec] of [['side',sid,'conversation',{message_text:'Status? api_key=private-value',read_only_side:true}],['owner',nativeSid,'controller',{prompt:'PRIVATE OWNER PROMPT',message_text:'PRIVATE OWNER PROMPT'}]]){
   db.prepare('INSERT INTO tasks VALUES(?,?)').run(id,JSON.stringify(spec));
   db.prepare('INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?)').run(id+'-1',id,1790000000,1790000100,JSON.stringify({outcome:'completed',response:'Measured answer.',execution_model:{session_id:session,provider:'krill',model:'gpt-6-astra'}}),'{}',null,0);
  }db.close();
  const reader=createDetailReader({root,codexHome:path.join(root,'missing-home')});const out=reader.project({...snapshot,tasks:[...snapshot.tasks,{id:'side',kind:'conversation',state:'done'},{id:'owner',kind:'controller',state:'done'}]});
  const session=out.dashboard.sessions.find(s=>s.id===sid);assert.equal(session.transcript_available,true);assert.equal(session.transcript_source,'task_receipt');assert.equal(session.transcript_complete,false);
  const detail=reader.session(sid);assert.equal(detail.items.length,2);assert.deepEqual(detail.items.map(m=>m.role),['user','assistant']);assert(detail.items.every(m=>m.source==='task_receipt'));assert.equal(detail.items[1].text,'Measured answer.');assert(!JSON.stringify(detail).includes('private-value'));assert.match(detail.note,/不是完整/);
  assert.equal(reader.session(nativeSid).items.length,0);assert(!JSON.stringify(out).includes('PRIVATE OWNER PROMPT'));
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('a recovered cancelled usage receipt supplies a session card only with verified rollout binding',()=>{
 const {root,snapshot,sid}=fixture();try {
  const home=path.join(root,'codex'),dir=path.join(home,'sessions',new Date(1790000000000).toISOString().slice(0,10).replaceAll('-','/'));fs.mkdirSync(dir,{recursive:true});
  const result={outcome:'cancelled',usage:[{provider:'krill',model:'gpt-6-astra',session_id:sid,source:'not_observed',input_tokens:null,output_tokens:null,cached_input_tokens:null}]};
  const db=new DatabaseSync(path.join(root,'state.sqlite'));db.prepare('UPDATE attempts SET result=?,process=? WHERE id=?').run(JSON.stringify(result),JSON.stringify({session_id:sid,provider:'krill',model:'gpt-6-astra'}),'a');db.exec('UPDATE usage SET input_tokens=NULL,output_tokens=NULL,cached_input_tokens=NULL');db.close();
  const file=path.join(dir,`rollout-${sid}.jsonl`);fs.writeFileSync(file,[{timestamp:new Date(1790000001000).toISOString(),type:'session_meta',payload:{id:sid}},{timestamp:new Date(1790000050000).toISOString(),type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:100,output_tokens:20,cached_input_tokens:10}}}}].map(JSON.stringify).join('\n')+'\n');
  const out=createDetailReader({root,codexHome:home}).project({...snapshot,tasks:[{id:'t',kind:'controller',state:'cancelled'}]});
  assert.equal(out.dashboard.sessions.length,1);assert.equal(out.dashboard.sessions[0].id,sid);assert.equal(out.dashboard.sessions[0].input_tokens,100);assert.equal(out.dashboard.sessions[0].output_tokens,20);assert.equal(out.dashboard.sessions[0].status,'cancelled');
  const unbound=createDetailReader({root,codexHome:path.join(root,'missing-home')}).project({...snapshot,tasks:[{id:'t',kind:'controller',state:'cancelled'}]});assert.equal(unbound.dashboard.sessions.length,0);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
