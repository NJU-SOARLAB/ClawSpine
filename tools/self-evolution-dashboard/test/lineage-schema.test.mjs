import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {buildSync} from 'esbuild';
import {modelRows,entriesOf,formatNumber,formatPercent} from '../src/lineage-data.mjs';
const root=path.dirname(path.dirname(fileURLToPath(import.meta.url))),temp=fs.mkdtempSync(path.join(root,'.lineage-schema-')),file=path.join(temp,'component.mjs');
buildSync({entryPoints:[path.join(root,'src/lineage-pane.jsx')],bundle:true,platform:'node',format:'esm',external:['react','react-dom','zustand','use-sync-external-store'],outfile:file});
const {default:Pane,Candidate,StructuredValue}=await import(pathToFileURL(file));
test.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
const live=JSON.parse(fs.readFileSync(new URL('fixtures/lineage-live-2026-09-18.json',import.meta.url))),eqa=live.candidates.find(c=>c.candidate_id.startsWith('EQA')),m1=live.candidates.find(c=>c.candidate_id.startsWith('M1'));
const render=candidates=>entriesOf(candidates,['candidate_id']).map(({value:candidate})=>renderToStaticMarkup(React.createElement(Candidate,{candidate,root:!candidate?.parent_candidate_id}))).join('');

