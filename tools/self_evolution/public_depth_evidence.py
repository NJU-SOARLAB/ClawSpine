"""Future-only export of already-delivered public depth attachments after body release.
No sensor calls, simulator state, scoring decisions or actor modifications.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import struct
import zlib

MAX_FILE_BYTES = 16 * 1024 * 1024

def _read_under(root, parts, limit=MAX_FILE_BYTES):
    """Open each path component without following symlinks, bound allocation."""
    root = Path(root)
    if not root.is_absolute() or any(p in ('', '.', '..') or '/' in p for p in parts):
        raise ValueError('UNSAFE_PATH')
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in [*root.parts[1:], *parts[:-1]]:
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd); fd = nxt
        obj = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        try:
            st = os.fstat(obj)
            if not stat.S_ISREG(st.st_mode) or st.st_size > limit:
                raise ValueError('UNSUPPORTED_FILE')
            chunks = []; total = 0
            while True:
                chunk = os.read(obj, min(65536, limit + 1 - total))
                if not chunk: break
                chunks.append(chunk); total += len(chunk)
                if total > limit: raise ValueError('FILE_TOO_LARGE')
            return b''.join(chunks)
        finally: os.close(obj)
    finally: os.close(fd)

def _png_header(data, width, height):
    if len(data) < 45 or data[:8] != b'\x89PNG\r\n\x1a\n':
        raise ValueError('PNG_REQUIRED')
    pos=8; first=True; idat=False; ended=False
    while pos < len(data):
        if pos+12>len(data):raise ValueError('PNG_TRUNCATED')
        length=struct.unpack_from('>I',data,pos)[0];end=pos+8+length
        if end+4>len(data):raise ValueError('PNG_TRUNCATED')
        typ=data[pos+4:pos+8];body=data[pos+8:end]
        if zlib.crc32(data[pos+4:end]) & 0xffffffff != struct.unpack_from('>I',data,end)[0]:raise ValueError('PNG_CRC')
        if first:
            if typ!=b'IHDR' or length!=13:raise ValueError('PNG_HEADER')
            w,h,bit,color,compression,filtering,interlace=struct.unpack('>IIBBBBB',body)
            if (w,h)!=(width,height) or (bit,color,compression,filtering,interlace)!=(16,0,0,0,0):raise ValueError('CALIBRATED_DEPTH_PNG_REQUIRED')
            first=False
        elif typ==b'IHDR':raise ValueError('PNG_DUPLICATE_HEADER')
        elif typ==b'IDAT':idat=True
        elif typ==b'IEND':
            if length or end+4!=len(data) or not idat:raise ValueError('PNG_END')
            ended=True
        pos=end+4
    if not ended:raise ValueError('PNG_END')

def collect_public_depth(trial, live, target, snapshot):
    target=Path(target); dest=target/'public-depth';dest.mkdir(mode=0o700,exist_ok=True)
    if dest.is_symlink() or target.is_symlink():raise ValueError('UNSAFE_EXPORT_DIRECTORY')
    # Known layout from trial_setup.prepare: root/instance/jail-trial. No actor path input.
    root=Path(live)/'instance/jail-trial/dsh-home/attachments/v1/file-objects'
    calls={};refs={};issues=[]
    for row in snapshot.get('records',[]):
        event=row.get('event',{});d=event.get('data',{})
        if event.get('type')=='tool/call':calls[d.get('callId')]=d.get('name')
        if event.get('type')!='tool/result':continue
        for block in d.get('message',{}).get('content',[]):
            if block.get('type')!='tool-result' or block.get('isError') or calls.get(block.get('toolCallId')) not in ('observe','navigation_act'):continue
            texts=[x.get('text','') for x in block.get('content',[]) if x.get('type')=='text']
            try:
                v=json.loads(texts[0]);v=v.get('canonical',v)
                if 'depth' not in v:continue
                if v.get('unit_id')!=trial['unit_id']:raise ValueError('UNIT_MISMATCH')
                seq=v.get('observation_sequence');depth=v['depth'];f=depth['file'];digest=f.get('attachmentId','')
                if type(seq) is not int or seq<0 or not re.fullmatch('sha256:[0-9a-f]{64}',digest):raise ValueError('INVALID_REFERENCE')
                if f.get('name')!=f'depth-{seq}-millimeters.png' or type(f.get('bytes')) is not int or not 33<=f['bytes']<=MAX_FILE_BYTES:raise ValueError('INVALID_REFERENCE')
                if depth.get('encoding')!='depth_mm_u16' or depth.get('meters_per_unit')!=.001:raise ValueError('INVALID_CALIBRATION')
                if any(type(depth.get(k)) is not int or not 1<=depth[k]<=8192 for k in ('width','height')) or depth['width']*depth['height']>4*1024*1024:raise ValueError('INVALID_DIMENSIONS')
                ref={'sequence':seq,'file':f,'width':depth['width'],'height':depth['height'],'encoding':depth['encoding'],'meters_per_unit':.001,'depth_intrinsics':v.get('depth_intrinsics')}
                if seq in refs:
                    if refs[seq]['reference']!=ref:
                        refs[seq]['conflict']=True;raise ValueError('SEQUENCE_CONFLICT')
                    refs[seq]['source_events'].append(event.get('seq'))
                else:refs[seq]={'reference':ref,'source_events':[event.get('seq')],'conflict':False}
            except (ValueError,TypeError,KeyError,IndexError) as exc:issues.append({'event_seq':event.get('seq'),'code':str(exc) if isinstance(exc,ValueError) else type(exc).__name__})
    exported=[];missing=[]
    for seq,entry in sorted(refs.items()):
        ref=entry['reference'];f=ref['file'];digest=f['attachmentId'][7:]
        try:
            if entry['conflict']:raise ValueError('SEQUENCE_CONFLICT')
            data=_read_under(root,[digest[:2],digest])
            if len(data)!=f['bytes'] or hashlib.sha256(data).hexdigest()!=digest:raise ValueError('FILE_INTEGRITY')
            _png_header(data,ref['width'],ref['height'])
            filename=f'{seq}-depth.png';path=dest/filename
            # Export directory is outer-owned; never overwrite existing evidence.
            with path.open('xb') as stream:stream.write(data)
            exported.append({**ref,'source_events':entry['source_events'],'sha256':digest,'bytes':len(data),'path':'public-depth/'+filename,'status':'exported'})
        except (OSError,ValueError) as exc:
            missing.append({**ref,'source_events':entry['source_events'],'code':str(exc) if isinstance(exc,ValueError) else type(exc).__name__})
    receipt={'schema':'public-depth-evidence.v1','collector_sha256':hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),'unit_id':trial['unit_id'],'phase':'post_body_collection','actor_inputs_changed':False,'sensor_calls':0,'references':len(refs),'exported':exported,'unavailable':missing,'issues':issues,'validation':'exact public ref hash/size and PNG header/chunk CRC; numeric decode remains independent replay','source_snapshot_sha256':hashlib.sha256(json.dumps(snapshot,sort_keys=True).encode()).hexdigest()}
    (target/'public-depth-manifest.json').write_text(json.dumps(receipt,indent=2)+'\n')
    return receipt
