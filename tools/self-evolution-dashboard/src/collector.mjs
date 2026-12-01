import {EvolutionSources} from './evolution-sources.mjs';
import {syncCodexRoute,ingestCodexResponseProvenance} from './codex-integrity-route.mjs';
import {readOperations} from './operations-reader.mjs';
import {IntegrityGuard} from './integrity.mjs';
import fs from 'node:fs';
import {readClarityFacts} from './clarity-facts.mjs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {createHash} from 'node:crypto';
import {parseInstant} from './time.mjs';
import { project } from './projection.mjs';
import { buildDevelopmentSnapshot } from './development.mjs';
import { buildResourceFacts } from './resources.mjs';
import { buildUsageFacts } from './usage-sources.mjs';
import { buildProviderUsageFacts } from './provider-usage-facts.mjs';
import { readPresentationRun } from './run-presentation.mjs';
import {ExpenseTrendStore} from './expense-trends-store.mjs';
import {bindExpenseChartRows} from './expense-trends-input.mjs';

export function atomicJson(file,data){fs.mkdirSync(path.dirname(file),{recursive:true});const tmp=file+'.tmp-'+process.pid;fs.writeFileSync(tmp,JSON.stringify(data,null,2)+'\n',{mode:0o600});fs.renameSync(tmp,file);}
export function readJson(file,fallback){try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return fallback;}}
export class Collector {
  constructor(root,options={}){this.root=root;this.presentationOptions=options;const state=path.join(root,'dashboard/state');fs.mkdirSync(state,{recursive:true});this.db=new DatabaseSync(path.join(state,'index.sqlite'));this.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS events(event_id TEXT PRIMARY KEY, source_id TEXT, source_seq INTEGER, body TEXT NOT NULL); CREATE UNIQUE INDEX IF NOT EXISTS source_sequence ON events(source_id,source_seq); CREATE TABLE IF NOT EXISTS offsets(file TEXT PRIMARY KEY, offset INTEGER NOT NULL, identity TEXT); CREATE TABLE IF NOT EXISTS ingest_issues(file TEXT PRIMARY KEY, identity TEXT, examples TEXT, count INTEGER);');this.integrity=new IntegrityGuard(this.db,readJson(path.join(root,'dashboard/integrity.config.json'),JSON.parse(fs.readFileSync(new URL('../integrity.config.json',import.meta.url),'utf8'))));this.trendStore=new ExpenseTrendStore(path.join(state,'expense-trend-anchors.json'));this.errors=[];this.snapshot=readJson(path.join(root,'reports/report_snapshot.json'),null);this.lastOk=null;this.development=readJson(path.join(root,'reports/development_snapshot.json'),null);}
  files(){const dir=path.join(this.root,'results/events');fs.mkdirSync(dir,{recursive:true});return fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isFile()&&e.name.endsWith('.jsonl')).map(e=>path.join(dir,e.name)).sort();}
  ingest(){
    let added=0;this.errors=[];const files=this.files();
    const digest=buffer=>createHash('sha256').update(buffer).digest('hex');
    for(const file of files){
      const stat=fs.statSync(file),identity=String(stat.ino);
      const prev=this.db.prepare('SELECT * FROM offsets WHERE file=?').get(file);
      let offset=prev&&prev.identity===identity&&prev.offset<=stat.size?prev.offset:0;
      const saved=this.db.prepare('SELECT * FROM ingest_issues WHERE file=?').get(file);
      let issues=saved&&saved.identity===identity?JSON.parse(saved.examples):[],count=saved?.count||0;
      // Keep bounded evidence for skipped lines until the bytes are actually
      // repaired or the ledger is rotated. Append-only growth cannot clear it.
      let repaired=!!saved&&(saved.identity!==identity||prev?.offset>stat.size);
      if(saved&&!repaired){
        const fd=fs.openSync(file,'r');
        try{for(const issue of issues){const b=Buffer.alloc(issue.length);const length=fs.readSync(fd,b,0,b.length,issue.offset);if(length!==b.length||digest(b)!==issue.digest){repaired=true;break;}}}finally{fs.closeSync(fd);}
      }
      if(repaired){offset=0;issues=[];count=0;this.db.prepare('DELETE FROM ingest_issues WHERE file=?').run(file);}
      const limit=32*1024*1024,buffer=Buffer.alloc(Math.min(stat.size-offset,limit)),fd=fs.openSync(file,'r');
      try{fs.readSync(fd,buffer,0,buffer.length,offset);}finally{fs.closeSync(fd);}
      const end=buffer.lastIndexOf(10);
      if(end<0){if(buffer.length===limit)this.errors.push({file:path.basename(file),error:'single incomplete event exceeds 32MiB'});continue;}
      this.db.exec('BEGIN');
      try{
        let start=0;
        while(start<=end){
          const stop=buffer.indexOf(10,start),bytes=buffer.subarray(start,stop),line=bytes.toString('utf8');
          if(line.trim()){
            let event;
            try{
              event=JSON.parse(line);
              if(!event.event_id||!event.source_id||!Number.isInteger(event.source_seq)||!event.type||!Number.isFinite(parseInstant(event.occurred_at))||event.run_id!==this.runId)throw new Error('invalid event envelope or timezone-naive timestamp');
            }catch(error){
              count++;
              if(issues.length<10)issues.push({offset:offset+start,length:bytes.length,digest:digest(bytes),error:'Invalid JSON or event envelope; timestamps require Z or explicit offset'});
            }
            if(event?.event_id&&Number.isFinite(parseInstant(event.occurred_at))&&event.run_id===this.runId&&event.source_id&&Number.isInteger(event.source_seq)&&event.type){
              const inserted=this.db.prepare('INSERT OR IGNORE INTO events VALUES(?,?,?,?)').run(event.event_id,event.source_id,event.source_seq,JSON.stringify(event));added+=Number(inserted.changes);
            }
          }
          start=stop+1;
        }
        this.db.prepare('INSERT OR REPLACE INTO offsets VALUES(?,?,?)').run(file,offset+end+1,identity);
        if(count)this.db.prepare('INSERT OR REPLACE INTO ingest_issues VALUES(?,?,?,?)').run(file,identity,JSON.stringify(issues),count);
        this.db.exec('COMMIT');
      }catch(error){this.db.exec('ROLLBACK');throw error;}
      if(stat.size>offset+end+1&&buffer.length===limit)this.errors.push({file:path.basename(file),error:'bounded ingestion has remaining bytes; next collection continues',remaining_bytes:stat.size-offset-end-1});
    }
    for(const row of this.db.prepare('SELECT * FROM ingest_issues ORDER BY file').all()){
      if(!files.includes(row.file))continue;
      const examples=JSON.parse(row.examples);
      this.errors.push({file:path.basename(row.file),error:'Skipped invalid events remain in source ledger',count:row.count,examples:examples.map(({offset,error})=>({offset,error}))});
    }
    this.errors=this.errors.slice(0,30);
    return added;
  }
  collect(){this.evolutionSources??=new EvolutionSources(this.root);const sourceRun=readJson(path.join(this.root,'run.json'),null);if(!sourceRun)throw new Error('run.json unavailable');const run=readPresentationRun(this.root,sourceRun,this.presentationOptions);this.runId=run.run_id;this.ingest();const events=this.db.prepare('SELECT body FROM events ORDER BY event_id').all().map(e=>JSON.parse(e.body));const notes=readJson(path.join(this.root,'reports/status_notes.json'),[]),sync=readJson(path.join(this.root,'reports/sync_status.json'),{});const development=buildDevelopmentSnapshot(this.root,run);if(development.snapshot_id!==this.development?.snapshot_id){this.development=development;atomicJson(path.join(this.root,'reports/development_snapshot.json'),development);}const usageFacts={...buildUsageFacts(this.root),...buildProviderUsageFacts(this.root,events)};syncCodexRoute(this.integrity,this.root);this.integrity.ingest(events,usageFacts.request_metadata);ingestCodexResponseProvenance(this.integrity,this.root,usageFacts);const resources=buildResourceFacts(this.root,run,events);const mediaStatus=readJson(path.join(this.root,'results/media/status.json'),{status:'not_audited',original_video_count:null,indexed_count:null});if(resources.receipt_bridge.status==='gap')this.errors.push({source:'local-baseline',error:'Compact receipts missing corresponding public admission/terminal events'});let accountingRows=[];const snapshot=project(run,events,notes,sync,{collector_status:this.errors.length?'degraded':'healthy',ingest_errors:this.errors},this.development,usageFacts,resources,mediaStatus,{evolutionSources:this.evolutionSources,operations:readOperations(this.root,this.snapshot?.run?.run_id===run.run_id?this.snapshot?.operations:null),integrityGuard:this.integrity,clarityFacts:readClarityFacts(this.root,run,events),onAccountingRows:rows=>{accountingRows=rows;}});this.lastOk=new Date().toISOString();
    if(snapshot.snapshot_id!==this.snapshot?.snapshot_id){atomicJson(path.join(this.root,'reports/report_snapshot.json'),snapshot);this.snapshot=snapshot;}else if(this.snapshot?.evolution?.lineage&&snapshot.evolution?.lineage){this.snapshot.evolution.lineage.freshness.scanned_at=snapshot.evolution.lineage.freshness.scanned_at;}
    this.trendStore.update(this.snapshot,bindExpenseChartRows(accountingRows,usageFacts));
    return this.snapshot;
  }
  close(){this.db.close();}
}
