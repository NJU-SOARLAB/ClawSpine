import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./run_physical_baseline.sh', import.meta.url));
// Mock all external processes; these tests never run Docker, Isaac, or a GPU.
const dockerMock = String.raw`
const fs=require('node:fs'),path=require('node:path');
const a=process.argv.slice(2),root=process.env.MOCK_ROOT,mode=process.env.MOCK_MODE;
fs.appendFileSync(path.join(root,'calls.jsonl'),JSON.stringify(a)+'\n');
const state=n=>path.join(root,'state',n+'.json');
if(a[0]==='info'){
 if(mode==='actual-info-hang'){
  fs.writeFileSync(path.join(root,'hung-docker.pid'),String(process.pid));setInterval(()=>{},1000);return;
 }
 process.exit(0);
}
if(a[0]==='image'){
 const command=a.join(' ');
 if(command.includes('org.clawspine.arena.revision'))console.log('aad4f25f44cc439c363c2b60f1fd170dfd10d2a5');
 else if(command.includes('org.clawspine.gr00t.revision'))console.log(mode==='bad-groot-pin'?'wrong-revision':'e29d8fc50b0e4745120ae3fb72447986fe638aa6');
 else console.log(command.includes('arena-vla-runtime')?(mode==='moved-arena-image'?'sha256:wrong-image':'sha256:60c840ec37ba2763bfaa8d6d523179977c0565de6ab24b9ed0c27dea765a8d33'):'sha256:37b7717f756a2f0a19be45a55da5f13fea6585e334ec4d56d57b0b58b8bfe523');
 process.exit(0);
}
if(a[0]==='run'){
 const name=a[a.indexOf('--name')+1],label=a.find(x=>x.startsWith('org.clawspine.vla-baseline.run='));
 const kind=name.endsWith('-scene')?'scene':name.endsWith('-physical')?'physical':'policy';
 const record={name,owner:label.split('=')[1],kind,running:kind==='policy'||mode==='interrupt'&&kind==='physical'};
 fs.writeFileSync(state(name),JSON.stringify(record));
 if(kind==='physical')fs.writeFileSync(path.join(root,'physical-started'),'yes');
 const mount=a.find(x=>x.startsWith('type=bind,src=')&&x.endsWith(',dst=/output'));
 if(mount){
  const output=mount.slice('type=bind,src='.length,-',dst=/output'.length);
  const content=kind==='scene'?{schema:'clawspine.arena-scene-readiness.v1',status:mode==='bad-scene'?'failed':'passed',environment:'galileo_g1_locomanip_pick_and_place',physicalDemoAccepted:false,vlaPolicyCalled:false}:{schema:'clawspine.arena-native-vla-physical-contacts.v1',status:mode==='incomplete'?'physical-witness-incomplete':'physical-witness-passed',physicalDemoAccepted:mode!=='incomplete',harnessAccepted:false,initialResetOnly:true,witness:{ok:mode!=='incomplete'},modelRpc:{completed:21},cleanup:{remoteClientClosed:true,environmentClosed:true}};
  fs.writeFileSync(path.join(output,kind==='scene'?'arena-scene-readiness.json':'physical-contacts.json'),JSON.stringify(content));
  if(kind==='physical'&&mode==='result-write-failed')fs.mkdirSync(path.join(path.dirname(output),'result.json'));
 }
 console.log('mock-'+name);process.exit(0);
}
if(a[0]==='inspect'){
 const name=a.at(-1);if(!fs.existsSync(state(name)))process.exit(1);
 const r=JSON.parse(fs.readFileSync(state(name))),format=a[a.indexOf('--format')+1];
 if(mode==='cleanup-inspect-failed'&&r.kind==='physical'&&format.includes('.Config.Labels'))process.exit(1);
 if(mode==='cleanup-policy-inspect-failed'&&r.kind==='policy'&&format.includes('.State.Running')&&fs.existsSync(path.join(root,'physical-started')))process.exit(1);
 if(mode==='cleanup-shutdown-inspect-failed'&&format.includes('.State.Running')&&fs.existsSync(path.join(root,'shutdown-requested')))process.exit(1);
 if(format.includes('.Config.Labels'))console.log(mode==='wrong-owner'&&r.kind==='physical'?'external-owner':r.owner);
 else if(format.includes('.State.Running'))console.log(String(r.running));
 else console.log(mode==='physical-exit-nonzero'&&r.kind==='physical'?'7':'0');process.exit(0);
}
if(a[0]==='exec'){
 const command=a.join(' '),r=JSON.parse(fs.readFileSync(state(a[1])));
 if(command.includes('OWNED_LOOPBACK_READINESS')&&mode==='foreign-listener'){
  r.running=false;fs.writeFileSync(state(a[1]),JSON.stringify(r));process.exit(3);
 }
 if(command.includes('OWNED_LOOPBACK_READINESS')&&mode==='policy-exited-before-physical'){
  r.running=false;fs.writeFileSync(state(a[1]),JSON.stringify(r));
 }
 if(command.includes('OWNED_LOOPBACK_LISTENER')&&!command.includes('OWNED_LOOPBACK_READINESS')&&!command.includes('OWNED_LOOPBACK_SHUTDOWN')&&mode==='listener-lost-before-physical')process.exit(3);
 if(command.includes('OWNED_LOOPBACK_SHUTDOWN')){r.running=false;fs.writeFileSync(state(a[1]),JSON.stringify(r));fs.writeFileSync(path.join(root,'shutdown-requested'),'yes');}
 console.log(JSON.stringify({status:'ready',modelInferenceRequested:false}));process.exit(0);
}
if(a[0]==='logs'){console.log('mock container log');process.exit(0);}
if(a[0]==='stop'){
 const name=a.at(-1),r=JSON.parse(fs.readFileSync(state(name)));r.running=false;fs.writeFileSync(state(name),JSON.stringify(r));process.exit(0);
}
if(a[0]==='rm'){fs.unlinkSync(state(a.at(-1)));process.exit(0);}
throw Error('Unexpected mock Docker call: '+JSON.stringify(a));
`;

