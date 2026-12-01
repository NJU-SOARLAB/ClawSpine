import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** Use the same body entrypoint inside a scheduler-owned Isaac container.
 * This is lifecycle isolation, NOT a filesystem/security sandbox. */
export function processInvocation(mounts, args, { runDir, cacheDir, python, environment }) {
  const paths = [], additions = {};
  for (let i = 0; i < mounts.length; i += 2) {
    const [flag, value] = mounts.slice(i, i + 2);
    if (flag === '--mount') {
      const fields = Object.fromEntries(value.split(',').map(part => part.split('=')));
      if (fields.type !== 'bind' || !fields.src || !fields.dst) throw new Error('Expected an explicit body bind mapping');
      paths.push([fields.dst, fields.src]);
    } else if (flag === '--env') {
      const split = value.indexOf('=');
      additions[value.slice(0, split)] = value.slice(split + 1);
    } else throw new Error('Unsupported process-runtime mapping');
  }
  paths.sort((a, b) => b[0].length - a[0].length);
  const map = value => {
    for (const [target, source] of paths) if (value === target || value.startsWith(target + '/')) return source + value.slice(target.length);
    return value;
  };
  const cache = cacheDir ?? join(runDir, 'cache');
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const env = { ...environment, ...additions, ACCEPT_EULA: 'Y', PRIVACY_CONSENT: 'N', OMNI_KIT_ALLOW_ROOT: '1',
    PYTHONUNBUFFERED: '1', WANDB_MODE: 'disabled', XDG_CACHE_HOME: cache,
    // Virtual /modules is the parent of the explicitly snapshotted package.
    PYTHONPATH: [dirname(map('/modules/vla_isaac')), '/workspace', environment.PYTHONPATH].filter(Boolean).join(':') };
  delete env.DISPLAY;
  return { executable: python, args: args.map(value => {
    const equal = value.indexOf('=');
    return equal > 0 ? value.slice(0, equal + 1) + map(value.slice(equal + 1)) : map(value);
  }), env };
}

export class OwnedProcessRuntime {
  #processes = new Map();
  constructor(options) { this.options = options; }
  async start(name, mounts, args) {
    if (this.#processes.has(name)) throw new Error('Duplicate owned body process');
    // Register the attempt before any fallible setup. Cleanup can then distinguish
    // verified never-started from an unknown name, including ENOENT/log-open failure.
    const entry = {};
    this.#processes.set(name, entry);
    let logFd;
    try {
      const invocation = processInvocation(mounts, args, this.options);
      // Open before spawning, and give the child actual file descriptors. No
      // asynchronously failing pipe destination can crash the launcher or leak it.
      logFd = openSync(join(this.options.runDir, name + '.log'), 'wx', 0o600);
      const child = spawn(invocation.executable, invocation.args, { env: invocation.env, detached: true,
        cwd: this.options.cwd, stdio: ['ignore', logFd, logFd] });
      entry.child = child;
      entry.pgid = child.pid;
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.on('error', error => { entry.error = error; reject(new Error('Could not start isolated Isaac process', { cause: error })); });
      });
      return { name, pid: entry.pgid, scope: 'owned-process-group' };
    } catch (error) { entry.error = error; throw error; }
    finally { if (logFd !== undefined) closeSync(logFd); }
  }
  running(name) {
    const entry = this.#processes.get(name), child = entry?.child;
    return Boolean(child?.pid && !entry.error && child.exitCode === null && child.signalCode === null);
  }
  async remove(name) {
    const entry = this.#processes.get(name);
    if (!entry) throw new Error('Cannot stop a process not owned by this launcher');
    if (entry.removing) return entry.removing;
    entry.removing = this.#remove(entry).then(receipt => { this.#processes.delete(name); return receipt; }, error => { delete entry.removing; throw error; });
    return entry.removing;
  }
  async #remove(entry) {
    if (!entry.pgid) return { basis: 'verified-owned-process-never-started', pid: null };
    const signal = value => {
      try { process.kill(-entry.pgid, value); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    };
    const waitForGroup = async timeout => {
      const end = Date.now() + timeout;
      while (processGroupState(entry.pgid).live && Date.now() < end) await delay(50);
      return processGroupState(entry.pgid);
    };
    // A wrapper may have exited while its descendants still hold the body port
    // or GPU. Check/signal the owned group, not only the leader's exitCode.
    if (processGroupState(entry.pgid).live) {
      signal('SIGTERM');
      if ((await waitForGroup(this.options.terminateTimeoutMs ?? 20_000)).live) signal('SIGKILL');
    }
    const state = await waitForGroup(this.options.killTimeoutMs ?? 5_000);
    if (state.live) throw new Error('Owned body process group did not terminate');
    // Zombies are terminated kernel records awaiting their parent's wait(); they
    // cannot execute or retain a GPU context. Report them instead of claiming
    // that Linux PID 1 has already reaped every descendant.
    return { basis: state.zombies.length ? 'verified-owned-process-group-no-live-members' : 'verified-owned-process-group-terminated',
      pid: entry.pgid, remainingZombiePids: state.zombies };
  }
}

function processGroupState(pgid) {
  try { process.kill(-pgid, 0); } catch (error) { if (error.code === 'ESRCH') return { live: false, zombies: [] }; throw error; }
  if (process.platform !== 'linux') return { live: true, zombies: [] };
  let live = false, unreadable = false;
  const zombies = [];
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    let stat;
    try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') continue;
      if (error.code === 'EACCES' || error.code === 'EPERM') { unreadable = true; continue; }
      throw error;
    }
    // comm may contain spaces/parentheses. Fields after its final ')' begin
    // with state, ppid, pgrp; do not split the whole stat line on whitespace.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/);
    if (Number(fields[2]) !== pgid) continue;
    if (fields[0] === 'Z' || fields[0] === 'X') zombies.push(Number(pid));
    else live = true;
  }
  // hidepid/proc restrictions must not prevent signaling an owned group, but
  // also cannot justify a no-live-members claim while kill(0) still finds it.
  return { live: live || unreadable, zombies };
}
