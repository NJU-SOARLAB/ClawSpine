import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {gzipSync} from 'node:zlib';
import {createHash} from 'node:crypto';
import {createDetailReader, confined, redact} from './self-evolution-v2-details.mjs';
import {legacyCore} from './v2-legacy-core.mjs';
import {legacyCosts} from './v2-legacy-costs.mjs';
import {legacyCodexIndex, legacyCodexDetail, legacyMedia, legacyOversight} from './v2-legacy-aux.mjs';
import {legacyIntegrity, archivedIntegrity, referencedIntegrity} from './v2-legacy-integrity.mjs';
import {parseExpenseTrendQuery} from './expense-trends-query.mjs';
import {expenseTrendsCsv} from './expense-trends.mjs';
import {usageExport,usageCsv,accountingDocumentHtml} from './usage-export.mjs';
import {expensesExport,expensesCsv} from './expenses.mjs';
import {trendCsv} from './evolution-chart.mjs';
import {createControllerActions,controllerConversation,controllerLiveMessages,controllerConnected,controllerHeartbeat} from './controller-actions.mjs';
import {readLiveIntegrity,enqueueLiveCheck} from './live-integrity.mjs';
import {legacyResourceFacts} from './v2-resource-facts.mjs';
import {legacyMonitoring} from './v2-monitoring.mjs';
import {readDashboardChecks} from './dashboard-monitor.mjs';

export const V2_SCHEMA = 'self-evolution.v2';

export function uiSnapshot(snapshot,page='overview'){
 const overview=page==='overview',withTasks=overview||page==='workers';
 const value={...snapshot,dashboard:{report_delivery:snapshot.dashboard?.report_delivery,...(overview?{workers:(snapshot.dashboard?.workers||[]).map(w=>({id:w.id,task_id:w.task_id,kind:w.kind,state:w.state,started_at:w.started_at,ended_at:w.ended_at,job_id:w.job_id,scheduler_state:w.scheduler_state,scheduler_observed_at:w.scheduler_observed_at,model:w.model})),evaluations:(snapshot.dashboard?.evaluations||[]).slice(-20).map(e=>({created_at:e.created_at,valid:e.valid}))}:{})},
  events:overview?(snapshot.events||[]).slice(-20).map(e=>({type:e.type,at:e.at,task_id:e.task_id,detail:{target:e.detail?.target}})):[],
  tasks:withTasks?(snapshot.tasks||[]).map(t=>({id:t.id,kind:t.kind,state:t.state,updated_at:t.updated_at,target:t.target,scope:t.scope,candidate_id:t.candidate_id,blocked_reason:t.blocked_reason,failure:t.failure,spec:{target:t.spec?.target}})):[],results:[],comparisons:[],conversation:overview?{messages:(snapshot.conversation?.messages||[]).map(m=>({status:m.status,created_at:m.created_at,updated_at:m.updated_at}))}:undefined,search:undefined};
 // Original component contracts stay intact; raw ledger duplication is export-only.
 if(!['metrics','evolution'].includes(page))value.evolution={...value.evolution,points:[],groups:[],cohorts:[]};
 if(!['workers','expenses','overview'].includes(page))value.workers=[];
 if(!['demos','evolution'].includes(page))value.demos=[];
 if(!['metrics','evolution','development'].includes(page)){
  value.suite_metrics=[];value.candidates=(value.candidates||[]).map(c=>({candidate_id:c.candidate_id,decision:c.decision,target:c.target,scope:c.scope}));
  value.development={...value.development,groups:[],in_progress:[]};
 }
 if(!['usage','expenses'].includes(page))value.usage={...value.usage,by_agent_model:[],by_billing_account:[],session_checkpoints:[],by_model_provider:[],by_model:[],by_role:[]};
 return value;
}

/** A v2 marker selects a read-only projection consumer, never the legacy collector. */
export function findV2Root(env = process.env) {
  if (!env.RUN_ROOT?.trim()) return null;
  const root = fs.realpathSync(path.resolve(env.RUN_ROOT));
  const marker = path.join(root, 'evolution.json');
  if (!fs.existsSync(marker)) return null;
  const config = JSON.parse(fs.readFileSync(marker, 'utf8'));
  if (config?.schema !== V2_SCHEMA) throw new Error('Unsupported RUN_ROOT/evolution.json schema');
  return root;
}

