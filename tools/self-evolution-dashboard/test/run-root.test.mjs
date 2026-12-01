import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {requireRunRoot} from '../src/run-root.mjs';

test('run selection is explicit and invalid selection never creates state',()=>{
  assert.throws(()=>requireRunRoot({}),/RUN_ROOT must explicitly/);
  assert.throws(()=>requireRunRoot({RUN_ROOT:'  '}),/RUN_ROOT must explicitly/);
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dashboard-run-root-'));
  try{
    assert.throws(()=>requireRunRoot({RUN_ROOT:root}),/ENOENT/);
    assert.deepEqual(fs.readdirSync(root),[]);
    fs.writeFileSync(path.join(root,'run.json'),'{}');
    assert.throws(()=>requireRunRoot({RUN_ROOT:root}),/run_id/);
    fs.writeFileSync(path.join(root,'run.json'),JSON.stringify({run_id:'fixture-run'}));
    assert.equal(requireRunRoot({RUN_ROOT:root}),fs.realpathSync(root));
    assert.deepEqual(fs.readdirSync(root),['run.json']);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
