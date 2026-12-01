#!/usr/bin/env python3
"""Bounded read-only recovery of public task RGB attachments. No simulator/model calls.
Remote mode reads exact source-bound trial files; only sanitized metadata/PNG bytes leave it.
"""
import argparse,base64,collections,fcntl,hashlib,io,json,os,pathlib,re,subprocess,tarfile,tempfile,time
from datetime import datetime,timezone
ROOT=pathlib.Path(__file__).resolve().parents[1]
NAMESPACES=['local-b0-v1','local-rxr-b0-v1','local-objectnav-b0-v1','local-ovon-b0-v1','local-goat-b0-v1','local-eqa-b0-v1','prompt-authoring-a1','prompt-authoring-a2','prompt-authoring-a3','p3-selection-v1','p3-rxr-selection-v1','p3-objectnav-selection-v1','action-feedback-m1','m2-keyframes-dev4-a1','eqa-aux-distance-a1','eqa-aux-distance-a1/supplemental-v1']
sha=lambda b:hashlib.sha256(b).hexdigest()
def read(p,default=None):
 try:return json.loads(pathlib.Path(p).read_text())
 except (OSError,ValueError):return default

def atomic(p,d):
 p=pathlib.Path(p);p.parent.mkdir(parents=True,exist_ok=True);b=json.dumps(d,ensure_ascii=False,indent=2)+'\n'
 if p.exists() and p.read_text()==b:return
 q=p.with_name(p.name+'.tmp');q.write_text(b);q.chmod(0o600);q.replace(p)

def validate_source(row):
 p=pathlib.PurePosixPath(row['source_path']); parts=p.parts
 if '..' in parts or row['split'] not in ('dev','selection') or row['namespace'] not in NAMESPACES:raise ValueError('nonpublic/unowned source')
 expected=f'/data/nas_ray/home/user/ClawSpineVLN72h/{row["run_id"]}/habitat/{row["namespace"]}/results/'
 if not str(p).startswith(expected) or not re.fullmatch(r'(dev|selection)-g\d+/s\d+/[a-f0-9]{32}/receipt.private.json',str(p)[len(expected):]):raise ValueError('source path binding')
 if p.parent.name!=row['trial_id'] or not str(p)[len(expected):].startswith(row['split']+'-'):raise ValueError('source split/trial binding')
 return pathlib.Path(str(p))

def parse_frames(journal,receipt):
 if journal.get('header',{}).get('id')!=receipt.get('session_id'):raise ValueError('journal session mismatch')
 frames=[];seen=set()
 for rec in journal.get('records',[]):
  e=rec.get('event',{})
  if e.get('type')!='tool/result':continue
  for result in e.get('data',{}).get('message',{}).get('content',[]):
   content=result.get('content',[]) if isinstance(result,dict) else []
   if not isinstance(content,list):continue
   metadata=None
   for item in content:
    if item.get('type')=='text':
     try:v=json.loads(item.get('text',''))
     except ValueError:continue
     if isinstance(v,dict) and 'observation_sequence' in v and v.get('unit_id')==receipt['unit_id']:metadata=v;break
   if not metadata:continue
   seq=metadata['observation_sequence']
   for item in content:
    a=item.get('attachment',{})
    if item.get('type')!='image' or a.get('name')!=f'observation-{seq}.png' or a.get('mediaType')!='image/png':continue
    h=a.get('attachmentId','').removeprefix('sha256:')
    if not re.fullmatch('[a-f0-9]{64}',h) or (seq,h) in seen:continue
    seen.add((seq,h));frames.append({'sha256':h,'observation_sequence':seq,'capture_monotonic_seconds':metadata.get('timestamp_seconds'),'elapsed_seconds':metadata.get('elapsed_seconds'),'primitive_steps':metadata.get('primitive_steps'),'event_time':e.get('time'),'event_seq':e.get('seq')})
 return frames

def safe_members(tar):
 total=0
 for i,m in enumerate(tar):
  p=pathlib.PurePosixPath(m.name)
  if i>150000 or m.size>256*1024*1024:raise ValueError('archive member bound')
  if p.is_absolute() or '..' in p.parts :raise ValueError('unsafe archive member')
  total+=m.size
  if total>4*1024**3:raise ValueError('archive expanded bound')
  if m.isfile() or m.isdir():yield m # Links/devices are never followed or extracted.

