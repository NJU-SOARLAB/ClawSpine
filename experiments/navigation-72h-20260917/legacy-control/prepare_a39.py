from pathlib import Path
import json,shutil,uuid,datetime,hashlib,subprocess,fcntl
R=Path.cwd();old=R/'control/habitat/short-horizon-a38';H=R/'control/habitat/memory-delivery-a39';P=R/'private/habitat/memory-delivery-a39';H.mkdir();P.mkdir(mode=0o700)
now=datetime.datetime.now(datetime.timezone.utc).isoformat();review='review-20260919T063735Z-c5a529';ident={'cohort_id':'memory-delivery-a39-'+uuid.uuid4().hex,'review_id':review,'created_at':now};(H/'identity.json').write_text(json.dumps(ident))
for n in ['prepare.py','build_jobs.py','worker.py','durable_supervisor.py','submit.py','collect.py','job_status.py','summarize_behavior.py','continuation_evidence.py','first_observation_check.py','feedback_evidence.py']:
 s=(old/n).read_text().replace('short-horizon-a38','memory-delivery-a39').replace('A38','A39');(H/n).write_text(s)
for n in ['control-source-overlay.tgz','candidate-source-overlay.tgz','source-change.json']:shutil.copyfile(old/n,H/n)
for n in ['native-tree-input.json','candidate-native-tree-input.json','selected-templates.private.json']:shutil.copyfile(R/'private/habitat/short-horizon-a38'/n,P/n)
for n in ['memory-base.tgz','memory-tree.json','package.json']:shutil.copyfile(old/'prospective-memory-delivery'/n,H/n)
s=(H/'prepare.py').read_text();anchor="nts=[put(";idx=s.index(anchor)
s=s[:idx]+'''memory_manifest=put('memory-tree.json',raw=(H/'memory-tree.json').read_bytes())
memory_archive=put('memory-base.tgz',raw=(H/'memory-base.tgz').read_bytes())
dep_ref=next(f for f in parent['files']if f['role']=='dependency_manifest');deps=read(dep_ref)
for item in deps['files']:
 if item['path'].endswith('/memory-base.tgz'):item.update(memory_archive)
dependency_manifest=put('dependency-files.json',deps)
'''+s[idx:]
s=s.replace("dep['source_trees']['MEMORY_SOURCE']['root']=root+'/memory-source'", "dep['source_trees']['MEMORY_SOURCE']={'root':root+'/memory-source','manifest':memory_manifest}")
s=s.replace("runtime.update(deployment=dep,source_overlay_sha256=source_hashes[number%2])", "runtime.update(deployment=dep,source_overlay_sha256=source_hashes[number%2],dependency_inventory_sha256=dependency_manifest['sha256'],condition_id='memory-delivery-minimum11-a39')")
s=s.replace("elif f['role']=='modules'", "elif f['role']=='source'and Path(f['path']).name=='memory-tree.json':f.update(memory_manifest)\n  elif f['role']=='dependency_manifest':f.update(dependency_manifest)\n  elif f['role']=='dependency'and Path(f['path']).name=='memory-base.tgz':f.update(memory_archive)\n  elif f['role']=='modules'")
s=s.replace("'hypothesis':'A37 supplied", "'shared_observation_condition':'minimum11-memory-delivery-a39; both arms; no cross-cohort repair-gain attribution','hypothesis':'A38 Qwen interrupted on a9x21crop; fix shared observation delivery before repeat prompt comparison in fresh identities. A37 supplied")
(H/'prepare.py').write_text(s)
s=(H/'build_jobs.py').read_text();s=s.replace('bootstrap_template=bootstrap',"bootstrap_template=bootstrap.replace('10ee7480c87e8db8d0ab8dda9f70902ddb1e5e6a88a65a5dedf3c9fcaa7839e0',sha(H/'memory-base.tgz')).replace('/data/nas_ray/home/user/ClawSpineVLN72h/'+R.name+'/habitat/driver-pilot-a3/memory-base.tgz',N+'/memory-base.tgz')")
s=s.replace("H/'durable_supervisor.py',P/'cleanup.json'", "H/'durable_supervisor.py',H/'memory_delivery_check.py',P/'cleanup.json'")
s=s.replace("for name in ['worker.py','durable_supervisor.py']", "for name in ['worker.py','durable_supervisor.py','memory_delivery_check.py']")
(H/'build_jobs.py').write_text(s)
s=(R/'control/memory/tests/test_image_delivery.py').read_text();s=s.replace('import base64','import os\nimport base64').replace('str(Path(__file__).resolve().parents[1])',"str(Path(os.environ['MEMORY_SOURCE'])/'control/memory')")
s=s.replace('[(1, 1), (8, 11), (10, 12), (70, 1)]','[(9, 21), (1, 1), (8, 11), (10, 12), (70, 1)]');(H/'memory_delivery_check.py').write_text(s)
s=(H/'worker.py').read_text();anchor="  entry=Path(os.environ['INTEGRATED_SOURCE'])"
pos=s.index(anchor);s=s[:pos]+'''  stage.update(stage='MEMORY_DELIVERY_CHECK');save()
  manifest=bound(bound(cfg['bindings']['candidate'])['deployment']['source_trees']['MEMORY_SOURCE']['manifest'])
  memory_root=Path(os.environ['MEMORY_SOURCE'])
  for relative,digest in manifest['files'].items():
   if sha(memory_root/relative)!=digest:raise ValueError('MEMORY_SOURCE_CHANGED')
  check=subprocess.run([os.environ['MEMORY_PYTHON'],str(root/'memory_delivery_check.py')],capture_output=True,text=True,timeout=45)
  (out/'memory-delivery-check.private.txt').write_text(check.stdout+check.stderr)
  if check.returncode:raise ValueError('MEMORY_DELIVERY_CHECK_FAILED')
  stage['memory_delivery_check']={'status':'PASS','source_files':len(manifest['files']),'sidecar_sha256':sha(memory_root/'control/memory/sidecar.py'),'scope':'four real sidecar query/Gateway fixture checks including9x21; no model or simulator call'};save()
'''+s[pos:];(H/'worker.py').write_text(s)
s=(H/'collect.py').read_text().replace("'worker-stage.private.json','worker.private.log'", "'worker-stage.private.json','memory-delivery-check.private.txt','worker.private.log'");(H/'collect.py').write_text(s)
# Revalidate exact resolved recovery rather than reopening the old incident.
ledger=json.loads((R/'control/operations-incidents.json').read_text());inc=ledger['incidents'];inc=list(inc.values())if isinstance(inc,dict)else inc;i=next(x for x in inc if x['id']=='native-pair-a31-shell-approval-wait');assert i['status']=='RESOLVED'
e=json.loads((old/'recovery-consumed.json').read_text());assert all(hashlib.sha256((R/x['path']).read_bytes()).hexdigest()==x['sha256']for x in e['evidence']);e.update(at=now,review_id=review);(H/'recovery-consumed.json').write_text(json.dumps(e,indent=2))
b=json.loads((R/'reports/continuation-status.json').read_text());aud=[]
for row in b['branches']:
 state=subprocess.run(['systemctl','--user','show',row['unit'],'--property=MainPID,ActiveState'],capture_output=True,text=True,check=True).stdout
 receipts=[]
 for key in ['continuation_path','result_path']:
  p=R/row[key];receipts.append({'path':row[key],'exists':p.exists(),'sha256':hashlib.sha256(p.read_bytes()).hexdigest()if p.exists()else None,'inspection':'read JSON receipt'if p.exists()and isinstance(json.loads(p.read_text()),dict)else 'Missing historical receipt; exact closure and result inspected; no retry'})
 aud.append({'branch_id':row['branch_id'],'state':row['state'],'fingerprint':row['fingerprint'],'live_unit':state,'receipts':receipts})
(H/'ownership-audit.json').write_text(json.dumps({'at':now,'branches':aud},indent=2))
with (R/'control/checkpoint-write.lock').open('a')as lock:
 fcntl.flock(lock,fcntl.LOCK_EX);p=R/'control/HANDOFF.md';t=p.with_suffix('.tmp');t.write_text('# A39 preparing repaired shared memory delivery — '+now+'\n\nFresh four-trial DEV comparison within Qwen/DeepSeek on reused task; A38 prompts and A37 dispatcher fixed, both arms get193-file pinned memory source with one repaired sidecar. Worker verifies actual source and tiny-image query/Gateway before native admission. Bound4GPUx900s=1GPUh. A38 failures retained. Same evolutionSID/Krill/CODEX_HOME, deadline2026-09-20T18:30:02.152112Z,8GPU576GPUh, original228/closed50/G1-48 preserved.\n\n'+p.read_text());t.replace(p)
print(json.dumps({'namespace':str(H.relative_to(R)),'cohort_id':ident['cohort_id'],'branches':[{'id':r['branch_id'],'state':r['state'],'live':r['live_unit']}for r in aud]}))
