import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executionIsDrained, simulationResetObservation, terminateForSimulationReset, SimulationBodyTracker, serveSimulationLifecycle } from '../scripts/rsi/simulation-lifecycle.mjs';
import { nativeRsiPatch } from '../scripts/rsi/profile.mjs';

const token = 'simulation-fixture-token-not-a-real-credential';
const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };

test('physical drain evidence is distinct from explicit simulation process termination', () => {
  assert.equal(executionIsDrained(undefined), false);
  assert.equal(executionIsDrained({}), false);
  assert.equal(executionIsDrained({ execution: null }), true);
  assert.equal(executionIsDrained({ execution: { status: 'idle' } }), true);
  assert.equal(executionIsDrained({ execution: { status: 'completed' } }), false);
  assert.equal(executionIsDrained({ execution: { controllerQuiescent: true, resourcesReleased: false } }), false);
  assert.equal(executionIsDrained({ execution: { controllerQuiescent: true, resourcesReleased: true } }), true);
});

test('explicit reset can terminate active or unavailable owned simulation without fabricating drain', async () => {
  let terminated = 0;
  const active = { execution: { status: 'active', controllerQuiescent: false, resourcesReleased: false } };
  assert.deepEqual(await terminateForSimulationReset(active, async () => { terminated += 1; }), {
    previousBodyTerminated: true, drainObserved: false, interruptedExecution: true, previousBodyUnavailable: false,
  });
  assert.deepEqual(await terminateForSimulationReset(undefined, async () => { terminated += 1; }), {
    previousBodyTerminated: true, drainObserved: null, interruptedExecution: null, previousBodyUnavailable: true,
  });
  assert.equal(terminated, 2);
  assert.deepEqual(simulationResetObservation({ execution: null }), { drainObserved: true, interruptedExecution: false, previousBodyUnavailable: false });
  await assert.rejects(() => terminateForSimulationReset(active, async () => { throw new Error('Foreign label; termination refused'); }), /Foreign label/);
});

test('failed replacement before or after Docker creation retains exact owned target and earlier termination proof', async () => {
  const tracker = new SimulationBodyTracker(), containers = new Map(), removed = [];
  const remove = async name => {
    if (containers.has(name) && containers.get(name) !== 'owned') throw new Error('Foreign container label');
    const existed = containers.delete(name); removed.push(name);
    return { basis: existed ? 'verified-owned-container-removed' : 'attempted-container-verified-absent' };
  };
  await assert.rejects(() => tracker.terminate(undefined, remove), /TERMINATION_UNVERIFIED/);
  tracker.attempted('fixture-body', 'fixture-run'); containers.set('fixture-body', 'owned');
  const first = await tracker.terminate({ execution: null }, remove);
  // Port/preparation failure occurred before trying a new container. Retry must
  // reuse the real previous proof, not claim an additional process was killed.
  const retry = await tracker.terminate(undefined, remove);
  assert.equal(retry.previousBodyTerminated, true);
  assert.equal(retry.terminationProofReused, true);
  assert.deepEqual(retry.terminationProof, first.terminationProof);
  assert.deepEqual(removed, ['fixture-body']);
  // Docker created a new container but the spawn promise subsequently rejected.
  tracker.attempted('fixture-body-r1', 'fixture-run-r1'); containers.set('fixture-body-r1', 'owned');
  const partialSpawn = await tracker.terminate(undefined, remove);
  assert.equal(partialSpawn.terminationProof.name, 'fixture-body-r1');
  assert.equal(partialSpawn.terminationProofReused, false);
  assert.deepEqual(removed, ['fixture-body', 'fixture-body-r1']);
  // Docker failed before creating its attempted target; a successful query proves absence.
  tracker.attempted('fixture-body-r2', 'fixture-run-r2');
  assert.equal((await tracker.terminate(undefined, remove)).terminationProof.basis, 'attempted-container-verified-absent');
  tracker.attempted('fixture-body-r3', 'fixture-run-r3'); containers.set('fixture-body-r3', 'foreign');
  await assert.rejects(() => tracker.terminate(undefined, remove), /Foreign container label/);
  assert.equal(tracker.current.name, 'fixture-body-r3');
  assert.equal(containers.get('fixture-body-r3'), 'foreign');
});

