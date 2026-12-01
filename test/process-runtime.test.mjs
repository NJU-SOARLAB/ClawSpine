import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { OwnedProcessRuntime, processInvocation } from '../scripts/rsi/process-runtime.mjs';

async function until(predicate, label) {
  const end = Date.now() + 5_000;
  while (!predicate()) {
    assert.ok(Date.now() < end, label);
    await delay(25);
  }
}

function fixture(t, options = {}) {
  const runDir = mkdtempSync(join(tmpdir(), 'clawspine-owned-process-'));
  const runtime = new OwnedProcessRuntime({ runDir, python: process.execPath, environment: {}, cwd: runDir,
    terminateTimeoutMs: 150, killTimeoutMs: 3_000, ...options });
  const attempted = new Set();
  t.after(async () => {
    for (const name of attempted) {
      try { await runtime.remove(name); }
      catch (error) { if (!error.message.includes('not owned')) throw error; }
    }
    rmSync(runDir, { recursive: true, force: true });
  });
  return { runDir, runtime, start: (name, script) => {
    attempted.add(name);
    return runtime.start(name, [], ['--eval', script]);
  } };
}

test('process invocation maps exact mount roots/prefixes into a per-worker cache and module path', t => {
  const { runDir } = fixture(t);
  const invocation = processInvocation([
    '--mount', `type=bind,src=${runDir}/snapshot,dst=/modules/vla_isaac,readonly`,
    '--mount', `type=bind,src=${runDir}/output,dst=/output`,
    '--env', 'PYTHONPATH=/modules:/workspace',
  ], ['/modules/vla_isaac/serve.py', '--output-dir=/output/frames', '/output-other'], {
    runDir, python: process.execPath, environment: { DISPLAY: ':0', PYTHONPATH: '/provided-modules' },
  });
  assert.deepEqual(invocation.args, [join(runDir, 'snapshot/serve.py'), `--output-dir=${runDir}/output/frames`, '/output-other']);
  assert.equal(invocation.env.PYTHONPATH, `${runDir}:/workspace:/provided-modules`);
  assert.equal(invocation.env.XDG_CACHE_HOME, join(runDir, 'cache'));
  assert.equal(invocation.env.DISPLAY, undefined);
});

test('owns one detached group, logs both streams, and verifies cleanup', async t => {
  const { runDir, runtime, start } = fixture(t);
  const result = await start('body', 'console.log("stdout-ready"); console.error("stderr-ready"); setInterval(() => {}, 1000);');
  assert.ok(result.pid > 0);
  assert.equal(runtime.running('body'), true);
  await until(() => readFileSync(join(runDir, 'body.log'), 'utf8').includes('stderr-ready'), 'both log streams written');
  assert.match(readFileSync(join(runDir, 'body.log'), 'utf8'), /stdout-ready/);
  const receipt = await runtime.remove('body');
  assert.match(receipt.basis, /^verified-owned-process-group-/);
  assert.equal(runtime.running('body'), false);
});

test('ENOENT retains a verified never-started attempt without signaling an invalid PID', async t => {
  const { runtime, start } = fixture(t, { python: '/nonexistent/clawspine-test-isaac-python' });
  await assert.rejects(start('missing', 'process.exit(0)'), /Could not start isolated Isaac process/);
  assert.equal(runtime.running('missing'), false);
  assert.deepEqual(await runtime.remove('missing'), { basis: 'verified-owned-process-never-started', pid: null });
});

test('log opening fails before spawn and preserves an existing log', async t => {
  const { runDir, runtime, start } = fixture(t);
  const marker = join(runDir, 'must-not-spawn');
  writeFileSync(join(runDir, 'body.log'), 'existing evidence');
  await assert.rejects(start('body', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned')`), { code: 'EEXIST' });
  assert.equal(existsSync(marker), false);
  assert.equal(readFileSync(join(runDir, 'body.log'), 'utf8'), 'existing evidence');
  assert.equal(runtime.running('body'), false);
  assert.deepEqual(await runtime.remove('body'), { basis: 'verified-owned-process-never-started', pid: null });
});

test('log directory/open errors do not leave an unhandled stream error or launch a body', async t => {
  const { runDir, runtime, start } = fixture(t);
  mkdirSync(join(runDir, 'body.log'));
  await assert.rejects(start('body', 'setInterval(() => {}, 1000)'), { code: 'EEXIST' });
  assert.deepEqual(await runtime.remove('body'), { basis: 'verified-owned-process-never-started', pid: null });
});

test('duplicate starts and unknown removal never replace or target another process', async t => {
  const { runtime, start } = fixture(t);
  await start('body', 'setInterval(() => {}, 1000)');
  await assert.rejects(start('body', 'process.exit(0)'), /Duplicate owned body process/);
  await assert.rejects(runtime.remove('foreign'), /not owned/);
  assert.equal(runtime.running('body'), true);
  const [first, second] = await Promise.all([runtime.remove('body'), runtime.remove('body')]);
  assert.deepEqual(first, second);
});

test('cleanup handles a normally exited leader', async t => {
  const { runtime, start } = fixture(t);
  await start('body', 'process.exit(0)');
  await until(() => !runtime.running('body'), 'body exits');
  assert.match((await runtime.remove('body')).basis, /^verified-owned-process-group-/);
});

test('removing one owned worker leaves another worker running', async t => {
  const first = fixture(t), second = fixture(t);
  const [a, b] = await Promise.all([
    first.start('body', 'setInterval(() => {}, 1000)'),
    second.start('body', 'setInterval(() => {}, 1000)'),
  ]);
  assert.notEqual(a.pid, b.pid);
  assert.notEqual(first.runDir, second.runDir);
  await first.runtime.remove('body');
  assert.equal(second.runtime.running('body'), true);
  assert.doesNotThrow(() => process.kill(b.pid, 0));
});

test('cleanup kills orphan descendants after their leader exits, including SIGTERM-resistant children', { skip: process.platform !== 'linux' }, async t => {
  const { runDir, runtime, start } = fixture(t);
  const pidFile = join(runDir, 'descendant.pid'), readyFile = join(runDir, 'descendant.ready');
  const childCode = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(readyFile)}, 'ready'); setInterval(() => {}, 1000);`;
  await start('wrapper', `const child = require('node:child_process').spawn(process.execPath, ['--eval', ${JSON.stringify(childCode)}], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid)); child.unref();`);
  await until(() => existsSync(readyFile) && !runtime.running('wrapper'), 'leader exited but descendant ready');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.doesNotThrow(() => process.kill(pid, 0));
  const receipt = await runtime.remove('wrapper');
  assert.match(receipt.basis, /^verified-owned-process-group-/);
  // A terminated orphan can remain as a zombie until host PID 1 reaps it. It
  // must no longer execute; a still-running orphan is never a clean receipt.
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
    assert.ok(state === 'Z' || state === 'X', `descendant ${pid} still executing: ${state}`);
    assert.ok(receipt.remainingZombiePids.includes(pid));
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
});
