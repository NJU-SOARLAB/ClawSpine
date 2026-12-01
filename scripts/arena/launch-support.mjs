import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';

export const images = Object.freeze({
  arena: 'sha256:60c840ec37ba2763bfaa8d6d523179977c0565de6ab24b9ed0c27dea765a8d33',
  policy: 'sha256:37b7717f756a2f0a19be45a55da5f13fea6585e334ec4d56d57b0b58b8bfe523',
});
export const modelRevision = 'dfe74af855007f26093f362cd2d7a2f404b64b93';
const pinnedShards = {
  'model-00001-of-00002.safetensors': '29d7dc38f4fada7e8c1265f6ac7a938a30209d8d3271b8760e973ec506bb2ef7',
  'model-00002-of-00002.safetensors': 'be6a1dc023b99a4e9b0562dbf1660a216298815177151ca42c8a18c75876fe63',
};
export async function verifyModel(directory) {
  const manifest = JSON.parse(readFileSync(join(directory, 'download-manifest.json')));
  if (manifest.status !== 'verified' || manifest.revision !== modelRevision) throw new Error('Pinned model manifest mismatch');
  for (const [file, expected] of Object.entries(pinnedShards)) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(join(directory, file))) hash.update(chunk);
    if (hash.digest('hex') !== expected) throw new Error(`Pinned weight hash mismatch: ${file}`);
  }
}
export function cleanChildEnvironment(env = process.env) {
  const result = { ...env };
  delete result.DEEPSEEK_API_KEY;
  delete result.QWEN_TOKEN_PLAN_CN_API_KEY;
  return result;
}
export function writePrivateJson(path, value, exclusive = false) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, {mode:0o600, flag:exclusive ? 'wx' : 'w'});
}
export function requirePrivateDirectory(path) {
  const resolved = resolve(path);
  if (!existsSync(resolved)) mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const stat = lstatSync(resolved);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('Run directory must be an owner-only nonsymlink directory');
  }
  return resolved;
}
export function createBackendToken(path) {
  const token = randomBytes(32).toString('hex');
  writeFileSync(path, `${token}\n`, {flag:'wx',mode:0o600});
  return token;
}
export async function requireFreePort(port, { host = '127.0.0.1' } = {}) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid loopback port');
  if (!['127.0.0.1', '0.0.0.0'].includes(host)) throw new Error('Unsupported listener host');
  await new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once('error', () => reject(new Error(`${host === '127.0.0.1' ? 'Loopback' : 'Web'} port ${port} is occupied; existing service untouched`)));
    server.listen({host,port,exclusive:true}, () => server.close(resolvePromise));
  });
}
export function makeArenaPatch({ mainRepo, runDir, tokenFile, backendPort, robotId = 'g1-arena' }) {
  const scalar = JSON.stringify;
  return [
    '# Launcher-owned Arena deployment. No credential values or legacy 29DoF controller.',
    '- id: clawspine-mission-store-json', '  config:', `    path: ${scalar(join(runDir,'state','missions.json'))}`, '    completedRetention: 1000',
    '- id: clawspine-dsh-domain-tools', '  disabled: false', '  config:', '    enableManipulation: true', '    proxyTimeoutMs: 600000',
    '- id: clawspine-mission-agent', '  config:', '    enableManipulation: true', '    manipulationOnly: true',
    '- id: clawspine-mission-operator', '  disabled: false', '  config:', '    maxMissionDurationMs: 900000',
    '- id: clawspine-platform-g1-arena-dsh', '  disabled: false', '  config:', `    robotId: ${scalar(robotId)}`,
    `    baseURL: ${scalar(`http://127.0.0.1:${backendPort}`)}`, `    tokenFile: ${scalar(tokenFile)}`,
    `    claimsDir: ${scalar(join(runDir,'state','claims'))}`, '    episodeTimeoutMs: 600000', '    safetyReviewTimeoutMs: 30000',
    readFileSync(join(mainRepo,'scripts','ai','profiles','deepseek.yml'),'utf8'), '',
  ].join('\n');
}

/** Record loaded deployment inputs without copying credentials or user state. */
export function recordCodeInputs(mainRepo, playground, runDir) {
  const hashes = {};
  const walk = (path, label) => {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return;
    if (info.isDirectory()) {
      for (const name of readdirSync(path).sort()) walk(join(path,name),`${label}/${name}`);
    } else if (info.isFile()) hashes[label] = createHash('sha256').update(readFileSync(path)).digest('hex');
  };
  for (const [label, root] of [['main',mainRepo],['playground',playground]]) {
    for (const file of ['package.json','pnpm-lock.yaml','pnpm-workspace.yaml']) walk(join(root,file),`${label}/${file}`);
    for (const name of readdirSync(join(root,'packages')).sort()) {
      const path=join(root,'packages',name,'dist');
      if(existsSync(path))walk(path,`${label}/packages/${name}/dist`);
    }
  }
  walk(join(mainRepo,'scripts','launch_dsh_arena.mjs'),'main/scripts/launch_dsh_arena.mjs');
  walk(join(mainRepo,'scripts','arena'),'main/scripts/arena');
  walk(join(runDir,'snapshot'),'frozen-simulator');
  writePrivateJson(join(runDir,'code-inputs.json'),{schema:'clawspine.arena-code-inputs.v1',
    capturedAtMs:Date.now(),hashes,scope:'Deployed package dist, lockfiles, launcher, scorer and frozen simulator helpers; not user data or credentials'},true);
}