def recover(row):
 p=validate_source(row);r=read(p)
 if not r or any(r.get(k)!=row[k] for k in ('trial_id','candidate_id','model','unit_id')):raise ValueError('receipt binding mismatch')
 if not r.get('finished_at') or not r.get('admitted'):return {'status':'terminal_unexecuted_no_frames'}
 if r.get('configuration_sha256')!=row['configuration_sha256']:raise ValueError('configuration mismatch')
 j=p.with_name('native-follow.private.json');a=p.with_name('evidence.private.tgz')
 if not j.exists() or not a.exists():return {'status':'missing_archive_or_journal'}
 if j.stat().st_size>64*1024**2 or a.stat().st_size>1024**3:raise ValueError('source size bound')
 frames=parse_frames(read(j,{}),r)
 if not frames:return {'status':'missing_bound_rgb_metadata'}
 # Uniform chronological sampling is bounded and independent of outcome.
 original=len(frames);indices=sorted(set(round(i*(original-1)/min(119,original-1)) for i in range(min(120,original)))) if original>1 else [0]
 frames=[frames[i] for i in indices];wanted={f['sha256'] for f in frames};images={};size=0;videos=0
 with tarfile.open(a,'r:gz') as t:
  for m in safe_members(t):
   if m.isfile() and m.name.endswith(('.mp4','.webm')):videos+=1
   h=pathlib.PurePosixPath(m.name).name
   if not m.isfile() or h not in wanted or '/attachments/v1/objects/' not in m.name:continue
   if m.size>2*1024**2:raise ValueError('image size bound')
   b=t.extractfile(m).read();size+=len(b)
   if size>24*1024**2:raise ValueError('frame payload bound')
   if sha(b)!=h or not b.startswith(b'\x89PNG\r\n\x1a\n'):raise ValueError('invalid PNG/hash')
   images[h]=base64.b64encode(b).decode()
 if set(images)!=wanted:return {'status':'missing_attachment_bytes','expected':len(wanted),'found':len(images)}
 return {'status':'recovered','receipt_sha256':sha(p.read_bytes()),'source_started_at':r.get('started_at'),'source_finished_at':r['finished_at'],'source_status':r['status'],'task_success':r.get('body_receipt',{}).get('metrics',{}).get('success'),'frames':frames,'images':images,'source_frame_count':original,'selected_frame_count':len(frames),'continuous_files_unverified':videos,'archive_bytes':a.stat().st_size,'archive_mtime_ns':a.stat().st_mtime_ns}

def discover(root):
 rows={};sources=[]
 for ns in NAMESPACES:
  base=root/'private/habitat'/ns
  files=[base/'observed/latest-facts.private.json',base/'comparison-facts.private.json',base/'observed/terminal-facts.private.json']
  for p in files:
   d=read(p,{})
   if not isinstance(d,dict):continue
   if p.exists():sources.append(str(p.relative_to(root)))
   for f in d.get('facts',[]):
    r=f.get('receipt',{});source=f.get('source_path','');split=f.get('cohort') or ('selection' if '/selection-' in source else 'dev' if '/dev-' in source else None)
    if split not in ('dev','selection') or not r.get('finished_at'):continue
    row={k:r.get(k) for k in ['trial_id','candidate_id','model','unit_id','configuration_sha256','suite','scored','status','job_id']};row.update(namespace=ns,split=split,source_path=source,run_id=root.name)
    try:validate_source(row)
    except (ValueError,KeyError,TypeError):continue
    rows[(row['trial_id'],row['candidate_id'],row['model'])]=row
 return sorted(rows.values(),key=lambda r:(r['namespace'],r['model'],r['status'],r['trial_id'])),sources

