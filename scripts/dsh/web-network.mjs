import { execFileSync } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { isIP } from 'node:net';

function privateV4(address) {
  if (isIP(address) !== 4) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 10 || a === 172 && b >= 16 && b <= 31 || a === 192 && b === 168;
}
function tailscaleV4(address) {
  if (isIP(address) !== 4) return false;
  const [a, b] = address.split('.').map(Number);
  return a === 100 && b >= 64 && b <= 127;
}

/** The upstream trust fence requires canonical bare host[:port] authorities. */
export function webAuthority(value, port) {
  let parsed;
  try { parsed = new URL('http://' + value); } catch { throw new Error('Invalid --trusted-host authority'); }
  const explicitPort = parsed.port || new URL('https://' + value).port;
  const canonical = parsed.hostname + (explicitPort ? ':' + explicitPort : '');
  if (canonical !== value.toLowerCase() || /[*\s]/.test(value)
    || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash
    || explicitPort && Number(explicitPort) !== port) {
    throw new Error('--trusted-host must be a canonical host or host:' + port + ' (no URL, wildcard or other port)');
  }
  return parsed.hostname + ':' + port;
}

export function tailscaleIdentity() {
  try {
    const status = JSON.parse(execFileSync('tailscale', ['status', '--json'], {
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 4 * 1024 * 1024,
    }));
    // Never retain other peers, identities or account data in the launch report.
    if (status.BackendState !== 'Running') return undefined;
    const addresses = status.TailscaleIPs?.filter(address => tailscaleV4(address)) ?? [];
    const dnsName = status.Self?.DNSName?.replace(/\.$/, '');
    let dnsResolved = false;
    if (dnsName) try {
      const resolved = execFileSync('getent', ['ahostsv4', dnsName], {
        encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
      });
      dnsResolved = resolved.split('\n').some(row => addresses.includes(row.trim().split(/\s+/)[0]));
    } catch { /* An advertised MagicDNS name does not prove this host resolves it. */ }
    return { dnsName, dnsResolved, addresses };
  } catch { return undefined; }
}

/** Explicit deployment composition, not a proxy or an upstream auth bypass. */
export function resolveWebNetwork({ port = 8889, webAccess = 'local', trustedHosts = [] }, {
  interfaces = networkInterfaces(), tailscale = webAccess === 'lan' ? tailscaleIdentity() : undefined,
} = {}) {
  if (!['local', 'lan'].includes(webAccess)) throw new Error('--web-access must be local or lan');
  if (webAccess === 'local' && trustedHosts.length) throw new Error('--trusted-host requires --web-access lan');
  const entries = [{ label: 'Local', authority: '127.0.0.1:' + port }];
  const add = (label, host) => {
    const authority = webAuthority(host, port);
    if (!entries.some(entry => entry.authority === authority)) entries.push({ label, authority });
  };
  if (webAccess === 'lan') {
    for (const [name, records] of Object.entries(interfaces)) {
      // Container/VM bridges are not user-facing LAN entry points. Never derive
      // trust from arbitrary public addresses merely because an interface exists.
      if (/^(docker|br-|veth|virbr|vmnet|vboxnet|lo$)/.test(name)) continue;
      for (const record of records ?? []) {
        if (record.internal || record.family !== 'IPv4' && record.family !== 4) continue;
        if (name.startsWith('tailscale') && tailscaleV4(record.address)) add('Tailscale', record.address);
        else if (privateV4(record.address)) add('LAN (' + name + ')', record.address);
      }
    }
    for (const address of tailscale?.addresses ?? []) if (tailscaleV4(address)) add('Tailscale', address);
    if (tailscale?.dnsName && tailscale.dnsResolved) add('Tailscale DNS', tailscale.dnsName);
    for (const authority of trustedHosts) add('Configured host', authority);
  }
  return {
    access: webAccess, bindHost: webAccess === 'lan' ? '0.0.0.0' : '127.0.0.1', port,
    trustedHosts: entries.slice(1).map(entry => entry.authority),
    entries: entries.map(entry => ({ ...entry, rootUrl: 'http://' + entry.authority + '/' })),
    bodyBindHost: '127.0.0.1', authentication: 'native-dsh-launch-token-and-signed-cookie',
  };
}

export function webNetworkPatch(network) {
  // 0.2.2-rc.5's CLI deliberately rejects --host 0.0.0.0, while its supported
  // webserver Config allows it. Override that ordinary deployment row, retaining
  // the shipped compression settings. Pin exact authorities rather than the
  // web-app default's all-interface list (which includes bridges/public IPs).
  return [
    { id: 'webserver', config: { host: network.bindHost, port: network.port,
      compression: 'gzip', compressionLevel: 1, compressionThresholdBytes: 1024 } },
    { id: 'connection', config: { trustedHosts: network.trustedHosts } },
  ].map(row => '- ' + JSON.stringify(row)).join('\n') + '\n';
}

export function browserEntries(network, launchUrl) {
  const launch = new URL(launchUrl);
  const token = launch.searchParams.get('token');
  if (!token || launch.searchParams.getAll('token').length !== 1) throw new Error('Native DSH launch token unavailable');
  return network.entries.map(entry => {
    const authenticated = new URL(entry.rootUrl);
    authenticated.searchParams.set('token', token);
    return { ...entry, authenticatedUrl: authenticated.href };
  });
}

export function printBrowserEntries(entries, output = console.log) {
  output('[ClawSpine] Browser ready. First visit to each address: open its native DSH authentication link below.');
  for (const entry of entries) {
    output('  ' + entry.label + ': ' + entry.authenticatedUrl);
    output('    Bookmark after authentication: ' + entry.rootUrl);
  }
  output('[ClawSpine] No robot/session URL fragments needed. Only Web UI is network-facing; the body backend remains on 127.0.0.1.');
  output('[ClawSpine] Authentication links grant this coding session access; share only with trusted users. LAN HTTP is unencrypted; Tailscale encrypts its transport.');
}
