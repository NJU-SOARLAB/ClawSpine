import test from 'node:test';
import assert from 'node:assert/strict';
import { HabitatTools } from './plugin.mjs';

test('M1 feedback projects scalar facts and preserves unknown without an extra observation', async () => {
  let calls = 0;
  const tool = new HabitatTools({}, { unitId: 'u', actions: ['STOP', 'MOVE_FORWARD'] }, {
    request: async (method) => { calls++; assert.equal(method, 'act'); return {
      unit_id: 'u', executed_primitives: 2,
      action_feedback: { version: 'estimated-net-v1', executed_primitives: 2,
        nominal_executed_translation_m: .34, estimated_net_translation_m: null,
        status: 'unknown', reason: 'tracking_unavailable_during_action',
        private_goal: [999, 999, 999], metrics: { success: true } },
    }; },
  });
  const r = await tool.result('act', { action: 'MOVE_FORWARD', repeat: 20, invocation_id: 'a' });
  assert.equal(calls, 1); assert.equal(r.canonical.action_feedback.executed_primitives, 2);
  assert.equal(r.canonical.action_feedback.estimated_net_translation_m, null);
  assert.equal(r.canonical.action_feedback.nominal_executed_translation_m, .34);
  assert.ok(!JSON.stringify(r).includes('private_goal')); assert.ok(!JSON.stringify(r).includes('success'));
});
