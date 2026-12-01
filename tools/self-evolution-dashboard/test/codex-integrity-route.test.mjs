import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {discoverExplicitCodexRoute,discoverCodexRoute,syncCodexRoute,ingestCodexResponseProvenance} from '../src/codex-integrity-route.mjs';
import {IntegrityGuard} from '../src/integrity.mjs';
import {routeCredential} from '../src/integrity-credentials.mjs';
const config=JSON.parse(fs.readFileSync(new URL('../integrity.config.json',import.meta.url)));
function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'integrity-route-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));fs.mkdirSync(path.join(root,'control'));const home=path.join(root,'profiles');fs.mkdirSync(home);
 const secret=path.join(home,'key');fs.writeFileSync(secret,'test-profile-credential\n',{mode:0o600});
 fs.writeFileSync(path.join(root,'control/supervisor.json'),JSON.stringify({profile:'relay',model_provider:'relay',model:'gpt-6-astra',reasoning_effort:'medium'}));
 const profile=path.join(home,'relay.config.toml');fs.writeFileSync(profile,`model="gpt-6-astra"\nmodel_provider="relay"\n[model_providers.relay]\nbase_url="https://relay.example/v1"\nwire_api="responses"\n[model_providers.relay.auth]\ncommand="/usr/bin/cat"\nargs=[${JSON.stringify(secret)}]\n`);
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());const cfg=structuredClone(config);cfg.codex_profile_discovery={enabled:true,codex_home:home,python_executable:config.codex_profile_discovery.python_executable};return {root,home,secret,profile,guard:new IntegrityGuard(db,cfg)};
}
test('discovers explicit supervisor profile; credential never serialized',t=>{const {root,home,guard}=fixture(t);const x=discoverCodexRoute(root,guard.config.codex_profile_discovery);assert.equal(x.route.provider,'relay');assert.equal(x.route.protocol,'responses');assert.equal(routeCredential(x.route),'test-profile-credential');assert(!JSON.stringify(x).includes('test-profile-credential'));syncCodexRoute(guard,root);assert.equal(guard.routeDiscovery.status,'BOUND');assert.equal(guard.snapshot().epochs.length,1);assert.equal(guard.snapshot().epochs[0].calls,0);assert(!JSON.stringify(guard.snapshot()).includes('test-profile-credential'));assert.equal(guard.db.prepare('SELECT count(*) AS n FROM integrity_calls').get().n,0);});
test('profile mismatch fails closed, never falls back to default auth',t=>{const {root,profile,home,guard}=fixture(t);fs.writeFileSync(path.join(home,'auth.json'),'{"OPENAI_API_KEY":"unrelated-secret"}');fs.writeFileSync(profile,fs.readFileSync(profile,'utf8').replace('model="gpt-6-astra"','model="gpt-5.6-sol"'));syncCodexRoute(guard,root);assert.equal(guard.routeDiscovery.status,'UNAVAILABLE');assert.equal(guard.config.routes.length,0);});
test('key rotation creates new epoch without copying keys; missing key removes callable route',t=>{const {root,secret,guard}=fixture(t);syncCodexRoute(guard,root);const before=guard.routeDiscovery.epoch_id;fs.writeFileSync(secret,'rotated-test-credential');syncCodexRoute(guard,root);assert.notEqual(guard.routeDiscovery.epoch_id,before);assert(guard.epoch(before).end_time);assert(!JSON.stringify(guard.snapshot()).includes('rotated-test-credential'));fs.unlinkSync(secret);syncCodexRoute(guard,root);assert.equal(guard.routeDiscovery.status,'UNAVAILABLE');assert.equal(guard.config.routes.length,0);});
test('only new provider-bound own-response receipts feed real call counter; retries deduplicate',t=>{const {root,guard}=fixture(t);syncCodexRoute(guard,root);const since=guard.routeDiscovery.bound_since;const receipt=(key,at,provider='relay')=>({session_id:'owned-session',request:{response_key:key,occurred_at:at,settings_at_request:{model:'gpt-6-astra',actual_provider_id:provider},usage:{input_tokens:10,output_tokens:2,total_tokens:12}}});const facts={checkpoints:[receipt('old','2020-01-01T00:00:00Z'),receipt('new',since),receipt('foreign',since,'openai')]};ingestCodexResponseProvenance(guard,root,facts);ingestCodexResponseProvenance(guard,root,facts);const e=guard.epoch(guard.routeDiscovery.epoch_id);assert.equal(e.calls,1);assert.equal(e.successful_calls,1);assert.equal(guard.db.prepare('SELECT count(*) AS n FROM integrity_calls').get().n,1);});

test('explicit controller model overrides profile defaults but never changes provider credentials',t=>{
 const {root,home,guard}=fixture(t),cfg=guard.config.codex_profile_discovery;
 const astra=discoverCodexRoute(root,cfg);
 const sol=discoverExplicitCodexRoute({profile:'relay',model_provider:'relay',model:'gpt-6-sol',reasoning_effort:'high',allow_model_override:true},cfg);
 assert.equal(sol.route.model,'gpt-6-sol');assert.equal(routeCredential(sol.route),'test-profile-credential');assert.notEqual(sol.route.route_config_hash,astra.route.route_config_hash);
 assert.throws(()=>discoverExplicitCodexRoute({profile:'relay',model_provider:'other',model:'gpt-6-sol',allow_model_override:true},cfg),/PROFILE_ROUTE_MISMATCH/);
});
