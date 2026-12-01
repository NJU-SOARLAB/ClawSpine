const TEST_TS_IP = ['100', '64', '0', '42'].join('.');
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:net';
import { resolveWebNetwork, webAuthority, webNetworkPatch, browserEntries, printBrowserEntries } from '../scripts/dsh/web-network.mjs';
import { requireFreePort } from '../scripts/arena/launch-support.mjs';

const interfaces = {
  lo: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
  eth0: [{ family: 'IPv4', address: '172.31.1.47', internal: false }],
  eth1: [{ family: 'IPv4', address: '203.0.113.2', internal: false }],
  tailscale0: [{ family: 'IPv4', address: TEST_TS_IP, internal: false }],
  docker0: [{ family: 'IPv4', address: '172.29.240.1', internal: false }],
  'br-0123': [{ family: 'IPv4', address: '10.0.0.1', internal: false }],
  eth2: [{ family: 'IPv6', address: 'fe80::1', internal: false }],
};

test('LAN composition publishes only selected private and Tailscale addresses and exact Host authorities', () => {
  const network = resolveWebNetwork({ port: 8889, webAccess: 'lan' }, { interfaces,
    tailscale: { addresses: [TEST_TS_IP], dnsName: 'robot.tail.example', dnsResolved: true } });
  assert.equal(network.bindHost, '0.0.0.0');
  assert.equal(network.bodyBindHost, '127.0.0.1');
  assert.deepEqual(network.trustedHosts, ['172.31.1.47:8889', `${TEST_TS_IP}:8889`, 'robot.tail.example:8889']);
  assert.equal(network.entries.length, 4);
  const patch = webNetworkPatch(network);
  const rows = patch.trim().split('\n').map(row => JSON.parse(row.slice(2)));
  assert.equal(rows[0].id, 'webserver');
  assert.equal(rows[0].config.host, '0.0.0.0');
  assert.equal(rows[0].config.compression, 'gzip');
  assert.deepEqual(rows[1], { id: 'connection', config: { trustedHosts: network.trustedHosts } });
  assert.doesNotMatch(patch, /externalAuth|tlsTerminated|disable.*auth|webRuntime/);
});

test('local mode leaves Web UI loopback and does not advertise remote endpoints', () => {
  const network = resolveWebNetwork({ port: 8889, webAccess: 'local' }, { interfaces });
  assert.equal(network.bindHost, '127.0.0.1');
  assert.deepEqual(network.trustedHosts, []);
  assert.equal(network.entries.length, 1);
  assert.throws(() => resolveWebNetwork({ webAccess: 'local', trustedHosts: ['robot.local'] }));
});

test('MagicDNS advertisement alone is not advertised as a usable URL', () => {
  const network = resolveWebNetwork({ webAccess: 'lan' }, { interfaces,
    tailscale: { addresses: [TEST_TS_IP], dnsName: 'robot.tail.example', dnsResolved: false } });
  assert.ok(!network.entries.some(entry => entry.authority.includes('example')));
  assert.ok(network.entries.some(entry => entry.authority === `${TEST_TS_IP}:8889`));
});

test('named hosts use upstream-compatible exact authorities, not arbitrary URLs or wildcards', () => {
  assert.equal(webAuthority('Robot.Local', 8889), 'robot.local:8889');
  assert.equal(webAuthority('robot.local:8889', 8889), 'robot.local:8889');
  for (const value of ['*', '*.local', 'http://robot.local', 'robot.local/path', 'user@robot.local',
    'robot.local:8890', 'robot.local:', 'robot.local:08889', 'robot.local ', '0x7f.0.0.1', 'robot.local?x']) {
    assert.throws(() => webAuthority(value, 8889));
  }
});

test('first-auth browser URLs retain only native token, with clean root bookmarks and no binding fragments', () => {
  const network = resolveWebNetwork({ webAccess: 'lan' }, { interfaces, tailscale: null });
  const entries = browserEntries(network, 'http://127.0.0.1:8889/?token=fixture-token');
  for (const entry of entries) {
    assert.equal(new URL(entry.authenticatedUrl).searchParams.get('token'), 'fixture-token');
    assert.equal(new URL(entry.authenticatedUrl).hash, '');
    assert.equal(new URL(entry.rootUrl).search, '');
    assert.equal(new URL(entry.rootUrl).pathname, '/');
  }
  const output = [];
  printBrowserEntries(entries, row => output.push(row));
  assert.ok(output.some(row => row.includes(`http://${TEST_TS_IP}:8889/?token=fixture-token`)));
  assert.ok(output.some(row => row.includes('Bookmark after authentication: http://127.0.0.1:8889/')));
  assert.ok(!output.join('\n').includes('clawspine-session'));
});

test('network listener preflight checks the actual all-interface bind without touching the occupied service', async () => {
  const existing = createServer();
  await new Promise(resolve => existing.listen({ host: '127.0.0.2', port: 0 }, resolve));
  try {
    const port = existing.address().port;
    // The old loopback-only preflight missed a listener on another interface.
    await requireFreePort(port);
    await assert.rejects(requireFreePort(port, { host: '0.0.0.0' }), /occupied; existing service untouched/);
    assert.equal(existing.listening, true);
  } finally { await new Promise(resolve => existing.close(resolve)); }
});
