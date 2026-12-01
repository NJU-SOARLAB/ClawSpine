import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { image, parseArguments } from './author_scene.mjs';

test('authoring refuses output/runtime command injection flags',()=>{
  for(const args of [[],['--output','/tmp/x'],['--request','a','--output','b'],['--request','--runtime']]) {
    assert.throws(()=>parseArguments(args));
  }
  assert.equal(parseArguments(['--request','/tmp/request.json']).request,'/tmp/request.json');
});
test('isolated pin and mounts contain no evaluated backend or model service',()=>{
  assert.match(image,/^sha256:[a-f0-9]{64}$/);
  const source=readFileSync(new URL('./author_scene.mjs',import.meta.url),'utf8');
  assert.ok(source.includes("'--network','host'"));
  assert.ok(source.includes("'--cap-drop','ALL'"));
  assert.ok(source.includes('no-new-privileges'));
  assert.ok(!source.includes("'--publish'"));
  assert.ok(!source.includes('docker.sock'));
  assert.ok(!source.includes('DEEPSEEK_API_KEY'));
  assert.ok(source.includes("'label=org.clawspine.arena.scope=dsh-live'"));
});
