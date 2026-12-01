/**
 * Unix Domain Socket NDJSON BodyClient supervising the persistent PiPER Body Daemon.
 * Implements the ClawSpine v2 BodyClient contract from @clawspine/dsh-runtime/body-protocol.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const daemonScript = fileURLToPath(new URL('./daemon.py', import.meta.url));

function decodeImage(raw) {
  if (!raw || typeof raw.dataBase64 !== 'string') return undefined;
  return {
    camera: raw.camera ?? 'main',
    mediaType: raw.mediaType ?? 'image/jpeg',
    bytes: Buffer.from(raw.dataBase64, 'base64'),
    ...(raw.width ? { width: raw.width } : {}),
    ...(raw.height ? { height: raw.height } : {}),
    ...(raw.capturedAtMs ? { capturedAtMs: raw.capturedAtMs } : {}),
  };
}

export async function createPiperBodyClient({
  python = 'python3',
  robotId,
  arms,
  serial = '',
  urdfPath = '',
  spacingM = 0.63,
  workspace = '',
  mock = false,
  socketPath,
}) {
  // macOS enforces a 104-byte AF_UNIX sun_path limit; keep the socket path short and user-private.
  const baseTmp = process.platform !== 'win32' && tmpdir().length > 24 ? '/tmp' : tmpdir();
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'u';
  const sockDir = join(baseTmp, `csp-${uid}`);
  await mkdir(sockDir, { recursive: true, mode: 0o700 });
  const tag = Math.random().toString(36).slice(2, 6);
  const sock = socketPath ?? join(sockDir, `p-${process.pid}-${tag}.sock`);

  const argv = [
    daemonScript,
    '--socket', sock,
    '--robot-id', robotId,
    '--arms-json', JSON.stringify(arms),
    '--spacing-m', String(spacingM),
    ...(serial ? ['--serial', serial] : []),
    ...(urdfPath ? ['--urdf', urdfPath] : []),
    ...(workspace ? ['--workspace', workspace] : []),
    ...(mock ? ['--mock'] : []),
  ];

  const proc = spawn(python, argv, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderrTail = '';
  proc.stderr?.on('data', chunk => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
  });

  // Wait for daemon socket to become connectable.
  const startDeadline = Date.now() + 12_000;
  let conn;
  while (Date.now() < startDeadline) {
    if (proc.exitCode !== null) {
      throw new Error(`PiPER daemon exited early (code ${proc.exitCode}): ${stderrTail}`);
    }
    if (existsSync(sock)) {
      try {
        conn = await new Promise((resolve, reject) => {
          const s = net.createConnection(sock);
          s.once('connect', () => resolve(s));
          s.once('error', reject);
        });
        break;
      } catch {
        // retry briefly while socket binds
      }
    }
    await new Promise(r => setTimeout(r, 80));
  }
  if (!conn) {
    proc.kill('SIGTERM');
    throw new Error(`Timed out waiting for PiPER daemon socket ${sock}: ${stderrTail}`);
  }

  let nextId = 0;
  const pending = new Map();
  const subscribers = new Set();
  let buffer = '';

  conn.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.event) {
        const ev = msg.event;
        if (ev.image) ev.image = decodeImage(ev.image);
        for (const fn of subscribers) {
          try {
            fn(ev);
          } catch {
            /* isolate subscriber errors */
          }
        }
        continue;
      }
      const entry = pending.get(msg.id);
      if (!entry) continue;
      pending.delete(msg.id);
      if (msg.ok) entry.resolve(msg.result);
      else entry.reject(new Error(msg.error ?? 'Daemon RPC error'));
    }
  });

  conn.on('close', () => {
    for (const entry of pending.values()) entry.reject(new Error('PiPER daemon connection closed'));
    pending.clear();
  });

  const rpc = (method, params = {}, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Aborted'));
    const id = ++nextId;
    const onAbort = () => {
      pending.delete(id);
      reject(new Error('Aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    pending.set(id, {
      resolve: val => { signal?.removeEventListener('abort', onAbort); resolve(val); },
      reject: err => { signal?.removeEventListener('abort', onAbort); reject(err); },
    });
    conn.write(`${JSON.stringify({ id, method, params })}\n`);
  });

  return {
    manifest: () => rpc('manifest'),
    state: () => rpc('state'),
    look: async args => {
      const res = await rpc('look', args ?? {});
      const images = (res.images ?? []).map(decodeImage).filter(Boolean);
      return { ...res, images };
    },
    check: plan => rpc('check', plan),
    startGoal: (skill, params, options) => rpc('startGoal', { skill, params, ...(options?.deadlineMs ? { deadlineMs: options.deadlineMs } : {}) }),
    awaitGoal: async (goalId, waitMs, signal) => {
      try {
        const res = await rpc('awaitGoal', { goalId, waitMs }, signal);
        return { ...res, ...(res.image ? { image: decodeImage(res.image) } : {}) };
      } catch (err) {
        if (signal?.aborted) {
          const state = await rpc('state');
          const active = (state.activeGoals ?? []).find(g => g.id === goalId);
          return {
            goal: active ?? { id: goalId, skill: 'unknown', params: {}, resources: [], epoch: 0, status: 'running' },
            state,
            waitEndedBy: 'attention',
          };
        }
        throw err;
      }
    },
    cancelGoal: goalId => rpc('cancelGoal', { goalId }),
    attention: (goalId, policy) => rpc('attention', { goalId, policy }),
    stop: options => rpc('stop', options ?? {}),
    resume: options => rpc('resume', options ?? {}),
    watch: spec => rpc('watch', spec),
    unwatch: id => rpc('unwatch', { id }),
    subscribe: onEvent => {
      subscribers.add(onEvent);
      return () => { subscribers.delete(onEvent); };
    },
    async dispose() {
      subscribers.clear();
      try { conn.destroy(); } catch {}
      if (proc.exitCode === null) {
        proc.kill('SIGTERM');
        await new Promise(r => setTimeout(r, 200));
      }
      await rm(sock, { force: true }).catch(() => {});
    },
  };
}
