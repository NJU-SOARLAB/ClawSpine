import test from 'node:test';
import assert from 'node:assert/strict';
import {architectureInstant, buildArchitectureState} from '../src/architecture-state.mjs';

const nowMs = Date.parse('2026-09-26T02:00:00Z');
const at = seconds => new Date(nowMs - seconds * 1000).toISOString();
const stateOf = (state, id) => state.nodes.find(node => node.id === id);
const edgeOf = (state, id) => state.edges.find(edge => edge.id === id);
const build = snapshot => buildArchitectureState(snapshot, {nowMs});
const base = () => ({observed_at: at(2), generated_at: at(7200), controller_health: {connected: true},
  native_controller: {status: 'running', active_turn_task_id: 'controller-turn', execution: {model: 'gpt-6-astra'}},
  tasks: [{id: 'controller-turn', kind: 'controller', state: 'running', updated_at: at(1200)}],
});
const native = overrides => ({id: 'attempt-1', task_id: 'eval-1', kind: 'evaluate', model: 'configured-model',
  state: 'running', status: 'RUNNING', scheduler_state: 'RUNNING', job_id: 17,
  scheduler_observed_at: at(12), ended_at: null, ...overrides});

test('old experiment events do not make a freshly published running controller look disconnected', () => {
  const state = build(base());
  assert.equal(stateOf(state, 'controller').state, 'active');
  assert.equal(stateOf(state, 'facts').state, 'ready');
  assert.equal(edgeOf(state, 'controller-executor').state, 'active');
});

test('task state needs a fresh publication and an actually connected controller', () => {
  for (const patch of [{observed_at: at(200)}, {observed_at: undefined}, {controller_health: {connected: false}}, {tasks: []}]) {
    const state = build({...base(), ...patch});
    assert.notEqual(stateOf(state, 'controller').state, 'active');
    assert.notEqual(edgeOf(state, 'controller-executor').state, 'active');
  }
});

test('fresh remote job receipt lights the native execution path with the configured model', () => {
  const state = build({...base(), workers: [native()]});
  assert.equal(state.activeNative, 1);
  assert.equal(stateOf(state, 'dsh').state, 'active');
  assert.equal(stateOf(state, 'dsh').subtitle, 'configured-model');
  assert.equal(edgeOf(state, 'worker-dsh').state, 'active');
  assert.equal(stateOf(state, 'evaluator').state, 'waiting');
  assert.notEqual(edgeOf(state, 'dsh-evaluator').state, 'active');
});

test('terminal scheduler status overrides a running task; stale scheduler state never animates', () => {
  for (const worker of [native({scheduler_state: 'SUCCEEDED'}), native({scheduler_observed_at: at(200)}), native({terminal: true})]) {
    const snapshot = base();
    snapshot.tasks.push({id: 'eval-1', kind: 'evaluate', state: 'running'});
    const state = build({...snapshot, workers: [worker]});
    assert.equal(state.activeNative, 0);
    assert.notEqual(stateOf(state, 'worker').state, 'active');
    assert.notEqual(stateOf(state, 'dsh').state, 'active');
    assert.notEqual(edgeOf(state, 'worker-dsh').state, 'active');
  }
});

test('raw and presentation copies of the same worker are counted once', () => {
  const state = build({...base(), dashboard: {workers: [native()]}, workers: [native()]});
  assert.equal(state.activeWorkers, 1);
});

test('a healthy memory service and operation-status polling do not imply semantic memory activity', () => {
  const state = build({...base(), memory: {generated_at: at(10), service: {available: true},
    calls: {last_at: at(5), last_action: 'operation_status'}, banks: [{submitted_events: 6}]}});
  assert.equal(stateOf(state, 'memory').state, 'ready');
  assert.equal(edgeOf(state, 'controller-memory').state, 'unknown');
  assert.match(stateOf(state, 'memory').status, /6 条经验/);
});

test('completed semantic memory calls display recent activity, never an invented in-flight request', () => {
  const state = build({...base(), memory: {generated_at: at(10), service: {available: true},
    calls: {last_at: at(30), last_action: 'recall'}}});
  assert.equal(stateOf(state, 'memory').state, 'recent');
  assert.equal(edgeOf(state, 'controller-memory').state, 'recent');
  assert.equal(state.edges.some(edge => /memory.*dsh|dsh.*memory/.test(edge.id)), false);
});

test('completed evaluation receipts remain recent evidence rather than current evaluator activity', () => {
  const state = build({...base(), dashboard: {evaluations: [{created_at: at(80), valid: true}]},
    workers: [native({scheduler_state: 'SUCCEEDED', state: 'completed', ended_at: at(80)})]});
  assert.equal(stateOf(state, 'dsh').state, 'recent');
  assert.equal(stateOf(state, 'evaluator').state, 'recent');
  assert.equal(edgeOf(state, 'evaluator-facts').state, 'recent');
});

test('a waiting controller coexists with independently running native workers', () => {
  const state = build({...base(), native_controller: {status: 'waiting', wait: {task_ids: ['eval-1']}}, workers: [native()]});
  assert.equal(stateOf(state, 'controller').state, 'waiting');
  assert.equal(stateOf(state, 'dsh').state, 'active');
  assert.notEqual(edgeOf(state, 'controller-executor').state, 'active');
});

test('targeted evolution activity requires explicit target evidence, not a controller turn or generic repair', () => {
  const snapshot = base();
  snapshot.tasks.push({id: 'repair', kind: 'repair', state: 'running'});
  let state = build(snapshot);
  assert.equal(stateOf(state, 'code').state, 'active');
  assert.equal(state.targets.some(target => target.state === 'active'), false);
  snapshot.tasks[1].target = 'orchestrator';
  state = build(snapshot);
  assert.equal(state.targets.find(target => target.id === 'orchestrator').state, 'active');
  assert.equal(state.targets.find(target => target.id === 'dsh').state, 'waiting');
});

test('missing observations leave the architecture inactive and explain unknown status', () => {
  const state = build({});
  assert.equal(state.nodes.some(node => node.state === 'active'), false);
  assert.equal(state.edges.some(edge => edge.state === 'active'), false);
  assert.equal(stateOf(state, 'controller').status, '待核验');
});

test('timestamps accept epoch seconds, milliseconds and ISO strings without treating missing values as 1970', () => {
  assert.equal(architectureInstant(nowMs / 1000), nowMs);
  assert.equal(architectureInstant(nowMs), nowMs);
  assert.equal(architectureInstant(at(0)), nowMs);
  assert.equal(architectureInstant(null), null);
  assert.equal(architectureInstant('invalid'), null);
});
