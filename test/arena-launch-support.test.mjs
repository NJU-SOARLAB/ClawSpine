import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, statSync, symlinkSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cleanChildEnvironment, createBackendToken, images, makeArenaPatch,
  requirePrivateDirectory, requireFreePort } from '../scripts/arena/launch-support.mjs';

test('only DSH may receive explicit credentials; bootstrap/container command environment strips them', () => {
  const original = { DEEPSEEK_API_KEY:'private-canary', QWEN_TOKEN_PLAN_CN_API_KEY:'private-other', PATH:'/bin' };
  assert.deepEqual(cleanChildEnvironment(original), {PATH:'/bin'});
  assert.equal(original.DEEPSEEK_API_KEY, 'private-canary');
});
test('private backend token is random, mode600, and never overwrites an existing capability', () => {
  const root=mkdtempSync(join(tmpdir(),'clawspine-arena-auth-'));
  const file=join(root,'token');const token=createBackendToken(file);
  assert.match(token,/^[a-f0-9]{64}$/u);
  assert.equal(readFileSync(file,'utf8'),`${token}\n`);
  assert.equal(statSync(file).mode&0o777,0o600);
  assert.throws(()=>createBackendToken(file));
});
test('private launch directory rejects broad permissions and symlink takeover', () => {
  const root=mkdtempSync(join(tmpdir(),'clawspine-arena-dir-'));
  assert.equal(requirePrivateDirectory(root),root);
  mkdirSync(join(root,'public'));chmodSync(join(root,'public'),0o755);
  assert.throws(()=>requirePrivateDirectory(join(root,'public')));
  symlinkSync(root,join(root,'link'));
  assert.throws(()=>requirePrivateDirectory(join(root,'link')));
});
test('Arena profile uses real vision route, private token reference, and explicitly enabled dedicated owner', () => {
  const patch=makeArenaPatch({mainRepo:resolve('.'),runDir:'/private/run',tokenFile:'/private/run/auth/token',backendPort:28559});
  assert.match(patch,/- id: clawspine-platform-g1-arena-dsh\n  disabled: false/u);
  assert.match(patch,/requiredModalities: \[text, image\]/u);
  assert.match(patch,/apiKeyEnv: DEEPSEEK_API_KEY/u);
  assert.doesNotMatch(patch,/sk-|watchdogSocketPath|rclnodejs/u);
  assert.match(patch,/enableManipulation: true/u);
  assert.match(images.arena,/^sha256:[a-f0-9]{64}$/u);
});
test('loopback port validation rejects unsafe/noninteger ports', async()=>{
  for(const port of [0,80,65536,NaN,28559.5])await assert.rejects(requireFreePort(port));
});