test('live EQA model map preserves exact observation values, false/null, and does not invent paired columns',()=>{
 const before=JSON.stringify(eqa),rows=modelRows(eqa.per_model),html=render([eqa]);
 assert.equal(rows.length,2);assert(rows.every(r=>r.comparison===false));assert.equal(rows[0].model,'qwen3.8-flash');
 for(const value of ['qwen3.8-flash','deepseek-v4.1-flash','0.698 M','1.515 M','answer_accuracy','geodesic_available','false','ANSWER_actions','单模型观察','B0-local-eqa-v1','44cc4ad95d223e52d423b42faf4bee2e926ca0902cc8d16ba6d22b5fc3d4e46a'])assert(html.includes(value),value);
 assert(!html.includes('对照 baseline'));assert(!html.includes('data-observation-kind="comparison"'));assert.equal(JSON.stringify(eqa),before);
});
test('live M1 comparison keeps the rejected decision, matched-pair metrics, all evidence and limitations',()=>{
 const html=render([m1]);assert.equal(modelRows(m1.per_model).length,2);assert(modelRows(m1.per_model).every(r=>r.comparison));
 for(const value of ['已拒绝','B0-local-objectnav-v1','matched_valid_pairs','descriptive_valid_pair_SR_delta','feedback_status_counts','21.423 M','35.686 M','temporal/providerconfounds'])assert(html.includes(value),value);
 assert(html.includes('对照 baseline'));assert(html.includes('data-observation-kind="comparison"'));
});
test('development root does not relabel an inherited child comparison as its own candidate result',()=>{
 const html=render([{candidate_id:'B0',cohort:'development_authoring',per_model:[{model:'m',baseline:{known_tokens:100},candidate:{known_tokens:42}}],comparisons:[{comparison_id:'child-comparison',comparison_candidate:'P2-route-recovery',per_model:[{model:'m',baseline:{known_tokens:100},candidate:{known_tokens:42}}]}]}]);
 assert.equal((html.match(/data-observation-kind="comparison"/g)||[]).length,1);assert(html.includes('P2-route-recovery'));assert(html.includes('&lt;0.001 M'));assert(html.indexOf('原始时间、提示词与证据来源')<html.indexOf('data-observation-kind="comparison"'));
});
test('array, keyed, singleton, scalar and missing per_model schemas retain their actual data',()=>{
 assert.deepEqual(modelRows(null),[]);assert.deepEqual(modelRows(undefined),[]);assert.deepEqual(modelRows({}),[]);
 assert.equal(modelRows({model:'m',native_requests:0})[0].model,'m');assert.equal(modelRows([{model:'m',baseline:null,candidate:{successes:0}}])[0].comparison,true);
 assert.equal(modelRows({m:{observation:{status:'timeout'}}})[0].value.observation.status,'timeout');assert.equal(modelRows('pending')[0].value,'pending');
 assert.deepEqual(entriesOf({receipt:{status:'unknown'}}).map(r=>r.key),['receipt']);assert.equal(entriesOf({comparison_id:'x',trials:{t:{status:'ok'}}},['comparison_id']).length,1);
});
test('structured hypothesis, adoption/decision reasons, metadata and nested comparisons cannot become React children',()=>{
 const c={...eqa,candidate_id:'structured',hypothesis:{claim:['one',{why:'two'}]},adoption_reason:{result:false},decision_reasons:{reason:{nested:['three',0,false]}},hypothesis_author:{name:'codex'},decision_author:['codex'],prompt_hash:{algorithm:'sha256',value:'hash'},benchmark_condition:{condition_id:{name:'local'},official_equivalence:false},module_bindings:{a:{module:{name:'module'},bytes:0}},history:{event:{event_id:{id:'e'},decision:{status:'rejected'}}},artifact_provenance:{artifact:{path:{name:'source'},sha256:'sha'}},evidence_ids:{ref:{path:'source'}},comparisons:{pair:{comparison_id:'pair',per_model:{m:{baseline:{mean_spl:0},candidate:{mean_spl:0.1},proof:{scope:'descriptive'}}},trials:{receipt:{metrics:{distance_to_goal:null},usage:{requests:2}}}}}};
 const html=render([c]);for(const value of ['one','two','three','module','source','descriptive','0.1','pair','sha'])assert(html.includes(value),value);assert(!html.includes('[object Object]'));
});
test('malformed JSON nodes coexist with valid nodes and scalar/list/map shapes remain inspectable',()=>{
 const nodes=[null,false,7,'unrecognized',{candidate_id:'malformed',hypothesis:[],per_model:[null,17,{model:{alias:'m'},baseline:false,candidate:['unknown']}],comparisons:4,history:12,module_bindings:'unverified',artifact_provenance:[false],decision_reasons:5},eqa];
 const html=render(nodes);assert(html.includes('无法识别的候选记录'));assert(html.includes('unrecognized'));assert(html.includes('EQA-aux-distance-authoring-v1'));assert(html.includes('unverified'));assert(html.includes('malformed'));
 assert(render({key:eqa}).includes('EQA-aux-distance-authoring-v1'));assert(render(eqa).includes('EQA-aux-distance-authoring-v1'));
});
test('generic structured display retains deep data and protects cyclic non-JSON inputs',()=>{
 const cycle={retained:'yes'};cycle.self=cycle;const html=renderToStaticMarkup(React.createElement(StructuredValue,{value:cycle}));assert(html.includes('yes'));assert(html.includes('循环引用'));
 let deep={metric:42};for(let i=0;i<15;i++)deep={deep};assert(renderToStaticMarkup(React.createElement(StructuredValue,{value:deep})).includes('42'));
});
test('future JSON field names and decision strings do not resolve inherited object properties',()=>{
 const html=render([{candidate_id:'future-json',decision:'__proto__',hypothesis:JSON.parse('{"__proto__":{"fact":"kept"},"constructor":"recorded","toString":"literal"}')}]);
 for(const value of ['__proto__','kept','constructor','recorded','toString','literal'])assert(html.includes(value),value);
});
test('numeric displays preserve zero and unknown, without coercing malformed structures or false to gains',()=>{
 assert.equal(formatNumber(null),'未知');assert.equal(formatNumber(0),'0');assert.equal(formatPercent(0),'0.00%');assert.equal(formatNumber(false),'false');assert.equal(formatNumber({value:7}),'{"value":7}');assert.equal(formatPercent({value:0.2}),'{"value":0.2}');
});
