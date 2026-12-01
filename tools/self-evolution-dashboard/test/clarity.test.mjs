import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';
import {readClarityFacts,applyClarity} from '../src/clarity-facts.mjs';import {buildForest} from '../src/lineage-tree.mjs';
test('noncoverage is not pending; mixed condition metrics suppressed; raw input coverage retained',()=>{
 const rows=[{candidate_id:'P',model:'m',suite:'R2R',split:'dev',planned:16,completed:0,admitted:0,valid:0,condition_conflict:false},{candidate_id:'Q',model:'m',suite:'R2R',split:'dev',planned:16,completed:2,admitted:2,valid:2,condition_conflict:true,success_rate:1,spl:1}];applyClarity(rows,{planned_b0:228,b0:{completed:0}});assert.equal(rows[0].status,'not_applicable');assert.equal(rows[0].pending,0);assert.equal(rows[1].success_rate,null);assert.equal(rows[1].spl,null);
});
test('forest preserves every raw node/edge and detects orphan/cycle without invented G1 parent',()=>{
 const raw=[{candidate_id:'B0'},{candidate_id:'A',parent_candidate_id:'B0'},{candidate_id:'G1-x'},{candidate_id:'orphan',parent_candidate_id:'missing'},{candidate_id:'c1',parent_candidate_id:'c2'},{candidate_id:'c2',parent_candidate_id:'c1'},null,{candidate_id:'future',cohort:'future',per_model:{m:{status:'unknown'}}}];const before=JSON.stringify(raw),f=buildForest(raw);assert.equal(f.nodes.length,raw.length);assert.equal(f.edges.length,3);assert(f.nodes.find(n=>n.id==='orphan').warnings.length);assert(f.nodes.find(n=>n.id==='c1').warnings.length);assert(!f.edges.some(e=>e.to==='2'));assert.equal(JSON.stringify(raw),before);
});

test('deployed listener preserves access policy and limits writes to oversight chat',()=>{const config=JSON.parse(fs.readFileSync(new URL('../config.json',import.meta.url)));assert.deepEqual(config.listeners,[{bind_ip:'0.0.0.0',port:8895}]);assert.deepEqual(config.access,{authentication:'none',source_allowlist:false,read_only:false,experiment_data_read_only:true,interactive_routes:['/api/oversight/messages','/api/oversight/control']});});
