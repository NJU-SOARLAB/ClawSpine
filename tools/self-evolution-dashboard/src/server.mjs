import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {findV2Root, startV2Dashboard} from './self-evolution-v2-server.mjs';

const packageRoot=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const v2Root=findV2Root();
if(v2Root){
  const port=Number(process.env.DASHBOARD_PORT||8895);
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Invalid DASHBOARD_PORT');
  const server=await startV2Dashboard({root:v2Root,packageRoot,port});
  for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>server.close(()=>process.exit(0)));
}else{
// Archived runs retain their existing reader. These modules are never loaded in v2.
const {requireRunRoot}=await import('./run-root.mjs');
const {trendCsv}=await import('./evolution-chart.mjs');
const {closeoutCsv}=await import('./blocker-closeout.mjs');
const {default:http}=await import('node:http');
const {legacyArchiveOnly,createArchiveReader,archivedOversight,readJsonFile:readJson}=await import('./self-evolution-v2-archive.mjs');
const archiveOnly=legacyArchiveOnly();
const {isIP}=await import('node:net');
const {readCodexIndex,readCodexSession}=await import('./codex-projection.mjs');
const {collectorHealth}=await import('./health.mjs');
const {expensesExport,expensesCsv}=await import('./expenses.mjs');
const {expenseTrendsCsv}=await import('./expense-trends.mjs');
const {parseExpenseTrendQuery}=await import('./expense-trends-query.mjs');
const {usageExport,usageCsv,accountingDocumentHtml}=await import('./usage-export.mjs');
const root=requireRunRoot();
const config=readJson(path.join(packageRoot,'config.json'),{listeners:[{bind_ip:'0.0.0.0',port:8895}]});
if(process.env.DASHBOARD_PORT){
  const port=Number(process.env.DASHBOARD_PORT);
  if(!Number.isInteger(port)||port<1||port>65535)throw new Error('Invalid DASHBOARD_PORT');
  config.listeners=[{bind_ip:'0.0.0.0',port}];
}
if(!config?.listeners?.length)throw new Error('At least one IPv4 listener required');
let collector,oversightApi=null,lastError=null,lastLoggedError=null,lastErrorLog=0;
if(archiveOnly){
  collector=createArchiveReader(root);
}else{
  const {Collector,atomicJson}=await import('./collector.mjs');
  const {createHash}=await import('node:crypto');
  const {IntegrityScheduler}=await import('./integrity-scheduler.mjs');
  const {createOversightApi}=await import('./oversight-api.mjs');
  collector=new Collector(root,{dashboardConfig:config});
  collector.collect();
  atomicJson(path.join(root,'dashboard/state/runtime-source.json'),{pid:process.pid,started_at:new Date().toISOString(),source_sha256:Object.fromEntries(['server.mjs','collector.mjs','projection.mjs','evolution-sources.mjs','evolution-projection.mjs','integrated-benchmark.mjs','benchmark-history.mjs'].map(name=>[name,createHash('sha256').update(fs.readFileSync(path.join(packageRoot,'src',name))).digest('hex')]))});
  const integrityScheduler=new IntegrityScheduler(collector.integrity);
  setInterval(()=>integrityScheduler.tick().catch(()=>console.error('integrity_scheduler_unavailable')),30000).unref();
  oversightApi=createOversightApi(root);
  setInterval(()=>{try{collector.collect();lastError=null;lastLoggedError=null;}catch(e){lastError=String(e.message).slice(0,300);if(lastError!==lastLoggedError||Date.now()-lastErrorLog>=300000){console.error(JSON.stringify({at:new Date().toISOString(),kind:'collector_error',error:lastError}));lastLoggedError=lastError;lastErrorLog=Date.now();}}},30000).unref();
}
const mime={'.json':'application/json; charset=utf-8','.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.svg':'image/svg+xml','.mp4':'video/mp4','.webm':'video/webm'};
function send(res,status,body,type='application/json; charset=utf-8'){res.writeHead(status,{'Content-Type':type});res.end(typeof body==='string'||Buffer.isBuffer(body)?body:JSON.stringify(body));}
function file(res,req,f,type){const s=fs.statSync(f);if(req.headers.range){const m=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);if(!m)return send(res,416,'Invalid range');let start=m[1]?Number(m[1]):Math.max(0,s.size-Number(m[2])),end=m[1]?(m[2]?Number(m[2]):s.size-1):s.size-1;if(start>end||start>=s.size||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)){res.setHeader('Content-Range',`bytes */${s.size}`);return send(res,416,'Invalid range');}end=Math.min(end,s.size-1);res.writeHead(206,{'Content-Type':type,'Content-Length':end-start+1,'Content-Range':`bytes ${start}-${end}/${s.size}`,'Accept-Ranges':'bytes'});if(req.method==='HEAD')return res.end();return fs.createReadStream(f,{start,end}).pipe(res);}res.writeHead(200,{'Content-Type':type,'Content-Length':s.size,'Accept-Ranges':'bytes'});if(req.method==='HEAD')return res.end();fs.createReadStream(f).pipe(res);}
const servers=[];
const listenerStates=new Map();
for(const listener of config.listeners){
  const [a,b]=listener.bind_ip.split('.').map(Number);
  if(isIP(listener.bind_ip)!==4||!(listener.bind_ip==='0.0.0.0'||a===10||a===172&&b>=16&&b<=31||a===192&&b===168||a===100&&b>=64&&b<=127)||!Number.isInteger(listener.port)||listener.port<1||listener.port>65535)throw new Error('Invalid listener');
  const server=http.createServer(async(req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');res.setHeader('X-Frame-Options','DENY');res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    let url;try{url=new URL(req.url,'http://local');}catch{return send(res,400,{error:'Invalid URL'});}
    if(oversightApi&&await oversightApi(req,res,url))return;
    if(!['GET','HEAD'].includes(req.method)){res.setHeader('Allow','GET, HEAD');return send(res,405,{error:'Read-only endpoint'});}
    if(archiveOnly){
      if(url.pathname==='/api/oversight')return send(res,200,archivedOversight(root));
      try{collector.refresh();}catch{return send(res,503,{error:'Archived report snapshot unavailable; no collector was started'});}
    }
    const oversightDocs={'/docs/oversight-task':'TASK.md','/docs/oversight-prompt':'PROMPT.md'};
    if(oversightDocs[url.pathname])return send(res,200,fs.readFileSync(path.join(root,'control/oversight',oversightDocs[url.pathname]),'utf8'),'text/plain; charset=utf-8');
    if(url.pathname==='/favicon.ico'){res.writeHead(204);return res.end();}
    if(url.pathname==='/api/integrity')return send(res,200,collector.snapshot.integrity);
    if(url.pathname==='/api/health')return send(res,200,{...(archiveOnly?{status:'healthy',snapshot_id:collector.snapshot.snapshot_id,facts_updated_at:collector.snapshot.generated_at,collector_last_ok:null,collector_age_seconds:null,stale:false,background_model_calls:false}:collectorHealth(collector,lastError)),listeners:config.listeners.map(x=>({bind_ip:x.bind_ip,port:x.port,...listenerStates.get(x.bind_ip)})),authentication:'none',source_allowlist:false,read_only:archiveOnly,archive_only:archiveOnly,interactive_routes:archiveOnly?[]:['/api/oversight/messages','/api/oversight/control'],experiment_data_read_only:true});
    if(['/api/snapshot','/api/export.json','/api/export.csv','/api/usage.json','/api/usage.csv','/api/expenses.json','/api/expenses.csv'].includes(url.pathname))res.setHeader('X-Snapshot-Id',collector.snapshot.snapshot_id);
    if(url.pathname==='/api/blocker-closeout.csv'){res.setHeader('X-Snapshot-Id',collector.snapshot.snapshot_id);return send(res,200,closeoutCsv(collector.snapshot.baseline_family?.closeout),'text/csv; charset=utf-8');}
    if(['/api/evolution-trends.json','/api/evolution-trends.csv'].includes(url.pathname)){res.setHeader('X-Snapshot-Id',collector.snapshot.snapshot_id);const e=collector.snapshot.evolution;return url.pathname.endsWith('.csv')?send(res,200,trendCsv(e),'text/csv; charset=utf-8'):send(res,200,{snapshot_id:collector.snapshot.snapshot_id,...e});}
    if(url.pathname==='/api/lineage.json'){const s=collector.snapshot,e=s.evolution;res.setHeader('X-Snapshot-Id',s.snapshot_id);return send(res,200,{snapshot_id:s.snapshot_id,...e?.lineage,incumbent:e?.incumbent,incumbent_basis:e?.incumbent_basis,adopted_count:e?.adopted_count,legacy_candidate_ids:(s.candidates||[]).filter(c=>!c.modern).map(c=>c.candidate_id)});}
    if(url.pathname==='/api/snapshot'||url.pathname==='/api/export.json')return send(res,200,collector.snapshot);
    if(['/api/expense-trends.json','/api/expense-trends.csv'].includes(url.pathname)){
      try{
        const query=parseExpenseTrendQuery(url.searchParams,collector.snapshot),trends=collector.trendStore.query(query);
        res.setHeader('X-Snapshot-Id',trends.pin.snapshot_id);
        res.setHeader('X-Expense-Trends-Version',trends.schema_version);
        if(url.pathname.endsWith('.csv')){res.setHeader('Content-Disposition','attachment; filename="navigation-expense-trends.csv"');return send(res,200,expenseTrendsCsv(trends),'text/csv; charset=utf-8');}
        return send(res,200,trends);
      }catch(error){return send(res,error.status||503,{error:error.status?error.message:'Chart projection unavailable',snapshot_id:collector.snapshot.snapshot_id});}
    }
    if(url.pathname==='/api/expenses.json')return send(res,200,expensesExport(collector.snapshot));
    if(url.pathname==='/api/expenses.csv'){res.setHeader('Content-Disposition','attachment; filename="navigation-expenses.csv"');return send(res,200,expensesCsv(collector.snapshot),'text/csv; charset=utf-8');}
    if(url.pathname==='/api/usage.json')return send(res,200,usageExport(collector.snapshot));
    if(url.pathname==='/api/usage.csv'){res.setHeader('Content-Disposition','attachment; filename="navigation-usage-pricing.csv"');return send(res,200,usageCsv(collector.snapshot),'text/csv; charset=utf-8');}
    if(url.pathname==='/docs/dashboard-guide'){return send(res,200,fs.readFileSync(path.join(root,'reports/dashboard-guide.md'),'utf8'),'text/plain; charset=utf-8');}
    if(['/docs/token-cost-accounting','/docs/token-cost-accounting.md'].includes(url.pathname)){
      const doc=path.join(root,'src/ClawSpine/docs/token_cost_accounting_2026_9_18.md');
      if(!fs.existsSync(doc))return send(res,404,{error:'Accounting document unavailable'});
      const markdown=fs.readFileSync(doc,'utf8');return send(res,200,url.pathname.endsWith('.md')?markdown:accountingDocumentHtml(markdown),url.pathname.endsWith('.md')?'text/markdown; charset=utf-8':'text/html; charset=utf-8');
    }
    if(url.pathname==='/api/development')return send(res,200,collector.snapshot?.development??{status:'awaiting_snapshot'});
    if(url.pathname==='/api/codex')return send(res,200,readCodexIndex(root,{revealed:collector.snapshot?.progress?.holdout?.revealed===true,accounting:collector.snapshot?.usage||(archiveOnly?{}:null)}));
    if(url.pathname.startsWith('/api/codex/')){const value=readCodexSession(root,url.pathname.slice('/api/codex/'.length),{revealed:collector.snapshot?.progress?.holdout?.revealed===true,accounting:collector.snapshot?.usage||(archiveOnly?{}:null)});return value?send(res,200,value):send(res,404,{error:'Unknown published review'});}
    if(url.pathname==='/api/export.csv'){
      const rows=collector.snapshot.suite_metrics.map(r=>({snapshot_id:collector.snapshot.snapshot_id,...r})),keys=['snapshot_id','model','candidate_id','suite','split','baseline_candidate_id','condition_id','claim_scope','official_equivalence','condition_conflict','unbound_condition_attempts','planned','admitted','completed','valid','successes','success_rate','coverage','spl','ne','ndtw','baseline_delta_pp'];const escape=v=>'"'+String(v??'').replaceAll('"','""')+'"';res.setHeader('Content-Disposition','attachment; filename="navigation-metrics.csv"');return send(res,200,[keys.map(escape).join(','),...rows.map(r=>keys.map(k=>escape(r[k])).join(','))].join('\n'),'text/csv; charset=utf-8');}
    if(url.pathname.startsWith('/media/')){
      const id=url.pathname.slice(7);if(!/^[a-zA-Z0-9_-]{1,100}$/.test(id))return send(res,404,{error:'Unknown media'});
      const visible=collector.snapshot.demos.find(d=>d.media_id===id);if(!visible)return send(res,404,{error:'Unknown media'});
      const manifest=readJson(path.join(root,'results/media/manifest.json'),[]),item=(Array.isArray(manifest)?manifest:manifest.media||[]).find(m=>m.media_id===id);if(!item||!['.mp4','.webm'].includes(path.extname(item.file||'')))return send(res,404,{error:'Unknown media'});
      try{const dir=fs.realpathSync(path.join(root,'results/media')),target=fs.realpathSync(path.resolve(dir,item.file));if(!target.startsWith(dir+path.sep))return send(res,404,{error:'Unknown media'});return file(res,req,target,mime[path.extname(target)]);}catch{return send(res,404,{error:'Media unavailable'});}
    }
    const files={'/':'index.html','/index.html':'index.html','/app.js':'app.js','/app.css':'app.css','/lineage-reviews.json':'lineage-reviews.json'};
    if(files[url.pathname]){const f=path.join(packageRoot,'dist',files[url.pathname]);if(fs.existsSync(f))return file(res,req,f,mime[path.extname(f)]);}
    return send(res,404,{error:'Not found'});
  });
  server.requestTimeout=15000;server.headersTimeout=10000;server.keepAliveTimeout=5000;
  const listen=()=>server.listen(listener.port,listener.bind_ip,()=>{listenerStates.set(listener.bind_ip,{status:'listening'});console.log(JSON.stringify({at:new Date().toISOString(),event:'dashboard_listening',bind_ip:listener.bind_ip,port:listener.port}));});
  server.on('error',error=>{listenerStates.set(listener.bind_ip,{status:'unavailable',error:error.code});console.error(JSON.stringify({event:'dashboard_listener_unavailable',bind_ip:listener.bind_ip,error:error.code,retry_seconds:60}));setTimeout(listen,60000).unref();});
  listen();
  servers.push(server);
}
for(const sig of ['SIGTERM','SIGINT'])process.on(sig,()=>{for(const server of servers)server.close();collector.close();process.exit(0);});

}
