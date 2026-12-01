/** Compose ordinary native plugins; no evaluator or privileged robot interface. */
import {readFileSync,writeFileSync,mkdirSync,chmodSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,resolve,relative} from 'node:path';
export function candidatePlugins(root,manifest,publicRoot='/public/candidate',receiptPath='/workspace/candidate-module-loads.jsonl'){
  if(!manifest?.plugins?.length)return [];
  const generated=join(root,'.loaders');mkdirSync(generated,{recursive:true,mode:0o755});chmodSync(generated,0o755);
  return manifest.plugins.map((plugin,index)=>{
    const entry=resolve(root,plugin.entry);
    if(relative(root,entry).startsWith('..'))throw Error('CANDIDATE_ENTRY_OUTSIDE_ARTIFACT');
    const hash=createHash('sha256').update(readFileSync(entry)).digest('hex');
    if(hash!==manifest.files[plugin.entry])throw Error('CANDIDATE_MODULE_CHANGED');
    const wrapper=`import * as plugin from ${JSON.stringify(publicRoot+'/'+plugin.entry)};
import {appendFileSync} from 'node:fs';
export const name=plugin.name;export const inject=plugin.inject;export const Config=plugin.Config;
export async function apply(ctx,config){
 const result=await plugin.apply(ctx,config);
 appendFileSync(${JSON.stringify(receiptPath)},JSON.stringify({id:${JSON.stringify(plugin.id)},sha256:${JSON.stringify(hash)},event:'loaded',at:new Date().toISOString()})+'\\n');
 return result;
}\n`;
    writeFileSync(join(generated,index+'.mjs'),wrapper,{mode:0o444});
    chmodSync(join(generated,index+'.mjs'),0o444);
    return {id:'candidate-'+plugin.id,name:publicRoot+'/.loaders/'+index+'.mjs',config:plugin.config||{}};
  });
}
