import {requireRunRoot} from '../../src/run-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {buildSync} from 'esbuild';
import {EvolutionSources} from '../../src/evolution-sources.mjs';
import {buildModernLineage} from '../../src/modern-lineage.mjs';
const dashboard=fileURLToPath(new URL('../../',import.meta.url)),root=requireRunRoot();
test('live modern selection renders latest cohorts, scoped lead, provenance and all deployment statuses without legacy narrative reuse',async()=>{
 const run=JSON.parse(fs.readFileSync(path.join(root,'run.json'))),snapshot=JSON.parse(fs.readFileSync(path.join(root,'reports/report_snapshot.json'))),legacy=snapshot.candidates.filter(c=>!c.modern),sources=new EvolutionSources(root),lineage=buildModernLineage(sources.read(run),legacy,run),temp=fs.mkdtempSync(path.join(dashboard,'.modern-render-'));
 try{
  const file=path.join(temp,'pane.mjs');buildSync({entryPoints:[path.join(dashboard,'src/lineage-pane.jsx')],bundle:true,platform:'node',format:'esm',external:['react','react-dom','zustand','use-sync-external-store'],outfile:file});const {default:Pane}=await import(pathToFileURL(file));
  const lead=lineage.local_leads.find(l=>l.cohort_id.startsWith('two-turn-feedback-a48'));
  assert(lead,'retained A48 evidence');
  const candidates=[...legacy,...lineage.versions],s={...snapshot,evolution:{lineage,incumbent:run.baseline_candidate_id,adopted_count:lineage.promotions.length}};
  const render=id=>renderToStaticMarkup(React.createElement(Pane,{candidates,snapshot:s,requestedCandidate:id}));
  const html=render(lead.candidate_id);
  const initial=render(undefined);assert(initial.includes(`data-lineage-selected-id="${lineage.latest_cohort.version_ids.at(-1)}"`));assert(initial.includes('data-lineage-action="close-details"'));assert(html.includes('data-relation-kind="explicit_prompt_mutation"'));
  const explicit=lineage.edges.find(e=>e.to===lead.candidate_id&&e.kind==='explicit_prompt_mutation');assert(explicit);assert(lineage.versions.find(v=>v.candidate_id===explicit.from).cohort_ids.some(c=>c.startsWith('deepseek-extension-a41')));
  assert.equal(explicit.evidence.changed_parent_bytes,33);assert.equal(explicit.evidence.changed_candidate_bytes,41);
  const merged=lineage.versions.find(v=>v.candidate_id===lead.candidate_id);assert(merged.cohort_ids.some(c=>c.startsWith('two-turn-validation-a49')));assert(merged.trials.some(t=>t.cohort_id.startsWith('two-turn-validation-a49')&&t.metrics.success===0&&t.metrics.spl===0));
  for(const text of ['局部领先 / 探索性','尚无已核验正式晋级链','0.325152','0.582567','1/2','3/4','infra_failure','沿用来源','最新版本与来源','全部历史',lineage.latest_cohort.id,lead.model,lead.candidate_id])assert(html.includes(text),text);
  assert(!html.includes('父候选 paired-tool-discipline-a6-control'));
  const latest=lineage.latest_cohort.version_ids.at(-1),other=render(latest);assert(other.includes(`data-candidate-id="${latest}"`));assert(other.includes('全部部署与结果'));assert(!other.includes('该记录没有提供独立算法假设'));
 }finally{fs.rmSync(temp,{recursive:true,force:true});}
});
