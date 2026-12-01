import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildProviderUsageFacts} from '../src/provider-usage-facts.mjs';

test('provider ledger cache refreshes the current path and bounds retained path arrays',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'provider-cache-')),read=fs.readFileSync;let ledgerReads=0;
 const make=n=>{const relative=`ledger-${n}/provider_usage.jsonl`,file=path.join(root,relative);fs.mkdirSync(path.dirname(file));fs.writeFileSync(file,JSON.stringify({configured_model:'embedding-model',private_body:'PRIVATE'})+'\n');return {file,event:{type:'usage',source_id:'memory-provider-test',event_id:'r'+n,payload:{source_ledger:relative,source_line:1}}};};
 try{
  const first=make(0);fs.readFileSync=(file,...args)=>{if(String(file).endsWith('/provider_usage.jsonl'))ledgerReads++;return read(file,...args);};
  assert.equal(buildProviderUsageFacts(root,[first.event]).request_metadata.r0.configured_model,'embedding-model');
  buildProviderUsageFacts(root,[first.event]);assert.equal(ledgerReads,1);
  fs.appendFileSync(first.file,JSON.stringify({response_model:'actual-model',private_body:'PRIVATE'})+'\n');const secondEvent={...first.event,event_id:'second',payload:{...first.event.payload,source_line:2}};
  const updated=buildProviderUsageFacts(root,[secondEvent]);assert.equal(updated.request_metadata.second.response_model,'actual-model');assert(!JSON.stringify(updated).includes('PRIVATE'));assert.equal(ledgerReads,2);
  for(let n=1;n<=128;n++){const item=make(n);buildProviderUsageFacts(root,[item.event]);}
  const before=ledgerReads;buildProviderUsageFacts(root,[first.event]);assert.equal(ledgerReads,before+1,'The oldest path is evicted after 128 cached ledgers.');
 }finally{fs.readFileSync=read;fs.rmSync(root,{recursive:true,force:true});}
});
