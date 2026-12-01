import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

export function executionIsDrained(observation) {
  if (!observation || typeof observation !== 'object') return false;
  const execution = observation.execution;
  return execution === null || execution?.status === 'idle'
    || execution?.controllerQuiescent === true && execution?.resourcesReleased === true;
}

/** Explicit simulation reset may terminate an undrained/unresponsive simulator.
 * Its process cessation is different evidence from physically measured drain. */
export function simulationResetObservation(observation) {
  const drainObserved = observation ? executionIsDrained(observation) : null;
  return { drainObserved, previousBodyUnavailable: !observation,
    interruptedExecution: observation ? !drainObserved : null };
}

export async function terminateForSimulationReset(observation, terminateOwnedBody) {
  // The supplied launcher operation verifies its exact run label and completes
  // Docker stop + removal. Failed termination must never emit a true proof.
  await terminateOwnedBody();
  return { ...simulationResetObservation(observation), previousBodyTerminated: true };
}

/** Track attempted container names before Docker returns; keep verified absence
 * across a failed replacement so retry does not forget already-proven cessation. */
export class SimulationBodyTracker {
  current;
  terminationProof;
  attempted(name, bodyRunId) { this.current = { name, bodyRunId }; }
  async terminate(observation, removeOwnedBody) {
    const reused = !this.current;
    if (this.current) {
      const target = this.current;
      const evidence = await removeOwnedBody(target.name);
      this.terminationProof = { ...target, basis: evidence.basis, verifiedAt: new Date().toISOString() };
      this.current = undefined;
    }
    if (!this.terminationProof) throw new Error('SIMULATION_BODY_TERMINATION_UNVERIFIED');
    return { ...simulationResetObservation(observation), previousBodyTerminated: true,
      terminationProof: { ...this.terminationProof }, terminationProofReused: reused };
  }
}

/** A private launcher capability. This is not a robot/body network listener. */
export async function serveSimulationLifecycle({ token, status, restart }) {
  if (typeof token !== 'string' || token.length < 32) throw new Error('Private lifecycle token required');
  let active;
  const authorized = req => {
    const supplied = Buffer.from(req.headers.authorization ?? ''), expected = Buffer.from('Bearer ' + token);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  };
  const server = createServer(async (req, res) => {
    const reply = (code, value) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
    if (!authorized(req)) return reply(401, { error: 'UNAUTHORIZED' });
    if (req.method === 'GET' && req.url === '/v1/status') return reply(200, status());
    if (req.method !== 'POST' || req.url !== '/v1/restart') return reply(404, { error: 'NOT_FOUND' });
    if (active) return reply(409, { error: 'SIMULATION_RESTART_IN_PROGRESS' });
    let bytes = '';
    try {
      for await (const chunk of req) { bytes += chunk; if (Buffer.byteLength(bytes) > 8192) return reply(413, { error: 'REQUEST_TOO_LARGE' }); }
      const value = JSON.parse(bytes);
      if (!value || typeof value.reason !== 'string' || !value.reason.trim() || value.reason.length > 4096
        || value.requestedBy !== undefined && (typeof value.requestedBy !== 'string' || value.requestedBy.length > 1024)
        || Object.keys(value).some(key => !['reason', 'requestedBy'].includes(key))) return reply(400, { error: 'EXPLICIT_RESTART_REASON_REQUIRED' });
      // Reserve synchronously before calling asynchronous drain/restart code.
      if (active) return reply(409, { error: 'SIMULATION_RESTART_IN_PROGRESS' });
      active = Promise.resolve().then(() => restart({ reason: value.reason.trim(), requestedBy: value.requestedBy }));
      try { reply(200, await active); }
      catch (error) { reply(error?.code === 'SIMULATION_NOT_READY' ? 503 : 500, { error: String(error?.code ?? 'SIMULATION_RESTART_FAILED'), message: String(error?.message ?? 'Restart failed'),
        ...(error?.receipt && typeof error.receipt === 'object' ? { receipt: error.receipt } : {}) }); }
      finally { active = undefined; }
    } catch { reply(400, { error: 'INVALID_JSON_REQUEST' }); }
  });
  server.requestTimeout = 20_000;
  server.headersTimeout = 10_000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    baseURL: 'http://127.0.0.1:' + server.address().port,
    close: async () => { const closed = new Promise(resolve => server.close(resolve)); server.closeIdleConnections(); await active?.catch(() => {}); await closed; },
  };
}