function fixture(t, mode = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'clawspine-vla-script-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  for (const dir of [bin, path.join(root, 'model'), path.join(root, 'state')]) fs.mkdirSync(dir);
  const executable = (name, code) => fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\n${code}\n`, { mode: 0o755 });
  executable('docker', dockerMock);
  executable('timeout', String.raw`
const fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process');
const a=process.argv.slice(2),root=process.env.MOCK_ROOT,mode=process.env.MOCK_MODE;
fs.appendFileSync(path.join(root,'timeouts.jsonl'),JSON.stringify(a)+'\n');
if(mode==='timeout-info'&&a[3]==='info')process.exit(124);
if(mode==='timeout-stop'&&a[3]==='stop')process.exit(124);
if(mode==='timeout-cleanup-inspect'&&a[3]==='inspect'&&a.join(' ').includes('.Config.Labels')&&a.at(-1).endsWith('-physical'))process.exit(124);
const result=spawnSync('/usr/bin/timeout',a,{stdio:'inherit'});process.exit(result.status??1);
`);
  executable('nvidia-smi', `console.log(process.env.MOCK_MODE === 'low-vram' ? '8000' : '42000');`);
  executable('ss', `if(process.env.MOCK_MODE==='occupied')console.log('LISTEN 0 1 127.0.0.1:28557');`);
  // A six-GB authentic checkpoint is inappropriate for shell orchestration
  // tests. Only the hash stage is stubbed; every artifact gate uses real Node.
  executable('node', `const{spawnSync}=require('node:child_process');const a=process.argv.slice(2);
if(a[0]==='-e'&&a[1].includes('const digests=')&&process.env.MOCK_MODE!=='bad-model')process.exit(0);
const r=spawnSync(${JSON.stringify(process.execPath)},a,{stdio:'inherit'});process.exit(r.status??1);`);
  fs.writeFileSync(path.join(root, 'model', 'download-manifest.json'), JSON.stringify({
    status: 'verified', revision: 'dfe74af855007f26093f362cd2d7a2f404b64b93',
  }));
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, MOCK_ROOT: root, MOCK_MODE: mode,
    ACCEPT_EULA: 'Y', CLAWSPINE_DOCKER_SUDO: '0', CLAWSPINE_GROOT_MODEL_DIR: path.join(root, 'model'),
    CLAWSPINE_VLA_OUTPUT_PARENT: root, CLAWSPINE_VLA_MIN_FREE_MIB: '24000', CLAWSPINE_VLA_POLICY_PORT: '28557' };
  const calls = () => fs.existsSync(path.join(root, 'calls.jsonl'))
    ? fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const output = () => fs.readdirSync(root).find(name => name.startsWith('clawspine-vla-physical.'));
  const result = () => JSON.parse(fs.readFileSync(path.join(root, output(), 'result.json')));
  const timeouts = () => fs.existsSync(path.join(root, 'timeouts.jsonl'))
    ? fs.readFileSync(path.join(root, 'timeouts.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  return { root, env, calls, result, output, timeouts };
}

test('full standalone orchestration, minimal mounts, and exact owned cleanup', t => {
  const f = fixture(t);
  const processResult = spawnSync('bash', [script], { env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(processResult.status, 0, processResult.stdout + processResult.stderr);
  assert.equal(f.result().physicalDemoAccepted, true);
  assert.equal(f.result().harnessAccepted, false);
  assert.equal(f.result().supportSleepDisabled, false);
  assert.equal(f.result().ownedContainersCleaned, true);
  assert.equal(f.result().arenaImageId, 'sha256:60c840ec37ba2763bfaa8d6d523179977c0565de6ab24b9ed0c27dea765a8d33');
  const calls = f.calls(), runs = calls.filter(c => c[0] === 'run');
  assert.equal(runs.length, 3);
  for (const run of runs) {
    assert.ok(run.includes('nvidia.com/gpu=0'));
    assert.equal(run[run.indexOf('--pull') + 1], 'never');
    assert.ok(run.includes('ACCEPT_EULA=Y'));
    assert.ok(run.includes('PRIVACY_CONSENT=N'));
    assert.ok(!run.includes('--privileged'));
    assert.ok(!run.join(' ').includes('docker.sock'));
    assert.ok(!run.join(' ').includes('DEEPSEEK_API_KEY'));
    assert.ok(!run.includes('--disable-support-sleep'));
  }
  const policy = runs[1];
  assert.ok(policy.includes('sha256:37b7717f756a2f0a19be45a55da5f13fea6585e334ec4d56d57b0b58b8bfe523'));
  assert.equal(policy[policy.indexOf('--host') + 1], '127.0.0.1');
  assert.equal(policy.filter(x => x.startsWith('type=bind,')).length, 1);
  assert.ok(policy.find(x => x.startsWith('type=bind,')).endsWith(',readonly'));
  assert.deepEqual(calls.filter(c => c[0] === 'rm').map(c => c.at(-1)), [...runs].reverse().map(r => r[r.indexOf('--name') + 1]));
  const bounded = f.timeouts();
  assert.equal(bounded.length, calls.length, 'every Docker invocation must have an outer timeout');
  for (const call of bounded) {
    assert.equal(call[0], '--kill-after=5');
    assert.ok([8, 15, 30, 45].includes(Number(call[1])));
    if (call[3] === 'stop') assert.ok(Number(call[1]) >= 45, 'outer stop budget must exceed Docker stop grace');
    if (call[3] === 'exec') assert.equal(Number(call[1]), call.join(' ').includes('OWNED_LOOPBACK_SHUTDOWN') ? 8 : 15);
  }
});

test('support sleeping remains upstream unless explicitly opted in', t => {
  const f = fixture(t);
  const r = spawnSync('bash', [script, '--disable-support-sleep'], { env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const runs = f.calls().filter(c => c[0] === 'run');
  assert.equal(runs.filter(c => c.includes('--disable-support-sleep')).length, 1);
  assert.equal(f.result().supportSleepDisabled, true);
});

for (const mode of ['bad-scene', 'incomplete']) test(`Kit exit zero cannot pass ${mode} JSON`, t => {
  const f = fixture(t, mode);
  const r = spawnSync('bash', [script], { env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 1);
  assert.equal(f.result().physicalDemoAccepted, false);
  assert.equal(f.result().ownedContainersCleaned, true);
  if (mode === 'bad-scene') assert.equal(f.calls().filter(c => c[0] === 'run').length, 1);
});

for (const mode of ['low-vram', 'occupied', 'bad-model', 'bad-groot-pin', 'moved-arena-image', 'timeout-info']) test(`preflight ${mode} starts no container`, t => {
  const f = fixture(t, mode);
  const r = spawnSync('bash', [script], { env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 1);
  assert.equal(f.calls().filter(c => c[0] === 'run').length, 0);
  assert.equal(f.calls().filter(c => ['stop', 'rm'].includes(c[0])).length, 0);
});

for (const mode of ['foreign-listener', 'listener-lost-before-physical', 'policy-exited-before-physical']) test(`${mode} cannot start a physical episode`, t => {
  const f = fixture(t, mode);
  const r = spawnSync('bash', [script], { env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(f.result().physicalDemoAccepted, false);
  assert.ok(!f.calls().some(call => call[0] === 'run' && call.some(value => value.endsWith('-physical'))));
});

for (const mode of ['cleanup-inspect-failed', 'cleanup-policy-inspect-failed', 'cleanup-shutdown-inspect-failed', 'timeout-stop', 'timeout-cleanup-inspect']) test(`${mode} cannot report successful cleanup`, t => {
  const f = fixture(t, mode);
  const r = spawnSync('bash', [script], { env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(f.result().ownedContainersCleaned, false);
  assert.equal(f.result().physicalDemoAccepted, false);
});

test('a passing physical JSON cannot override the real nonzero container exit', t => {
  const f = fixture(t, 'physical-exit-nonzero');
  const r = spawnSync('bash', [script], { env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 1);
  assert.equal(f.result().physicalDemoAccepted, false);
});

test('a real result.json write error forces exit one and never prints PASS', t => {
  const f = fixture(t, 'result-write-failed');
  const r = spawnSync('bash', [script], { env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /EISDIR/);
  assert.match(r.stderr, /cannot write final result.json/);
  assert.doesNotMatch(r.stdout, /\] PASS /);
  assert.match(r.stdout, /\] FAIL result=/);
  assert.equal(f.calls().filter(call => call[0] === 'rm').length, 3, 'owned cleanup still completed before the disk error');
});

test('real GNU timeout terminates a hung fake Docker info process within its production deadline', t => {
  const f = fixture(t, 'actual-info-hang');
  const started = Date.now();
  const r = spawnSync('bash', [script], { env: f.env, encoding: 'utf8', timeout: 25000 });
  const elapsed = Date.now() - started;
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.ok(elapsed >= 14500 && elapsed < 23000, 'real 15 s Docker info deadline must bound the hung process');
  const pid = Number(fs.readFileSync(path.join(f.root, 'hung-docker.pid'), 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.equal(f.calls().filter(call => call[0] === 'run').length, 0);
});

test('explicit EULA required before even contacting Docker', t => {
  const f = fixture(t);
  delete f.env.ACCEPT_EULA;
  const r = spawnSync('bash', [script], { env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 1);
  assert.equal(f.calls().length, 0);
});

test('cleanup refuses changed ownership labels and marks failure', t => {
  const f = fixture(t, 'wrong-owner');
  const r = spawnSync('bash', [script], { env: f.env, encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 1);
  assert.equal(f.result().ownedContainersCleaned, false);
  assert.ok(!f.calls().filter(c => ['stop', 'rm'].includes(c[0])).some(c => c.at(-1).endsWith('-physical')));
});

test('SIGTERM stops only this run, simulator before its policy server', async t => {
  const f = fixture(t, 'interrupt');
  const child = spawn('bash', [script], { env: f.env, stdio: 'ignore' });
  const complete = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  const start = Date.now();
  while (!f.calls().some(c => c[0] === 'run' && c.some(x => x.endsWith('-physical')))) {
    assert.ok(Date.now() - start < 10000, 'mock physical container never started');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  child.kill('SIGTERM');
  const r = await complete;
  assert.equal(r.code, 1);
  assert.equal(f.result().physicalDemoAccepted, false);
  assert.equal(f.result().ownedContainersCleaned, true);
  const stopped = f.calls().filter(c => c[0] === 'stop').map(c => c.at(-1));
  assert.ok(stopped[0].endsWith('-physical'));
  assert.ok(stopped[1].endsWith('-policy'));
});
