/** Resolve the experiment's existing credential in memory. Never clone it into config/state. */
import fs from 'node:fs';
export function routeCredential(route){
  let value;
  try{
    if(route.api_key_file){const stat=fs.statSync(route.api_key_file);if(!stat.isFile()||stat.size>65536)throw Error();value=fs.readFileSync(route.api_key_file,'utf8').trim();}
    else value=process.env[route.api_key_env];
  }catch{throw new Error('CREDENTIAL_UNAVAILABLE');}
  if(typeof value!=='string'||!value||/\s/.test(value))throw new Error('CREDENTIAL_UNAVAILABLE');
  return value;
}
