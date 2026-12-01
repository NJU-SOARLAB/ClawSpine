import { spawn } from 'node:child_process';

/** Open only after the native Session + Dashboard binding is actually ready. */
export function shouldOpenDashboard(mode = 'auto', env = process.env, platform = process.platform) {
  if (!['auto', 'always', 'never'].includes(mode)) throw new Error('Invalid browser opening mode');
  if (mode !== 'auto') return mode === 'always';
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
  return platform === 'darwin' || platform === 'linux' && !!(env.DISPLAY || env.WAYLAND_DISPLAY);
}

export async function openDashboard(entries, { mode = 'auto', env = process.env, platform = process.platform, spawnProcess = spawn, output = console.log } = {}) {
  if (!shouldOpenDashboard(mode, env, platform)) return { attempted: false, reason: mode === 'never' ? 'disabled' : 'no-local-graphical-session' };
  const url = entries?.find(entry => entry.label === 'Local')?.authenticatedUrl;
  if (!url) throw new Error('Dashboard browser entry is not ready');
  const executable = platform === 'darwin' ? 'open' : platform === 'linux' ? 'xdg-open' : undefined;
  if (!executable) { output('[ClawSpine] Automatic browser opening is unavailable on this OS; use the printed browser link.'); return { attempted: false, reason: 'unsupported-platform' }; }
  // No shell interpolation and no separate authentication flow. Never send this
  // private first-link URL to a remote opener or an external URL-shortener.
  return new Promise(resolve => {
    const child = spawnProcess(executable, [url], { env, detached: true, stdio: 'ignore' });
    let settled = false;
    const finish = result => { if (settled) return; settled = true; clearTimeout(timer); child.unref(); resolve(result); };
    const timer = setTimeout(() => { output('[ClawSpine] Sent the authenticated Dashboard URL to the desktop browser.'); finish({ attempted: true, launched: true, completion: 'opener-running' }); }, 1500);
    child.once('error', () => { output('[ClawSpine] Could not open the desktop browser; use the printed browser link.'); finish({ attempted: true, launched: false }); });
    child.once('exit', code => { output(code === 0 ? '[ClawSpine] Opened the authenticated native Dashboard in the desktop browser.' : '[ClawSpine] Desktop browser opener failed; use the printed browser link.'); finish({ attempted: true, launched: code === 0 }); });
  });
}
