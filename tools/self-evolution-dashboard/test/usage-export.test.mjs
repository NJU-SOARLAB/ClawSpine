import test from 'node:test';import assert from 'node:assert/strict';
import {projectUsage} from '../src/usage.mjs';import {usageExport,usageCsv,accountingDocumentHtml} from '../src/usage-export.mjs';
test('JSON/CSV fixed model-provider version, catalog and rows reconcile',()=>{
 const e={type:'usage',event_id:'q',source_id:'local-baseline',occurred_at:'2026-09-18T01:00:00Z',model:'qwen3.8-flash',payload:{role:'native_navigation',request_id:'q',input_tokens:100,cached_tokens:20,output_tokens:10,total_tokens:110}};
 const u=projectUsage([e]),s={snapshot_id:'test-fixed',generated_at:'2026-09-18T02:00:00Z',usage:u},j=usageExport(s),csv=usageCsv(s);
 assert.equal(j.usage,u);assert.equal(j.pricing_version,u.pricing.version);assert.ok(csv.includes(u.pricing.catalog_sha256));assert.ok(csv.includes('bailian_token_plan'));assert.ok(csv.includes('test-fixed'));assert.equal(u.by_model_provider.reduce((n,r)=>n+r.known_total_tokens,0),u.known_total_tokens);assert.equal(u.by_provider.reduce((n,r)=>n+r.known_total_tokens,0),u.known_total_tokens);
});
test('fixed docs rendering escapes HTML and only links exact https markdown',()=>{const html=accountingDocumentHtml('<script>secret</script> [source](https://example.test/a)');assert.ok(!html.includes('<script>'));assert.ok(html.includes('&lt;script&gt;'));assert.ok(html.includes('href="https://example.test/a"'));});
