import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import {pathToFileURL} from 'node:url';
import {requireRunRoot} from '../../src/run-root.mjs';
import {readClarityFacts,applyClarity} from '../../src/clarity-facts.mjs';
test('live source-bound baseline family reconciles fixed denominator and terminal unexecuted EQA',()=>{
 const root=pathToFileURL(requireRunRoot()+'/'),s=JSON.parse(fs.readFileSync(new URL('reports/report_snapshot.json',root)));const facts=readClarityFacts(root.pathname,s.run);const b=applyClarity(structuredClone(s.suite_metrics),s.progress,facts);
 assert.equal(b.planned,228);assert.equal(b.reconciled,true);assert.equal(b.terminal,b.completed+b.failed_before_admission);assert.equal(b.valid+b.invalid,b.executed);assert.equal(b.failed_before_admission,2);assert.equal(b.blocked_pending,48);assert.equal(b.terminal+b.pending,228);
 for(const suite of ['R2R-CE','RxR-CE','HM3D ObjectNav','HM3D-OVON','GOAT','MP3D-EQA'])assert(b.rows.filter(r=>r.suite===suite).every(r=>r.declared_coverage.source.sha256));
 assert.equal(b.rows.filter(r=>r.suite==='MP3D-EQA').reduce((n,r)=>n+r.terminal,0),24);
});
