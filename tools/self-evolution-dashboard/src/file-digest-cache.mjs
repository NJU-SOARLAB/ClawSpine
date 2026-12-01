import fs from 'node:fs';
import {createHash} from 'node:crypto';

// Cache only digests, never image bytes. Callers still confine the path and
// compare the digest to their receipt-bound manifest on every projection.
export function createFileDigestReader({maxEntries=4096,read=fs.readFileSync}={}) {
 const cache=new Map();
 const stamp=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
 return (file,limit=16*1024*1024)=>{
  const before=fs.statSync(file,{bigint:true});
  if(!before.isFile()||before.size>BigInt(limit))return null;
  const key=stamp(before),old=cache.get(file);
  if(old?.key===key){cache.delete(file);cache.set(file,old);return old.digest;}
  const bytes=read(file),after=fs.statSync(file,{bigint:true});
  if(stamp(after)!==key||BigInt(bytes.length)!==before.size){cache.delete(file);return null;}
  const digest=createHash('sha256').update(bytes).digest('hex');
  cache.delete(file);cache.set(file,{key,digest});
  while(cache.size>maxEntries)cache.delete(cache.keys().next().value);
  return digest;
 };
}
