/** Read only actual post-stop DSH content-addressed objects, never plugin input. */
import {constants, openSync, closeSync, fstatSync, readFileSync, lstatSync, writeFileSync, mkdirSync} from 'node:fs';
import {join, resolve, relative} from 'node:path';
import {createHash} from 'node:crypto';
import {checkedBinding} from './native-wire-evidence.mjs';
const hash = raw => createHash('sha256').update(raw).digest('hex');
const need = (ok, code) => {if (!ok) throw new Error(code);};
function safeRead(root, path, limit) {
  root=resolve(root);path=resolve(path);
  const rel=relative(root,path);need(rel && !rel.startsWith('..') && !rel.startsWith('/'),'STORE_PATH_ESCAPE');
  let part=root;need(lstatSync(part).isDirectory() && !lstatSync(part).isSymbolicLink(),'STORE_ROOT_NOT_DIRECTORY');
  for(const segment of rel.split('/').slice(0,-1)) {part=join(part,segment);const s=lstatSync(part);need(s.isDirectory()&&!s.isSymbolicLink(),'STORE_SYMLINK');}
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {const s=fstatSync(fd);need(s.isFile()&&s.size>0&&s.size<=limit,'STORE_OBJECT_SIZE');return readFileSync(fd);}finally{closeSync(fd);}
}
export function imageDimensions(raw, mediaType) {
  if(mediaType==='image/png') {
    need(raw.length>=33&&raw.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))&&raw.subarray(12,16).toString()==='IHDR','STORE_IMAGE_FORMAT_MISMATCH');
    return [raw.readUInt32BE(16),raw.readUInt32BE(20)];
  }
  need(mediaType==='image/jpeg'&&raw.length>=4&&raw[0]===255&&raw[1]===216&&raw.at(-2)===255&&raw.at(-1)===217,'STORE_IMAGE_FORMAT_MISMATCH');
  let offset=2;
  while(offset<raw.length-2) {
    need(raw[offset++]===255,'STORE_JPEG_MARKER_INVALID');
    while(raw[offset]===255)offset++;
    const marker=raw[offset++];
    need(marker!==0&&marker!==218&&marker!==217,'STORE_JPEG_DIMENSIONS_MISSING');
    if(marker===1||(marker>=208&&marker<=215))continue;
    need(offset+2<=raw.length,'STORE_JPEG_TRUNCATED');const size=raw.readUInt16BE(offset);
    need(size>=2&&offset+size<=raw.length-2,'STORE_JPEG_TRUNCATED');
    if([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker)) {
      need(size>=8,'STORE_JPEG_SOF_INVALID');return [raw.readUInt16BE(offset+5),raw.readUInt16BE(offset+3)];
    }
    offset+=size;
  }
  throw new Error('STORE_JPEG_DIMENSIONS_MISSING');
}
export function collectAttachments({dshHome, snapshot, binding, destination}) {
  binding=checkedBinding(binding);need(snapshot?.header?.id===binding.session_id && snapshot.hasMore===false,'STORE_SESSION_OR_TRACE_INCOMPLETE');
  need(Array.isArray(snapshot.records)&&snapshot.records.length<=10000,'STORE_RECORD_LIMIT');
  mkdirSync(destination,{mode:0o700});
  const refs=new Map();let total=0;
  for(const row of snapshot.records) {
    const e=row.event;if(e?.type!=='tool/result')continue;
    for(const result of e.data?.message?.content??[]) {
      if(result.type!=='tool-result'||result.isError!==false)continue;
      for(const part of result.content??[]) {
        if(part.type!=='image')continue;
        const ref=part.attachment;const match=/^sha256:([0-9a-f]{64})$/.exec(ref?.attachmentId??'');
        need(match,'STORE_INVALID_REFERENCE');const sha=match[1];
        need(['image/png','image/jpeg'].includes(ref.mediaType)&&Number.isSafeInteger(ref.bytes)&&ref.bytes>0&&ref.bytes<=32*1024*1024,'STORE_INVALID_IMAGE_METADATA');
        const name=/^observation-(\d+)\.png$/.exec(ref.name??'');
        const previous=refs.get(ref.attachmentId);
        if(previous){need(previous.media_type===ref.mediaType&&previous.bytes===ref.bytes&&previous.width===ref.width&&previous.height===ref.height,'STORE_CONFLICTING_REFERENCE');if(name&&!previous.observation_sequences.includes(Number(name[1])))previous.observation_sequences.push(Number(name[1]));continue;}
        need(refs.size<256,'STORE_OBJECT_COUNT_LIMIT');
        const raw=safeRead(dshHome,join(dshHome,'attachments/v1/objects',sha.slice(0,2),sha),32*1024*1024);
        total+=raw.length;need(total<=64*1024*1024,'STORE_TOTAL_SIZE_LIMIT');
        need(hash(raw)===sha&&raw.length===ref.bytes,'STORE_CONTENT_MISMATCH');
        const [width,height]=imageDimensions(raw,ref.mediaType);
        need(width>0&&height>0&&width===ref.width&&height===ref.height,'STORE_IMAGE_METADATA_MISMATCH');
        const path=resolve(destination,sha+(ref.mediaType==='image/png'?'.png':'.jpg'));writeFileSync(path,raw,{flag:'wx',mode:0o600});
        refs.set(ref.attachmentId,{attachment_id:ref.attachmentId,observation_sequence:name?Number(name[1]):null,observation_sequences:name?[Number(name[1])]:[],media_type:ref.mediaType,bytes:ref.bytes,width:ref.width,height:ref.height,file:{path,sha256:sha}});
      }
    }
  }
  need(refs.size>0,'STORE_NO_IMAGES');
  return {schema:'navigation.actual-dsh-store-readback.v1',binding,origin:'stopped_instance_dsh_home_content_addressed_store',items:[...refs.values()],bytes:total};
}
