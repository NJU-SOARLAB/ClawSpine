import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createFileDigestReader} from '../src/file-digest-cache.mjs';
const sha=b=>createHash('sha256').update(b).digest('hex');
test('unchanged previews do not reread bytes; rewrites and replacement invalidate digest',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'digest-cache-')),p=path.join(dir,'frame.png');let reads=0;
 const digest=createFileDigestReader({read:p=>{reads++;return fs.readFileSync(p);}});
 try{fs.writeFileSync(p,'aaa');const old=fs.statSync(p);assert.equal(digest(p),sha('aaa'));assert.equal(digest(p),sha('aaa'));assert.equal(reads,1);
  fs.writeFileSync(p,'bbb');fs.utimesSync(p,old.atime,old.mtime);assert.equal(digest(p),sha('bbb'));assert.equal(reads,2);
  fs.writeFileSync(p+'.new','ccc');fs.renameSync(p+'.new',p);assert.equal(digest(p),sha('ccc'));assert.equal(reads,3);
  assert.equal(digest(p,2),null);assert.equal(reads,3);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('bounded LRU eviction and mid-read mutation cannot publish stale verification',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'digest-cache-'));let reads=0;
 try{for(const n of ['a','b','c'])fs.writeFileSync(path.join(dir,n),n);
  const digest=createFileDigestReader({maxEntries:2,read:p=>{reads++;return fs.readFileSync(p);}});
  for(const n of ['a','b','a','c','b'])digest(path.join(dir,n));assert.equal(reads,4);
  const p=path.join(dir,'a');let mutate=true;const race=createFileDigestReader({read:p=>{const b=fs.readFileSync(p);if(mutate){fs.writeFileSync(p,'changed');mutate=false;}return b;}});
  assert.equal(race(p),null);assert.equal(race(p),sha('changed'));
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