def publish(root,row,data,state):
 media=root/'results/media';media.mkdir(exist_ok=True);frames=data['frames'];identity=sha(json.dumps([row['trial_id'],row['candidate_id'],row['model'],[f['sha256'] for f in frames]],sort_keys=True).encode());mid='task-replay-'+identity[:20]
 # Same actual captures cannot create another demo under another trial identity.
 capture_hash=sha(json.dumps([f['sha256'] for f in frames]).encode())
 if any(x.get('capture_hash')==capture_hash for x in state.values() if isinstance(x,dict)):return {'status':'duplicate_frames','capture_hash':capture_hash}
 output=media/(mid+'.mp4');duration=max(3,len(frames)*.5)
 if not output.exists():
  with tempfile.TemporaryDirectory(prefix='dashboard-media-') as td:
   temp=pathlib.Path(td);listing=[]
   for i,f in enumerate(frames):
    (temp/f'{i:04}.png').write_bytes(base64.b64decode(data['images'][f['sha256']]))
    listing += [f"file '{i:04}.png'",f'duration {duration/len(frames)}']
   listing.append(f"file '{len(frames)-1:04}.png'");(temp/'frames.txt').write_text('\n'.join(listing))
   (temp/'label.txt').write_text('OBSERVATION REPLAY | NONCONTINUOUS | NO FRAME INTERPOLATION\n'+row['suite']+' | '+row['model']+' | '+row['status']+'\n'+str(len(frames))+' sampled captures | equal frame holds; see provenance for capture times')
   subprocess.run(['ffmpeg','-hide_banner','-loglevel','error','-threads','1','-f','concat','-safe','1','-i','frames.txt','-vf',"scale=672:672:force_original_aspect_ratio=decrease,pad=672:780:0:0:black,drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf:textfile=label.txt:fontcolor=white:fontsize=12:x=8:y=690",'-t',str(duration),'-r','10','-c:v','libx264','-threads','1','-pix_fmt','yuv420p','-movflags','+faststart','-y',str(temp/'out.mp4')],cwd=temp,check=True,timeout=120)
   output.write_bytes((temp/'out.mp4').read_bytes());output.chmod(0o600)
 provenance={k:v for k,v in data.items() if k!='images'};provenance.update({k:v for k,v in row.items() if k!='source_path'},capture_hash=capture_hash,recording_kind='observation_frame_timelapse',continuous_recording=False,timing='equal frame hold; acquisition times in frames; unrecorded motion unknown')
 atomic(media/(mid+'.source.json'),provenance)
 with (media/'.index.lock').open('a') as lock:
  fcntl.flock(lock,fcntl.LOCK_EX);manifest=read(media/'manifest.json',[])
  if not any(x['media_id']==mid for x in manifest):manifest.append({'media_id':mid,'file':output.name,'sha256':sha(output.read_bytes()),'bytes':output.stat().st_size,'split':row['split'],'recording_kind':'observation_frame_timelapse'})
  atomic(media/'manifest.json',manifest)
  eventfile=root/'results/events/dashboard-media-incremental.jsonl';existing=[json.loads(l) for l in eventfile.read_text().splitlines()] if eventfile.exists() else []
  if not any(e['payload']['media_id']==mid for e in existing):
   payload={'media_id':mid,'title':row['suite']+' · 真实任务观察回放','outcome':row['status'],'duration_seconds':duration,'original_duration_seconds':None,'edited':True,'recording_kind':'observation_frame_timelapse','source_frame_count':len(frames),'scored':row['scored'],'task_success':data['task_success'],'source_evidence':{**{k:data[k] for k in ['receipt_sha256','source_started_at','source_finished_at']},'job_id':row['job_id'],'source_frame_manifest':f'results/media/{mid}.source.json','frames':frames},'limitations':['非连续观察帧回放；帧间运动没有记录，不作为连续自主成功录像。','按时间均匀采样；来源共 '+str(data['source_frame_count'])+' 帧；原始任务结果不改写。']}
   e={'event_id':'media-'+mid,'source_id':'dashboard-media-incremental','source_seq':len(existing)+1,'run_id':root.name,'type':'demo','occurred_at':datetime.now(timezone.utc).isoformat(),'model':row['model'],'candidate_id':row['candidate_id'],'attempt_id':row['trial_id'],'suite':row['suite'],'split':row['split'],'payload':payload}
   with eventfile.open('a') as f:f.write(json.dumps(e,ensure_ascii=False)+'\n')
 return {'status':'published','media_id':mid,'capture_hash':capture_hash,'source_frame_count':len(frames)}

