import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {readCodexIndex,readCodexSession} from '../src/codex-projection.mjs';
function setup(fn){const root=fs.mkdtempSync(path.join(os.tmpdir(),'codex-public-test-'));const dir=path.join(root,'reports/codex');fs.mkdirSync(dir,{recursive:true});const write=(name,data)=>fs.writeFileSync(path.join(dir,name),JSON.stringify(data));try{fn(root,write,dir);}finally{fs.rmSync(root,{recursive:true,force:true});}}
const session={review_id:'review-01',session_id:null,model:'gpt-6-astra',reasoning_effort:'high',execution_mode:'fresh-ephemeral',status:'running',transcript_available:true};
test('profile and provider provenance are optional, bounded, and never inferred for historical sessions',()=>setup((root,write)=>{
 const current={...session,review_id:'review-krill',profile:'krill',model_provider:'krill',provider_config_source:'/home/example/.codex/krill.config.toml',provider_verification:'profile_configuration',provider_auth:'DO_NOT_SHOW',api_key:'DO_NOT_SHOW'};
 write('index.json',{sessions:[session,current]});write('review-krill.json',{...current,messages:[{role:'assistant',text:'Continued'}]});
 const index=readCodexIndex(root),historical=index.sessions[0],actual=index.sessions[1];
 for(const key of ['profile','model_provider','provider_config_source','provider_verification']){assert.equal(historical[key],null);assert.equal(actual[key],current[key]);}
 assert.equal(readCodexSession(root,'review-krill').profile,'krill');assert(!JSON.stringify(index).includes('DO_NOT_SHOW'));
 write('index.json',{sessions:[{...current,provider_config_source:'Bearer metadata-canary',profile:'x'.repeat(1000)}]});
 const bounded=readCodexIndex(root);assert.equal(bounded.sessions[0].profile.length,100);assert(!JSON.stringify(bounded).includes('metadata-canary'));
}));
test('index reports actual high/ephemeral and unknown historical session without fabrication',()=>setup((root,write)=>{write('index.json',{schema_version:1,sessions:[{...session,private_prompt:'DO_NOT_SHOW',credentials:{key:'DO_NOT_SHOW'}}]});const s=readCodexIndex(root);assert.equal(s.sessions[0].reasoning_effort,'high');assert.equal(s.sessions[0].execution_mode,'fresh-ephemeral');assert.equal(s.sessions[0].session_id,null);assert(!JSON.stringify(s).includes('DO_NOT_SHOW'));const d=readCodexSession(root,'review-01');assert.equal(d.transcript_available,false);assert.equal(d.messages.length,0);assert(d.limitations.length); }));
test('public transcript allows only whitelisted fields and redacts credential patterns',()=>setup((root,write)=>{write('index.json',{sessions:[session]});write('review-01.json',{...session,raw_logs:'DO_NOT_SHOW',messages:[{id:'m1',role:'assistant',text:'progress',private_reasoning:'DO_NOT_SHOW'},{id:'m2',type:'tool',tool_name:'exec_command',command:'TOKEN_KEY=secret-value command',output:'Bearer fixturetoken https://local/?token=fixturetoken'}]});const d=readCodexSession(root,'review-01');assert.equal(d.messages.length,2);assert(!JSON.stringify(d).includes('DO_NOT_SHOW'));assert(!JSON.stringify(d).includes('secret-value'));assert(!JSON.stringify(d).includes('fixturetoken'));assert.equal(d.messages[0].text,'progress');}));
test('unknown review IDs, traversal, unindexed files and symlinks cannot expose files',()=>setup((root,write,dir)=>{write('index.json',{sessions:[session]});write('unlisted.json',{review_id:'unlisted',messages:[{text:'secret'}]});assert.equal(readCodexSession(root,'../run'),null);assert.equal(readCodexSession(root,'%2e%2e%2fprivate'),null);assert.equal(readCodexSession(root,'unlisted'),null);const outside=path.join(root,'secret.json');fs.writeFileSync(outside,JSON.stringify({...session,messages:[{text:'DO_NOT_SHOW'}]}));fs.symlinkSync(outside,path.join(dir,'review-01.json'));assert(!JSON.stringify(readCodexSession(root,'review-01')).includes('DO_NOT_SHOW'));}));
test('holdout transcripts are masked; explicitly private messages remain private after reveal',()=>setup((root,write)=>{write('index.json',{sessions:[{...session,split:'holdout'}]});write('review-01.json',{...session,split:'holdout',messages:[{text:'HOLDOUT_SCORE'},{visibility:'private',text:'PRIVATE_SECRET'}]});assert(!JSON.stringify(readCodexSession(root,'review-01')).includes('HOLDOUT_SCORE'));const revealed=readCodexSession(root,'review-01',{revealed:true});assert(JSON.stringify(revealed).includes('HOLDOUT_SCORE'));assert(!JSON.stringify(revealed).includes('PRIVATE_SECRET'));}));
test('missing and partial projections do not fabricate messages or crash',()=>setup((root,write,dir)=>{assert.equal(readCodexIndex(root).status,'not_started');fs.writeFileSync(path.join(dir,'index.json'),'{"sessions":');assert.equal(readCodexIndex(root).status,'unavailable');write('index.json',{sessions:[session]});fs.writeFileSync(path.join(dir,'review-01.json'),'{"messages":');const detail=readCodexSession(root,'review-01');assert.equal(detail.messages.length,0);assert.equal(detail.transcript_available,false);}));
test('Codex view uses the same published accounting facts as snapshot and exports',()=>setup((root,write)=>{
 const row={...session,session_id:'owned-test-session',usage:{total_tokens:10},usage_basis:'session_cumulative_checkpoint'};
 write('index.json',{sessions:[row]});write('review-01.json',{...row,messages:[]});
 const accounting={facts_id:'usage-shared-facts',session_checkpoints:[{session_id:row.session_id,total_tokens:90,checkpoint_at:'2026-09-18T02:00:00Z'}]};
 const index=readCodexIndex(root,{accounting});
 assert.equal(index.usage_facts_id,'usage-shared-facts');assert.equal(index.sessions[0].session_usage.total_tokens,90);
 const detail=readCodexSession(root,'review-01',{accounting});assert.equal(detail.session_usage.total_tokens,90);
}));
