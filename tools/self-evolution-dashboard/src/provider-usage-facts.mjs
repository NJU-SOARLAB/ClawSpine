/** Allowlisted accounting metadata only; private request bodies are never projected. */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {nativeUsageMetadata} from './native-usage-attribution.mjs';
// One version per real path, capped across roots. Appending a ledger replaces its
// prior array instead of retaining every historical size/mtime version forever.
const cache=new Map(),MAX_CACHED_LEDGERS=128;
export function buildProviderUsageFacts(root,events){
  const request_metadata=nativeUsageMetadata(root,events);
  for(const e of events){
    const p=e.payload||{};if(e.type!=='usage'||!e.source_id?.startsWith('memory-provider-')||!p.source_ledger||!Number.isSafeInteger(p.source_line))continue;
    const target=path.resolve(root,p.source_ledger);if(!target.startsWith(path.resolve(root)+path.sep)||!target.endsWith('/provider_usage.jsonl'))continue;
    try{
      const real=fs.realpathSync(target);if(!real.startsWith(fs.realpathSync(root)+path.sep))continue;
      const st=fs.statSync(real),version=st.ino+'|'+st.size+'|'+st.mtimeMs;let entry=cache.get(real),rows=entry?.version===version?entry.rows:null;
      if(!rows){rows=fs.readFileSync(real,'utf8').split('\n').map(line=>{try{const r=JSON.parse(line);return Object.fromEntries(['configured_model','response_model','instance_model','enable_thinking','http_status','status','image_items','text_items'].filter(k=>r[k]!==undefined).map(k=>[k,r[k]]));}catch{return null;}});entry={version,rows};}
      cache.delete(real);cache.set(real,entry);while(cache.size>MAX_CACHED_LEDGERS)cache.delete(cache.keys().next().value);
      const row=rows[p.source_line-1];if(row)request_metadata[p.request_id||e.event_id]=row;
    }catch{/* Existing event metadata remains usable; unavailable enrichment is unknown. */}
  }
  return {request_metadata,provider_metadata_id:'provider-'+createHash('sha256').update(JSON.stringify(request_metadata)).digest('hex').slice(0,20)};
}
