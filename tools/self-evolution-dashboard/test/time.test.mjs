import test from 'node:test';
import assert from 'node:assert/strict';
import {parseInstant,displayTime} from '../src/time.mjs';
test('timezone explicit instants agree; naive and invalid facts stay unavailable',()=>{
  assert.equal(parseInstant('2026-09-18T02:31:00.726Z'),parseInstant('2026-09-18T10:31:00.726+08:00'));
  for(const text of ['2026-09-18T02:31:00','2026-09-18','bad',null])assert.ok(Number.isNaN(parseInstant(text)));
  assert.equal(displayTime('bad'),'时间不可用');
  assert.equal(displayTime(null),'—');
  assert.ok(displayTime('2026-09-18T02:31:00.726Z').includes('10:31:00'));
});
