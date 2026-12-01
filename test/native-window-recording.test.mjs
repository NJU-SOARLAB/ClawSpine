import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateWindowOptions, validateComponentPreviewUrl, chromeArguments, candidateX11Windows } from '../scripts/dsh/native-window-recording.mjs';

test('only the fixed local DSH origin or an explicit blank component probe is accepted', () => {
  const input = { launchUrl: 'http://127.0.0.1:8889/?token=fixture#clawspine-agent=robot-agent', output: '/tmp/new-video' };
  assert.equal(validateWindowOptions(input).width, 2560);
  assert.equal(validateWindowOptions(input).height, 1440);
  const selected = new URL(validateWindowOptions({ ...input, sessionId: 'native-main', robotId: 'g1-sim' }).launchUrl);
  assert.equal(selected.search, '?token=fixture');
  assert.equal(selected.hash, '#clawspine-session=native-main&clawspine-robot=g1-sim');
  assert.equal(validateWindowOptions({ ...input, launchUrl: 'about:blank' }).launchUrl, 'about:blank');
  for (const launchUrl of ['https://example.com', 'http://127.0.0.1:37918/', 'http://user:password@127.0.0.1:8889/', 'file:///etc/passwd']) {
    assert.throws(() => validateWindowOptions({ ...input, launchUrl }));
  }
  for (const output of ['/', './video']) assert.throws(() => validateWindowOptions({ ...input, output }));
});

test('Chrome starts with a fresh profile and blank app, not auth URL, user browser, audio or GPU encoding', () => {
  const args = chromeArguments('/tmp/clawspine-dsh-video-fresh', 2560, 1440);
  assert.ok(args.includes('--user-data-dir=/tmp/clawspine-dsh-video-fresh'));
  assert.ok(args.includes('--app=about:blank'));
  assert.ok(args.includes('--disable-gpu'));
  assert.ok(args.includes('--window-size=2560,1440'));
  assert.ok(!args.join(' ').includes('token='));
  assert.ok(!args.includes('--no-sandbox'));
});

test('an isolated native deployment on another port must be explicitly selected', () => {
  const input = { launchUrl: 'http://127.0.0.1:8891/?token=fixture', output: '/tmp/dojo-video' };
  assert.throws(() => validateWindowOptions(input));
  assert.equal(new URL(validateWindowOptions({ ...input, allowedOrigins: ['http://127.0.0.1:8891'] }).launchUrl).port, '8891');
  assert.throws(() => validateWindowOptions({ ...input, allowedOrigins: ['http://127.0.0.1:8892'] }));
});

test('root-entry smoke leaves fragments empty and requires explicit remote deployment selection', () => {
  const local = validateWindowOptions({ launchUrl: 'http://127.0.0.1:8889/?token=fixture', output: '/tmp/root-entry-smoke' });
  assert.equal(new URL(local.launchUrl).hash, '');
  const launchUrl = 'http://172.31.1.47:8889/?token=fixture';
  assert.throws(() => validateWindowOptions({ launchUrl, output: '/tmp/root-entry-smoke' }));
  const remote = validateWindowOptions({ launchUrl, allowedOrigins: ['http://172.31.1.47:8889'], output: '/tmp/root-entry-smoke' });
  assert.equal(new URL(remote.launchUrl).hash, '');
  assert.throws(() => validateWindowOptions({ launchUrl, allowedOrigins: ['http://198.51.100.76:8889'], output: '/tmp/root-entry-smoke' }));
});

test('X11 candidates exclude root and small utility windows', () => {
  const tree = `xwininfo: Window id: 0x50d (the root window) (has no name)\n  0x200003 "Chrome": ("chrome" "Google-chrome")  2560x1440+0+0 +0+0\n  0x200007 "utility": () 10x10+0+0 +0+0\n  0x200009 "other": () 1200x800-1+0 +-1+0`;
  assert.deepEqual(candidateX11Windows(tree), ['0x200003', '0x200009']);
});

test('component preview navigation stays in its owned blank profile on a separate loopback port', () => {
  assert.equal(validateComponentPreviewUrl('about:blank', 'http://127.0.0.1:39125/'), 'http://127.0.0.1:39125/');
  assert.throws(() => validateComponentPreviewUrl('http://127.0.0.1:8889/', 'http://127.0.0.1:39125/'));
  for (const target of ['http://127.0.0.1:8889/', 'http://localhost:39125/', 'https://127.0.0.1:39125/',
    'http://127.0.0.1:39125/secret', 'http://127.0.0.1:39125/?token=secret', 'http://127.0.0.1:39125/#session', 'file:///tmp/index.html']) {
    assert.throws(() => validateComponentPreviewUrl('about:blank', target));
  }
  assert.ok(chromeArguments('/tmp/fresh-component', 1440, 1100, true).includes('--enable-unsafe-swiftshader'));
  assert.throws(() => validateWindowOptions({ launchUrl: 'http://127.0.0.1:8889/', output: '/tmp/component', softwareWebGL: true }));
});