export function readV2Projection(root) {
  const snapshot = JSON.parse(fs.readFileSync(path.join(root, 'reports/evolution.json'), 'utf8'));
  if (snapshot?.schema !== V2_SCHEMA) throw new Error('Unsupported evolution projection schema');
  return snapshot;
}

function send(req, res, status, value, type = 'application/json; charset=utf-8') {
  let body = Buffer.isBuffer(value) ? value : typeof value === 'string' ? value : JSON.stringify(value);
  if(status===200&&req.method==='GET'&&!type.startsWith('video/')){
    const etag='"'+createHash('sha256').update(body).digest('hex').slice(0,24)+'"';res.setHeader('ETag',etag);res.setHeader('Cache-Control','private, no-cache');
    if(req.headers['if-none-match']===etag){res.writeHead(304);res.end();return;}
    if(/\bgzip\b/.test(req.headers['accept-encoding']||'')&&Buffer.byteLength(body)>2048){body=gzipSync(body);res.setHeader('Content-Encoding','gzip');res.setHeader('Vary','Accept-Encoding');}
  }
  res.writeHead(status, {'Content-Type': type});
  res.end(req.method === 'HEAD' ? undefined : body);
}

/** Read-only projection and revision-matched fact views; no subprocess, model call, or writes. */
export function createV2Handler({root, packageRoot, listeners = [{bind_ip: '0.0.0.0', port: 8895}], readOnly = false}) {
  const details = createDetailReader({root, packageRoot});
  let dashboardRelease=null;try{const release=JSON.parse(fs.readFileSync(path.join(packageRoot,'dist/release.json'),'utf8'));dashboardRelease={schema:release.schema,release_id:release.release_id};}catch{}
  const actions=createControllerActions({root,packageRoot});
  const integrityView=raw=>{const value=readLiveIntegrity(root,raw);return readOnly?{...value,manual_check:{...value.manual_check,enabled:false,periodic:false},presentation:{...value.presentation,mode:'archive',read_only:true,note:'已结束运行的原始检测证据；此历史站点不提交检测或恢复任务。'}}:value;};
  let lastKey, lastContext;
  function context(){
    const raw=details.project(readV2Projection(root));
    if(!fs.existsSync(path.join(root,'evolution.json')) || !raw.dashboard)return {raw,snapshot:raw};
    raw.observed_at=fs.statSync(path.join(root,'reports/evolution.json')).mtime.toISOString();
    raw.controller_health={connected:controllerConnected(root),...controllerHeartbeat(root)};
    if(raw.dashboard.status!=='ready' && lastContext)return {...lastContext,projectionPending:true};
    const cacheKey=raw.snapshot_id+':'+raw.dashboard?.detail_revision+':'+(raw.dashboard?.media||[]).map(m=>m.id).join(',')+':'+(raw.dashboard?.infrastructure_operations?.updated_at||'');
    if(cacheKey===lastKey){lastContext.snapshot.observed_at=raw.observed_at;lastContext.snapshot.controller_health=raw.controller_health;lastContext.snapshot.operations.updated_at=raw.observed_at;lastContext.raw=raw;lastContext.snapshot.integrity=integrityView(raw);lastContext.snapshot.dashboard_checks=readDashboardChecks(process.env.DASHBOARD_MONITOR_OUTPUT||path.join(root,'reports/dashboard-health'));return lastContext;}
    const config=JSON.parse(fs.readFileSync(path.join(root,'evolution.json'),'utf8'));
    const core=legacyCore(raw,config),resourceFacts=legacyResourceFacts(raw);
    const costs=legacyCosts({...raw,...resourceFacts,run:{...raw.run,...core.run}},config);
    const media=legacyMedia(raw), index=legacyCodexIndex(raw);
    const snapshot={...raw,...core,...resourceFacts,...media,usage:costs.usage,expenses:costs.expenses,
      connection_facts:{tasks:(raw.tasks||[]).length,workers:(raw.dashboard.workers||[]).length,media:(raw.dashboard.media||[]).length,task_instructions:(media.demos||[]).filter(d=>d.instruction||d.task_instruction||d.original_task).length},
      dashboard_checks:readDashboardChecks(process.env.DASHBOARD_MONITOR_OUTPUT||path.join(root,'reports/dashboard-health')),
      fact_revision:raw.snapshot_id,view_revision:raw.dashboard.detail_revision,
      current_reports:raw.dashboard.reports,controller_schema:raw.schema,integrity:integrityView(raw),
      run:{...core.run,monitoring:{...core.run.monitoring,...legacyMonitoring(raw,index,core.execution.stage_id)}},
      sync:{...core.sync,note:raw.dashboard.report_sync?.note}};
    snapshot.usage.codex_sessions=index.sessions.length;
    snapshot.usage.provider_requests=snapshot.usage.calls_coverage===1?snapshot.usage.actual_calls_known:null;
    lastKey=cacheKey;return lastContext={raw,snapshot,costs};
  }
  return async(req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; media-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    let url;
    try { url = new URL(req.url, 'http://local'); }
    catch { return send(req, res, 400, {error: 'Invalid URL'}); }
    if(readOnly&&!['GET','HEAD'].includes(req.method)){res.setHeader('Allow','GET, HEAD');return send(req,res,405,{error:'Historical run is read-only'});}
    if(url.pathname==='/api/integrity/check'&&req.method==='POST'){
      if(req.headers['x-oversight-token']!==actions.csrf)return send(req,res,403,{error:'页面令牌过期，请刷新后重试'});
      try{
        let body='';for await(const part of req){body+=part;if(body.length>4096)return send(req,res,413,{error:'请求过长'});}
        const request=JSON.parse(body),{raw}=context();
        return send(req,res,202,await enqueueLiveCheck(root,{algorithm:request.algorithm||'quick',snapshot:raw}));
      }catch(error){return send(req,res,error.status||503,{error:error.message,...(error.diagnostic?{diagnostic:error.diagnostic}:{})});}
    }
    if(await actions.handle(req,res,url))return;
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.setHeader('Allow', 'GET, HEAD');
      return send(req, res, 405, {error: 'Unsupported action'});
    }
    if (url.pathname === '/favicon.ico') return send(req, res, 204, '');
    if(url.pathname==='/lineage-reviews.json')return send(req,res,200,{schema:'navigation.version-review.v1',authored_by:'Codex',entries:{},note:'Current candidate hypotheses and comparisons come from controller facts, without an additional review gate.'});
    if (['/api/snapshot', '/api/export.json', '/api/controller.json', '/api/health'].includes(url.pathname)) {
      try {
        const ctx=context(),snapshot=ctx.snapshot;
        if (snapshot.snapshot_id) res.setHeader('X-Snapshot-Id', snapshot.snapshot_id);
        return send(req, res, 200, url.pathname === '/api/health' ? {
          status:ctx.projectionPending?'stale':(!['finished','stopped','completed','cancelled'].includes(ctx.raw.run?.status)?(!controllerConnected(root)?'controller_offline':controllerHeartbeat(root).age_seconds>60?'stale':'healthy'):'healthy'),
          controller_heartbeat:controllerHeartbeat(root),
          projection_pending:!!ctx.projectionPending,controller_connected:controllerConnected(root),fact_revision:ctx.raw.snapshot_id,view_revision:snapshot.view_revision,
          dashboard_release:dashboardRelease,
          schema: V2_SCHEMA, read_only: readOnly,archive_only:readOnly,experiment_data_read_only:true,
          interactive_routes:readOnly?[]:['/api/oversight/messages','/api/oversight/control','/api/integrity/check','/api/resource-policy'],
          authentication: 'none', source_allowlist: false, listeners,
          snapshot_id: snapshot.snapshot_id, generated_at: snapshot.generated_at,
          projection_source: 'reports/evolution.json', background_model_calls: false,
        } : url.pathname==='/api/controller.json'?ctx.raw:
          url.pathname==='/api/snapshot'&&url.searchParams.get('view')==='ui'?uiSnapshot(snapshot,url.searchParams.get('page')):snapshot);
      } catch {
        // Do not infer success or fall back to a stale legacy projection.
        return send(req, res, 503, {status: 'unavailable', schema: V2_SCHEMA,
          error: 'Evolution projection unavailable; controller must publish reports/evolution.json'});
      }
    }
    if(url.pathname.startsWith('/api/') || url.pathname.startsWith('/docs/')){
      try{
        const {raw,snapshot,costs}=context();
        res.setHeader('X-Snapshot-Id',snapshot.snapshot_id || '');
        if(url.pathname==='/api/dashboard-checks')return send(req,res,200,readDashboardChecks(process.env.DASHBOARD_MONITOR_OUTPUT||path.join(root,'reports/dashboard-health')));
        if(url.pathname==='/api/resource-policy')return send(req,res,200,{...(raw.resource_policy||{max_gpus:raw.run?.limits?.max_gpus??null,status:'unavailable',editable:false}),csrf_token:readOnly?undefined:actions.csrf,editable:!readOnly&&raw.resource_policy?.editable===true});
        if(url.pathname==='/api/codex')return send(req,res,200,legacyCodexIndex(raw));
        if(url.pathname==='/api/oversight'){
          const conversation=controllerConversation({...raw,integrity:snapshot.integrity},actions.csrf,controllerConnected(root));
          if(!readOnly&&conversation.service_connected&&raw.native_controller?.active_turn_task_id){
            const live=controllerLiveMessages(raw,details.session(raw.native_controller.current_session_id));
            conversation.messages.push(...live);
          }
          return send(req,res,200,readOnly?{...conversation,csrf_token:undefined,mode:'archive',read_only:true,service_connected:false,status:'archived',archive_note:'保留此运行已记录的对话；历史站点不发送消息。'}:conversation);
        }
        if(url.pathname==='/api/development')return send(req,res,200,snapshot.development);
        if(url.pathname==='/api/integrity'&&url.searchParams.get('run')==='reference')return send(req,res,200,referencedIntegrity(typeof raw.experiment_phase?.integrity_reference==='string'?{root:raw.experiment_phase.integrity_reference}:raw.experiment_phase?.integrity_reference,raw.run?.id));
        if(url.pathname==='/api/integrity')return send(req,res,200,url.searchParams.get('run')==='archive'?
          archivedIntegrity(process.env.DASHBOARD_ARCHIVE_ROOT||'/home/user/develop/ClawSpineVLN72h/navigation-20260917T183002Z'):{...integrityView(raw),csrf_token:readOnly?undefined:actions.csrf});
        if(url.pathname==='/api/lineage.json')return send(req,res,200,{snapshot_id:snapshot.snapshot_id,
          ...(snapshot.evolution?.lineage||{nodes:snapshot.candidates||[],edges:(snapshot.candidates||[]).filter(c=>c.parent_candidate_id).map(c=>({from:c.parent_candidate_id,to:c.candidate_id,kind:'declared_parent'}))}),
          incumbent:snapshot.evolution?.incumbent,incumbent_basis:snapshot.evolution?.incumbent_basis,
          adopted_count:snapshot.evolution?.adopted_count,comparisons:raw.comparisons||[]});
        if(url.pathname==='/api/evolution-trends.json')return send(req,res,200,{snapshot_id:snapshot.snapshot_id,...snapshot.evolution});
        if(url.pathname==='/api/evolution-trends.csv')return send(req,res,200,trendCsv(snapshot.evolution),'text/csv; charset=utf-8');
        if(['/api/expense-trends.json','/api/expense-trends.csv'].includes(url.pathname)){
          const query=parseExpenseTrendQuery(url.searchParams,snapshot),trends=costs.expenseTrends(query);
          return send(req,res,200,url.pathname.endsWith('.csv')?expenseTrendsCsv(trends):trends,url.pathname.endsWith('.csv')?'text/csv; charset=utf-8':'application/json; charset=utf-8');
        }
        if(url.pathname==='/api/expenses.json')return send(req,res,200,expensesExport(snapshot));
        if(url.pathname==='/api/expenses.csv')return send(req,res,200,expensesCsv(snapshot),'text/csv; charset=utf-8');
        if(url.pathname==='/api/usage.json')return send(req,res,200,usageExport(snapshot));
        if(url.pathname==='/api/usage.csv')return send(req,res,200,usageCsv(snapshot),'text/csv; charset=utf-8');
        if(url.pathname==='/api/export.csv'){
          const keys=['candidate_id','model','suite','split','planned','valid','successes','success_rate','spl','ne','ndtw'];
          const quote=x=>'"'+String(x??'').replaceAll('"','""')+'"';
          return send(req,res,200,[keys.join(','),...(snapshot.suite_metrics||[]).map(r=>keys.map(k=>quote(r[k])).join(','))].join('\n'),'text/csv; charset=utf-8');
        }
        const docPaths={'/docs/token-cost-accounting':'docs/token_cost_accounting_2026_9_18.md','/docs/token-cost-accounting.md':'docs/token_cost_accounting_2026_9_18.md','/docs/dashboard-guide':'docs/self-evolution/dashboard-restoration-20260922.md'};
        if(docPaths[url.pathname]){const text=fs.readFileSync(path.resolve(packageRoot,'../..',docPaths[url.pathname]),'utf8');return send(req,res,200,url.pathname==='/docs/token-cost-accounting'?accountingDocumentHtml(text):text,url.pathname==='/docs/token-cost-accounting'?'text/html; charset=utf-8':'text/plain; charset=utf-8');}
        if(['/docs/oversight-task','/docs/oversight-prompt'].includes(url.pathname)){
          const file=confined(root,path.join(root,'launch-support/controller-worker-handoff.md'));
          return send(req,res,file?200:404,file?redact(fs.readFileSync(file,'utf8')):'当前任务说明尚未发布','text/plain; charset=utf-8');
        }
      }catch(error){return send(req,res,error.status||503,{error:error.status?error.message:'Original dashboard fact adapter unavailable'});}
    }
    if (url.pathname.startsWith('/api/codex/') || url.pathname.startsWith('/api/media/') || url.pathname.startsWith('/api/reports/')) {
      try {
        details.project(readV2Projection(root));
        const id = url.pathname.split('/').pop();
        if (url.pathname.startsWith('/api/codex/')) {
          const session = details.session(id,{before:url.searchParams.has('before')?Number(url.searchParams.get('before')):undefined});
          return send(req,res,session?200:404,legacyCodexDetail(session) || {error:'Unknown current-run session'});
        }
        const asset = details.asset(id);
        if (!asset || !confined(asset.root || root,asset.file)) return send(req,res,404,{error:'Unknown current-run asset'});
        const report=url.pathname.startsWith('/api/reports/');
        if (report !== asset.type.startsWith('text/')) return send(req,res,404,{error:'Not found'});
        const size=fs.statSync(asset.file).size;
        if (report) return send(req,res,200,redact(fs.readFileSync(asset.file,'utf8')),asset.type);
        let start=0,end=size-1,status=200;
        if (req.headers.range) {
          const match=/^bytes=(\d+)-(\d*)$/.exec(req.headers.range);
          if (!match) return send(req,res,416,{error:'Invalid range'});
          start=Number(match[1]);end=match[2]?Math.min(Number(match[2]),end):end;
          if(start>end || start>=size)return send(req,res,416,{error:'Range unavailable'});
          status=206;res.setHeader('Content-Range',`bytes ${start}-${end}/${size}`);
        }
        res.writeHead(status,{'Content-Type':asset.type,'Content-Length':end-start+1,'Accept-Ranges':'bytes'});
        if(req.method==='HEAD')return res.end();
        const stream=fs.createReadStream(asset.file,{start,end});stream.on('error',()=>res.destroy());stream.pipe(res);return;
      } catch {return send(req,res,503,{error:'Current-run details temporarily unavailable'});}
    }
    const assets = {'/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'],
      '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/app.css': ['app.css', 'text/css; charset=utf-8']};
    if (assets[url.pathname]) {
      const [name, type] = assets[url.pathname];
      try { return send(req, res, 200, fs.readFileSync(path.join(packageRoot, 'dist', name)), type); }
      catch { return send(req, res, 503, {error: 'Dashboard assets unavailable; run npm run build'}); }
    }
    return send(req, res, 404, {error: 'Not found'});
  };
}

export async function startV2Dashboard({root, packageRoot, port = 8895, host = '0.0.0.0', readOnly = process.env.SELF_EVOLUTION_V2_READ_ONLY === '1'}) {
  const server = http.createServer(createV2Handler({root, packageRoot, listeners: [{bind_ip: host, port}],readOnly}));
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  console.log(JSON.stringify({event: 'dashboard_listening', schema: V2_SCHEMA, bind_ip: host, port: server.address().port, read_only: readOnly}));
  return server;
}
