import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { openDashboard, shouldOpenDashboard } from '../scripts/dsh/open-dashboard.mjs';
import { rsiOptions } from '../scripts/launch_dsh_rsi.mjs';

test('desktop startup opens by default; headless and SSH do not hijack a local browser', () => {
  assert.equal(shouldOpenDashboard('auto', { DISPLAY: ':0' }, 'linux'), true);
  assert.equal(shouldOpenDashboard('auto', { WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), true);
  assert.equal(shouldOpenDashboard('auto', {}, 'linux'), false);
  assert.equal(shouldOpenDashboard('auto', { DISPLAY: ':10', SSH_CONNECTION: 'remote' }, 'linux'), false);
  assert.equal(shouldOpenDashboard('always', { SSH_TTY: '/dev/pts/2' }, 'linux'), true);
  assert.equal(shouldOpenDashboard('never', { DISPLAY: ':0' }, 'linux'), false);
  assert.equal(rsiOptions([]).browserOpen, 'auto');
  assert.equal(rsiOptions(['--open']).browserOpen, 'always');
  assert.equal(rsiOptions(['--no-open']).browserOpen, 'never');
  assert.throws(() => rsiOptions(['--open', '--no-open']));
});

test('desktop opener receives the authenticated local root as one non-shell argument', async () => {
  let captured;
  const result = await openDashboard([{ label: 'Local', authenticatedUrl: 'http://127.0.0.1:8889/?token=private-fixture' }], {
    mode: 'always', platform: 'linux', env: { DISPLAY: ':0' }, output: () => {},
    spawnProcess: (file, args, options) => {
      captured = { file, args, options };
      const child = Object.assign(new EventEmitter(), { unref() {} });
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    },
  });
  assert.equal(result.launched, true);
  assert.equal(captured.file, 'xdg-open');
  assert.deepEqual(captured.args, ['http://127.0.0.1:8889/?token=private-fixture']);
  assert.equal(captured.options.shell, undefined);
  assert.equal(captured.options.stdio, 'ignore');
});

test('a missing desktop opener is nonfatal and logs no private URL', async () => {
  const output = [];
  const result = await openDashboard([{ label: 'Local', authenticatedUrl: 'http://127.0.0.1:8889/?token=do-not-log' }], {
    mode: 'always', platform: 'linux', output: line => output.push(line),
    spawnProcess: () => {
      const child = Object.assign(new EventEmitter(), { unref() {} });
      queueMicrotask(() => child.emit('error', new Error('ENOENT')));
      return child;
    },
  });
  assert.equal(result.launched, false);
  assert.doesNotMatch(output.join(''), /do-not-log/);
});
