import { existsSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveHostCredentials } from './host_platform/host.mjs';

const base = join(homedir(), '.local/share/clawspine/piper');
const configPath = process.env.PIPER_CONFIG ?? join(base, 'hardware.json');
const config = JSON.parse(await readFile(configPath, 'utf8'));
const { channel, serial, python = join(base, 'venv/bin/python'), selection } = config;
if (!channel || !serial) throw new Error(`Set channel and serial in ${configPath}`);
const childEnv = resolveHostCredentials(config, { ...process.env, DSH_HOME: process.env.DSH_HOME ?? join(base, 'dsh-home') });
const workspace = resolve(config.workspace ?? join(base, 'workspace'));
await mkdir(workspace, { recursive: true, mode: 0o700 });
const plugin = fileURLToPath(new URL('./plugin.mjs', import.meta.url));
const runtime = fileURLToPath(new URL('../../../packages/dsh-runtime/dist/native.js', import.meta.url));
const [profile = 'web', ...args] = process.argv.slice(2);
const robotId = `piper-${channel.replace(/:/g, '-')}`;
const sessionId = profile === 'web' ? config.sessionId ?? robotId : undefined;

// Default operating profile is `operate` (out-of-the-box robot harness).
// Override with PIPER_PROFILE=develop or PIPER_PROFILE=benchmark for RSI / frozen eval.
const runtimeProfile = process.env.PIPER_PROFILE ?? config.profile ?? 'operate';
const isOperate = runtimeProfile === 'operate';

const patch = [{ insert: [
  { id: 'clawspine-native-robot', name: runtime, config: {
    robotId,
    defaultSessionId: sessionId,
    workspace,
    environment: 'real',
    profile: runtimeProfile,
    bodyProtocol: true,
  } },
  { id: 'clawspine-platform-piper', name: plugin, config: {
    channel,
    arms: config.arms,
    modelDir: config.modelDir,
    estimatedBaseSpacingM: config.estimatedBaseSpacingM,
    measuredMounts: !!config.mounts && Object.keys(config.arms ?? { arm1: channel }).every(id => config.mounts[id]),
    serial,
    python,
    sessionId,
  } },
  ...(profile === 'web' ? [{ id: 'clawspine-dsh-ui', name: '@clawspine/dsh-ui' }] : []),
] }];

// In default `operate` profile, strip non-robot clutter and autonomous `dsh-goal` loops
// (prevents Infinite Tsukuyomi wake loops and avoids DSH's empty-provider `subagent` trap).
if (isOperate) {
  for (const id of ['tool-goal', 'goal-round-driver', 'tool-todo', 'tool-workflow', 'tool-agent-team', 'tool-web', 'tool-subagent']) {
    patch.push({ id, disabled: true });
  }
}

if (selection) patch.push({ id: 'agent-default-model', config: selection });
if (config.providers) patch.push({ id: 'llm-pi-ai', config: { providers: config.providers } });
const run = await mkdtemp(join(tmpdir(), 'dsh-piper-'));
const overlay = join(run, 'piper.yml');
const cli = fileURLToPath(new URL('../../../node_modules/@deepseek-ai/dsh/lib/bin.js', import.meta.url));
try {
  await writeFile(overlay, patch.map(row => '- ' + JSON.stringify(row)).join('\n') + '\n', { mode: 0o600 });
  if (profile === 'web' && !existsSync(join(childEnv.DSH_HOME, 'profiles/web/node_modules/@clawspine/dsh-ui'))) {
    const ui = fileURLToPath(new URL('../../../packages/dsh-ui', import.meta.url));
    execFileSync(process.execPath, [cli, 'plugin', '--profile', 'web', 'add', ui], { env: childEnv, cwd: workspace, stdio: 'inherit' });
  }
  const child = spawn(process.execPath, [cli, '--profile', profile, '--patch', overlay, ...args], {
    cwd: workspace, stdio: 'inherit', env: childEnv,
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => child.kill(signal));
  process.exitCode = await new Promise((done, fail) => { child.once('error', fail); child.once('exit', code => done(code ?? 1)); });
} finally { await rm(run, { recursive: true, force: true }); }