def main(root=ROOT,limit=8):
 cache=root/'private/dashboard-media';cache.mkdir(parents=True,exist_ok=True,mode=0o700)
 with (cache/'run.lock').open('a') as lock:
  try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
  except BlockingIOError:return
  state=read(cache/'state.json',{});rows,sources=discover(root);buckets=collections.Counter();selected=[]
  published_trials={d.get('trial_id') for p in (root/'results/media').glob('*.source.json') if isinstance((d:=read(p)),dict)}
  for row in rows:
   group=(row['suite'],row['model'],row['split'],row['status']);key=row['trial_id'];previous=state.get(key,{})
   if row['trial_id'] in published_trials or previous.get('status')=='published':buckets[group]+=1;continue
   if buckets[group]>=2 or time.time()-previous.get('checked',0)<21600:continue
   selected.append(row);buckets[group]+=1
  selected.sort(key=lambda r:(buckets[(r['suite'],r['model'],r['split'],r['status'])],r['suite'],r['model'],r['split'],r['status']))
  bysuite=collections.defaultdict(list)
  for row in selected:bysuite[(row['suite'],row['model'])].append(row)
  selected=[]
  while bysuite and len(selected)<limit:
   for suite in list(bysuite):
    selected.append(bysuite[suite].pop(0))
    if not bysuite[suite]:del bysuite[suite]
    if len(selected)>=limit:break
  new=0
  for row in selected:
   if len(published_trials)+new>=96:break
   if sum(p.stat().st_size for p in (root/'results/media').glob('*') if p.is_file())>1024**3:break
   try:
    code=pathlib.Path(__file__).read_text().rsplit("\nif __name__ == '__main__':",1)[0]+ '\nprint(json.dumps(recover('+repr(row)+')))\n'
    result=subprocess.run(['ssh','-o','BatchMode=yes','-o','ConnectTimeout=15','dev_H100','python','-'],input=code,text=True,capture_output=True,timeout=150)
    if result.returncode:raise ValueError('remote recovery failed: '+result.stderr[-250:])
    if len(result.stdout)>40*1024**2:raise ValueError('response size bound')
    data=json.loads(result.stdout)
    value=publish(root,row,data,state) if data.get('status')=='recovered' else data
    new+=value.get('status')=='published'
   except Exception as e:value={'status':'recovery_error','error':str(e)[:300]}
   state[row['trial_id']]={**value,'checked':time.time(),'suite':row['suite'],'model':row['model'],'split':row['split'],'candidate_id':row['candidate_id']};atomic(cache/'state.json',state)
  media=root/'results/media';status=read(media/'status.json',{});manifest=read(media/'manifest.json',[])
  task_sources=[d for p in media.glob('*.source.json') if isinstance((d:=read(p)),dict) and d.get('trial_id') and (d.get('frames') or d.get('recording_kind')=='observation_frame_timelapse')]
  unique_sources={d['trial_id']:d for d in task_sources}
  status.update(recovered_task_trials=len(unique_sources),recovered_task_observation_captures=sum(len(d.get('frames',[])) for d in unique_sources.values()),indexed_count=len(manifest),incremental_index={'last_run_at':datetime.now(timezone.utc).isoformat(),'new_this_run':new,'eligible_public_trials':len(rows),'attempted_this_run':len(selected),'max_trials_per_run':limit,'max_published_trials':96,'max_media_bytes':1073741824,'coverage_policy':'Up to 2 per suite/model/split/status; total 96 trial cap; known missing sources retry after 6h; new cohorts discovered every run','retry_missing_seconds':21600,'sources':sources,'coverage':list(state.values()),'cadence':'15 minutes; deterministic CPU-only service; no LLM calls','continuous_recording_hook':'Future prospective condition only; not applied to current frozen benchmark'})
  g1=read(root/'reports/dashboard-clarity-g1-media-gaps.json',[])
  status['g1_registry_audit']=g1
  status['gaps']=[{'scope':'public_task_artifacts','detail':f'已发现 {len(rows)} 条公开任务终态来源；按套件 / 模型 / 划分 / 状态分层回收。无附件 / 元数据或超界来源显式保留；未审计来源不宣称有连续录像。'}]
  if g1:status['gaps'].append({'scope':'G1_diagnostics','detail':f'已核对 {len(g1)} 个 G1 公开作业注册表；已有 frame indexes 仍需独立任务生命周期绑定适配，本轮未发布，不能将执行片段冒充完整任务录像。'})
  atomic(media/'status.json',status);print(json.dumps({'new':new,'indexed':len(manifest),'eligible':len(rows),'attempted':len(selected)}))
if __name__ == '__main__':
 parser=argparse.ArgumentParser();parser.add_argument('--limit',type=int,default=8);args=parser.parse_args();main(limit=min(16,max(1,args.limit)))