test('lifecycle binds loopback, requires private bearer token and explicit reset reason', async () => {
  const requests = [];
  const service = await serveSimulationLifecycle({ token, status: () => ({ environment: 'simulation', ready: true }),
    restart: async request => { requests.push(request); return { ready: true, generation: 1, sessionPreserved: true }; } });
  try {
    assert.match(service.baseURL, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal((await fetch(service.baseURL + '/v1/status')).status, 401);
    assert.deepEqual(await (await fetch(service.baseURL + '/v1/status', { headers })).json(), { environment: 'simulation', ready: true });
    assert.equal((await fetch(service.baseURL + '/v1/restart', { method: 'POST', headers, body: '{}' })).status, 400);
    assert.equal((await fetch(service.baseURL + '/v1/restart', { method: 'POST', headers, body: JSON.stringify({ reason: ' ', scene: 'unallowed' }) })).status, 400);
    const response = await fetch(service.baseURL + '/v1/restart', { method: 'POST', headers, body: JSON.stringify({ reason: '  Recovery alternatives exhausted  ', requestedBy: 'native-session-fixture' }) });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).sessionPreserved, true);
    assert.deepEqual(requests, [{ reason: 'Recovery alternatives exhausted', requestedBy: 'native-session-fixture' }]);
  } finally { await service.close(); }
});

test('parallel resets are serialized and failed startup exposes only proven previous-process termination', async () => {
  let release, calls = 0;
  const service = await serveSimulationLifecycle({ token, status: () => ({}), restart: async () => {
    calls += 1;
    if (calls === 1) return new Promise(resolve => { release = resolve; });
    throw Object.assign(new Error('New body startup failed after old owned process removed'), {
      receipt: { environment: 'simulation', ready: false, previousBodyTerminated: true, drainObserved: false,
        interruptedExecution: true, status: 'failed', evidencePreserved: true },
    });
  } });
  const reset = () => fetch(service.baseURL + '/v1/restart', { method: 'POST', headers, body: JSON.stringify({ reason: 'Explicit reset fixture' }) });
  try {
    const first = reset();
    while (!release) await new Promise(resolve => setTimeout(resolve, 5));
    const second = await reset();
    assert.equal(second.status, 409);
    assert.equal((await second.json()).error, 'SIMULATION_RESTART_IN_PROGRESS');
    release({ ready: true });
    assert.equal((await first).status, 200);
    const third = await reset();
    assert.equal(third.status, 500);
    assert.deepEqual((await third.json()).receipt, { environment: 'simulation', ready: false, previousBodyTerminated: true,
      drainObserved: false, interruptedExecution: true, status: 'failed', evidencePreserved: true });
    assert.equal(calls, 2);
  } finally { release?.({ ready: false }); await service.close(); }
});

test('native deployment declares simulation and only its scoped lifecycle capability', () => {
  const patch = nativeRsiPatch({ runDir: '/tmp/test', workspace: '/tmp/test/workspace', backendPort: 28561,
    actorTokenFile: '/tmp/test/actor.token', simulationLifecycle: { baseURL: 'http://127.0.0.1:33001', tokenFile: '/tmp/test/lifecycle.token' } });
  assert.match(patch, /"environment":"simulation"/);
  assert.match(patch, /"simulationLifecycle":\{"baseURL":"http:\/\/127\.0\.0\.1:33001","tokenFile":"\/tmp\/test\/lifecycle.token"\}/);
  assert.doesNotMatch(patch, /admin-auth|0\.0\.0\.0/);
});
