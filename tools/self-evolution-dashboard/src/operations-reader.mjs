import fs from 'node:fs';
import path from 'node:path';
import {normalizeOperations} from './operations.mjs';
export function readOperations(root,previous){try{const p=path.join(root,'reports/operations-status.json');if(fs.statSync(p).size>2*1024*1024)throw Error('operations projection exceeds bound');return normalizeOperations(JSON.parse(fs.readFileSync(p,'utf8')),previous);}catch(e){return normalizeOperations(null,previous,e.code==='ENOENT'?'状态来源尚未发布':e.message);}}
