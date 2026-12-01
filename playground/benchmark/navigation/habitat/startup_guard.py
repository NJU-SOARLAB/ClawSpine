"""Structural sensor validity plus non-gating visual-content diagnostics.

No model, simulator, renderer, private pose or prompt changes. UNKNOWN describes
image content; it does not prevent admission or require a semantic reviewer.
"""
import hashlib,json,math,time
from pathlib import Path
import numpy as np
from PIL import Image

def assess(rgb,depth,contract):
 r=np.asarray(rgb);d=np.asarray(depth);reasons=[]
 if d.ndim==3 and d.shape[-1]==1:d=d[...,0]
 if r.dtype!=np.uint8 or r.ndim!=3 or r.shape[2]!=3 or not all(r.shape[:2]):return {'status':'FAIL','reasons':['RGB_SHAPE_DTYPE'],'metrics':{}}
 if d.ndim!=2 or not all(d.shape) or not (np.issubdtype(d.dtype,np.floating) or np.issubdtype(d.dtype,np.integer)):
  return {'status':'FAIL','reasons':['DEPTH_SHAPE_DTYPE'],'metrics':{}}
 if not np.isfinite(d).all():return {'status':'FAIL','reasons':['INVALID_DEPTH'],'metrics':{'depth_finite_fraction':float(np.isfinite(d).mean())}}
 gray=r.astype(np.float32).mean(-1);row=float(np.abs(np.diff(gray,axis=0)).mean()) if gray.shape[0]>1 else 0.;col=float(np.abs(np.diff(gray,axis=1)).mean()) if gray.shape[1]>1 else 0.;flat=float(gray.std())<.5;stripe=row>8 and row>6*max(col,.001)
 # A few hot pixels can give an otherwise empty image a large standard
 # deviation. Use robust spatial support, independent of mean brightness.
 # These content diagnostics are not proof of renderer failure.
 low,median,high=np.percentile(gray,[.5,50,99.5])
 structured_fraction=float((np.abs(gray-median)>2).mean())
 sparse=high-low<=1 and structured_fraction<.005
 if flat:reasons.append('LOW_VISUAL_STRUCTURE')
 if sparse:reasons.append('SPARSE_VISUAL_STRUCTURE')
 if stripe:reasons.append('ROW_DISCONTINUITY')
 calibration=contract.get('depth',{});lo=calibration.get('min_m');hi=calibration.get('max_m')
 if not all(type(v) in (float,int) and math.isfinite(v) for v in (lo,hi)) or not 0<=lo<hi:return {'status':'FAIL','reasons':['DEPTH_CALIBRATION_INVALID'],'metrics':{}}
 for k in ('intrinsics','depth_intrinsics'):
  a=np.asarray(contract.get(k))
  if a.shape!=(3,3) or not np.issubdtype(a.dtype,np.number) or not np.isfinite(a).all() or np.iscomplexobj(a) or a[0,0]<=0 or a[1,1]<=0:return {'status':'FAIL','reasons':['CAMERA_CALIBRATION_INVALID'],'metrics':{}}
 if calibration.get('normalized') and (d.min()<0 or d.max()>1):return {'status':'FAIL','reasons':['DEPTH_NORMALIZATION_RANGE'],'metrics':{}}
 if not calibration.get('normalized') and (d.min()<0 or d.max()>hi):return {'status':'FAIL','reasons':['DEPTH_RANGE'],'metrics':{}}
 metrics={'rgb_sha256':hashlib.sha256(r.tobytes()).hexdigest(),'depth_finite_fraction':float(np.isfinite(d).mean()),'brightness':float(gray.mean()),'gray_std':float(gray.std()),'row_difference':row,'column_difference':col,'depth_std':float(d.std()),'robust_gray_span':float(high-low),'structured_fraction':structured_fraction}
 return {'status':'UNKNOWN' if reasons else 'CLEAR','reasons':reasons,'metrics':metrics,'structurally_valid':True,
         'meaning':'Content quality is diagnostic only; valid sparse or uniform input remains usable'}

def check_first_observation(observation,contract,output):
 start=time.monotonic();p=Path(output);p.mkdir(parents=True,exist_ok=False,mode=0o700)
 result=assess(observation['rgb'],observation['depth'],contract)
 # Preserve exact data for outer diagnosis, not normalized screenshots.
 np.savez(p/'first-rgbd.npz',rgb=observation['rgb'],depth=observation['depth'])
 rgb=np.asarray(observation['rgb'])
 if rgb.dtype==np.uint8 and rgb.ndim==3 and rgb.shape[2]==3 and all(rgb.shape[:2]):Image.fromarray(rgb).save(p/'first-rgb.png')
 result.update(schema='navigation.first-observation-triage.v2',elapsed_seconds=time.monotonic()-start,owner='deterministic_input_validation',content_quality_is_admission=False,artifacts={f.name:hashlib.sha256(f.read_bytes()).hexdigest() for f in p.iterdir()})
 (p/'receipt.json').write_text(json.dumps(result,indent=2)+'\n')
 if result['status']=='FAIL':raise RuntimeError('SENSOR_INPUT_INVALID:'+','.join(result['reasons']))
 return result
