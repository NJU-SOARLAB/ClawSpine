import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freezeTaskSuite, readTaskSuite, summarizeTaskSuite } from '../scripts/arena/task-suite.mjs';

const { suite } = readTaskSuite();
const record = task => ({ taskId: task.taskId, status: 'completed',
  evidence: Object.fromEntries(Object.entries(suite.acceptance).filter(([,value]) => value === true)),
  videoViews: ['dsh', 'first-person', 'third-person'] });
test('fixed suite has ten unique physical scenarios and bounded variations', () => {
  assert.equal(suite.tasks.length, 10);
  assert.equal(suite.requiredSuccesses, 7);
});
test('freeze is immutable and hash-bound', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'clawspine-arena-suite-')), 'tasks.json');
  assert.equal(freezeTaskSuite(path).sha256, readTaskSuite(path).sha256);
  assert.deepEqual(JSON.parse(readFileSync(path)), suite);
  assert.throws(() => freezeTaskSuite(path));
});
test('unexecuted and failed tasks stay in denominator', () => {
  const result = summarizeTaskSuite(suite, suite.tasks.slice(0, 6).map(record));
  assert.equal(result.successRate, 0.6);
  assert.equal(result.accepted, false);
  assert.equal(result.tasks.filter(x => x.status === 'not-run').length, 4);
});
test('seven strict passes with all ten videos meets above-sixty-percent threshold', () => {
  const records = suite.tasks.map(record);
  for (const x of records.slice(7)) { x.status = 'failed'; x.failure = 'measured failure'; }
  assert.equal(summarizeTaskSuite(suite, records).accepted, true);
});
test('missing Core release, video, model or provenance cannot be counted', () => {
  for (const key of Object.keys(record(suite.tasks[0]).evidence)) {
    const records = suite.tasks.map(record);
    records[0].evidence[key] = false;
    assert.equal(summarizeTaskSuite(suite, records).successes, 9, key);
  }
  const records = suite.tasks.map(record);
  records[9].videoViews = ['dsh', 'first-person'];
  assert.equal(summarizeTaskSuite(suite, records).accepted, false);
});
test('no duplicate retry or foreign case may replace a scored task', () => {
  assert.throws(() => summarizeTaskSuite(suite, [record(suite.tasks[0]), record(suite.tasks[0])]));
  assert.throws(() => summarizeTaskSuite(suite, [{taskId:'foreign'}]));
});
