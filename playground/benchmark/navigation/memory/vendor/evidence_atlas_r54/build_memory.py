"""Evidence Atlas: a compact index linking object hypotheses to RGB-D observations."""
import argparse
from collections import Counter
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import sys
import numpy as np
from PIL import Image
from atlas_geometry import project, associate
from atlas_enrichment import enrich
from atlas_multiview import build_alternates
from atlas_view_descriptions import enrich_alternates
from atlas_visibility import surface_sample, record_visibility
from spatial_memory_evaluation.autodesign.sandbox.batch_build import add_single_or_batch_arguments, run_single_or_batch_from_args
from spatial_memory_evaluation.common.build_accounting import BuildPhaseTimer, write_build_log_with_accounting
from spatial_memory_evaluation.data import load_layout_timebase
from providers import load_detector as load_yoloe, load_embedder as load_qwen3_vl_embedding


def plain(a):
    return np.asarray(a).round(4).tolist()


def build_memory(layout_dir, output_package_dir, scene_id):
    timer = BuildPhaseTimer()
    started = datetime.now(timezone.utc).isoformat()
    layout, out = Path(layout_dir), Path(output_package_dir)
    with timer.phase('input_io'):
        paths = sorted(p for p in (layout/'rgb').iterdir() if p.suffix.lower() in {'.jpg','.jpeg','.png'})
        ids = tuple(p.stem for p in paths)
        seconds = load_layout_timebase(layout, ids, required=True).frame_seconds
        info = json.loads((layout/'camera_info.json').read_text())
        intrinsic = np.asarray(info['intrinsics'],dtype=float)
    with timer.phase('initialization'):
        detector = load_yoloe()
        embedder = load_qwen3_vl_embedding()
        nodes, frames = [], []
        visibility_stats = Counter()
    with timer.phase('output_write'):
        for directory in ['memory','evidence/crops','evidence/frames','raw_links']:
            (out/directory).mkdir(parents=True,exist_ok=True)
    with timer.phase('method_compute'):
        # Input is already an admitted keyframe prefix. Stable frame IDs across snapshots.
        selected = range(len(paths))
    for seq, index in enumerate(selected):
        path = paths[index]
        with timer.phase('input_io'):
            rgb = Image.open(path).convert('RGB')
            array = np.asarray(rgb)
            depth = np.asarray(Image.open(layout/'depth'/f'{path.stem}.png'))
            pose = np.loadtxt(layout/'pose'/f'{path.stem}.txt')
        with timer.phase('method_compute'):
            if not np.isfinite(pose).all():
                continue
            t = float(seconds[path.stem])
            f = {'id':f'f{seq}', 'time_seconds':t, 'camera_position':plain(pose[:3,3]),
                 'camera_rotation':plain(pose[:3,:3]), 'objects':[],
                 'image_path':f'evidence/frames/f{seq}.jpg'}
            result = detector.predict(array[:,:,::-1].copy(),conf=.16,verbose=False,retina_masks=True,max_det=60)
            used = set()
            if result and result[0].boxes is not None and result[0].masks is not None:
                r = result[0]
                boxes = r.boxes.xyxy.detach().cpu().numpy()
                confs = r.boxes.conf.detach().cpu().numpy()
                classes = r.boxes.cls.detach().cpu().numpy().astype(int)
                masks = r.masks.data.detach().cpu().numpy()
                for box,conf,cls,mask in zip(boxes,confs,classes,masks):
                    label = str(r.names[int(cls)])
                    geometry = project(depth,mask,pose,intrinsic,array.shape)
                    if geometry is None:
                        continue
                    center,lo,hi = geometry
                    j = associate(nodes,center,lo,hi,label,used)
                    x1,y1,x2,y2 = box
                    area = max(0,x2-x1)*max(0,y2-y1)
                    quality = float(conf)*math.sqrt(area)/(1+np.linalg.norm(center-pose[:3,3])*.025)
                    margin = .10*max(x2-x1,y2-y1)
                    crop_box = (max(0,int(x1-margin)),max(0,int(y1-margin)),min(rgb.width,int(x2+margin)),min(rgb.height,int(y2+margin)))
                    if crop_box[2]-crop_box[0] < 8 or crop_box[3]-crop_box[1] < 8:
                        continue
                    if j is None:
                        j=len(nodes)
                        nodes.append({'id':f'o{j}','center':center,'lo':lo,'hi':hi,'votes':Counter(),
                                      'observations':[],'centers':[],'lows':[],'highs':[],
                                      'best_quality':-1,'max_confidence':0.})
                    n=nodes[j]
                    used.add(j)
                    n['votes'][label]+=float(conf)
                    n['centers'].append(center)
                    n['lows'].append(lo)
                    n['highs'].append(hi)
                    n['center']=np.median(n['centers'],axis=0)
                    n['lo']=np.median(n['lows'],axis=0)
                    n['hi']=np.median(n['highs'],axis=0)
                    n['max_confidence']=max(n['max_confidence'],float(conf))
                    n['observations'].append({'frame_id':f['id'],'time_seconds':t,'position_3d':plain(center),'detector_label':label,
                                              'box_xyxy_normalized':plain(box/np.array([rgb.width,rgb.height,rgb.width,rgb.height]))})
                    f['objects'].append(n['id'])
                    n['_surface_points']=surface_sample(depth,mask,pose,intrinsic,array.shape)
                    n['_surface_frame_id']=f['id']
                    n['_surface_time_seconds']=t
                    if quality > n['best_quality']:
                        crop=rgb.crop(crop_box)
                        crop.thumbnail((224,224))
                        n.update(best_quality=quality,best_crop=crop,best_frame=f['id'],best_time=t)
            retained = rgb.copy()
            retained.thumbnail((640,480))
            frames.append(f)
            record_visibility(nodes,f,depth,pose,intrinsic,array.shape,visibility_stats)
        with timer.phase('output_write'):
            retained.save(out/f['image_path'],quality=70)
        if seq%50 == 0:
            print(f'Atlas {scene_id}: {seq+1}/{len(selected)} views, {len(nodes)} hypotheses',flush=True)
    with timer.phase('method_compute'):
        nodes = [n for n in nodes if len(n['observations'])>=2 or n['max_confidence']>=.35]
        keepids={n['id'] for n in nodes}
        for f in frames:
            f['objects']=[i for i in f['objects'] if i in keepids]
        vector_rows=[]
        # Keep one unaveraged high-quality appearance descriptor per hypothesis.
        for i in range(0,len(nodes),24):
            batch=nodes[i:i+24]
            encoded=np.asarray(embedder.encode([{'image':n['best_crop']} for n in batch]),dtype=np.float32)
            vector_rows.extend(encoded)
        object_vectors=np.asarray(vector_rows,dtype=np.float32).reshape(len(nodes),embedder.dimension)
        object_vectors/=np.maximum(np.linalg.norm(object_vectors,axis=1,keepdims=True),1e-8)
    frame_vectors=[]
    for i in range(0,len(frames),24):
        with timer.phase('input_io'):
            images=[Image.open(out/f['image_path']).convert('RGB') for f in frames[i:i+24]]
        with timer.phase('method_compute'):
            frame_vectors.extend(np.asarray(embedder.encode([{'image':im} for im in images]),dtype=np.float32))
    with timer.phase('method_compute'):
        frame_vectors=np.asarray(frame_vectors,dtype=np.float32).reshape(len(frames),embedder.dimension)
        frame_vectors/=np.maximum(np.linalg.norm(frame_vectors,axis=1,keepdims=True),1e-8)
    with timer.phase('output_write'):
        for n in nodes:
            n['best_crop'].save(out/'evidence/crops'/f"{n['id']}.jpg",quality=75)
    enrichment=enrich(nodes,object_vectors,frames,out,len(paths),timer)
    alternate_vectors,multiview=build_alternates(nodes,frames,out,embedder,timer)
    alternate_descriptions=enrich_alternates(nodes,frames,out,len(paths),timer)
    with timer.phase('method_compute'):
        node_rows=[]
        for n in nodes:
            node_rows.append({'id':n['id'],'labels':[k for k,v in n['votes'].most_common(5)],
                              'position_3d':plain(n['center']),'bbox_min':plain(n['lo']),'bbox_max':plain(n['hi']),
                              'max_confidence':round(n['max_confidence'],4),'observations':n['observations'],
                              'best_frame':n['best_frame'],'image_time_seconds':n['best_time'],
                              'image_path':f"evidence/crops/{n['id']}.jpg"})
            if 'visual_description' in n:
                node_rows[-1]['visual_description']=n['visual_description']
            if 'alternate_view' in n:
                node_rows[-1]['alternate_view']=n['alternate_view']
            node_rows[-1]['depth_visibility']=n.get('depth_visibility',[])
        atlas={'schema_version':1,'coordinate_frame':'world meters','time_unit':'seconds from sequence start',
               'frame_count':len(paths),'horizon_seconds':max(float(x) for x in seconds.values()),
               'sample_interval_seconds':float(np.median(np.diff([f['time_seconds'] for f in frames]))) if len(frames)>1 else 0,
               'objects':node_rows,'frames':frames}
    with timer.phase('output_write'):
        (out/'memory/atlas.json').write_text(json.dumps(atlas,separators=(',',':')))
        np.savez_compressed(out/'memory/embeddings.npz',objects=object_vectors.astype(np.float16),frames=frame_vectors.astype(np.float16),alternates=alternate_vectors.astype(np.float16))
        receipts={'detector':detector.receipt.to_json(),'embedder':embedder.receipt.to_json(),'captioner':enrichment,'multiview':multiview}
        receipts['alternate_descriptions']=alternate_descriptions
        receipts['surface_visibility']={'method':'causal last-mask surface projection against measured depth',
            'point_budget':64,'minimum_matching_pixels':4,'minimum_source_support_fraction':.25,
            'depth_tolerance':'max(0.06m, 0.015 * projected camera depth)',**dict(visibility_stats)}
        (out/'evidence/model_receipts.json').write_text(json.dumps(receipts,indent=2))
        method=os.environ['MEMFORGE_BUILD_METHOD_ID']
        dataset=os.environ['MEMFORGE_BUILD_DATASET_ID']
        episode=os.environ.get('MEMFORGE_BUILD_EPISODE_ID') or None
        requested=os.environ.get('MEMFORGE_BUILD_SCENE_ID') or episode
        if requested and requested!=scene_id:
            raise ValueError('BuildRequest identity mismatch')
        manifest={'schema_version':'0.2','package_id':f'{method}/{dataset}/{scene_id}',
                  'method':{'name':method,'display_name':'Evidence Atlas','family':'agent_designed','repo_path':None,'commit':None,'version':'1'},
                  'dataset':{'name':dataset,'split':os.environ['MEMFORGE_BUILD_SPLIT'],'scene_id':None if episode else scene_id,'episode_id':episode},
                  'input':{'modality':['rgb','depth','pose','intrinsics','timestamp'],'frame_count':len(paths),'coordinate_frame':'layout world coordinates; meters'},
                  'explicit_memory':True,
                  'memory_artifacts':[{'name':'atlas','type':'object-observation-atlas','path':'memory/atlas.json','description':'Object geometry and timestamped view evidence','required_for':[]},
                                      {'name':'embeddings','type':'numpy','path':'memory/embeddings.npz','description':'tongyi-embedding-vision-flash-2026-03-06 normalized 768d float16 image descriptors','required_for':[]}],
                  'evidence_artifacts':[{'name':'visual_evidence','type':'directory','path':'evidence','description':'Selected crops, scene images, and model receipts','required_for':[]}],
                  'raw_links':[],
                  'tools':[{'name':name,'type':'python','path':'tools/atlas.py','description':'Grounded atlas retrieval','required_for':[]} for name in ['search_objects','search_views','inspect_evidence']],
                  'build':{'command':' '.join(sys.argv),'config_paths':[],'environment':None},
                  'allowed_access':{'contains_gt_annotations':False,'contains_benchmark_answers':False,'contains_test_labels':False,'contains_question_specific_rules':False},
                  'notes':'Fixed YOLOE vocabulary and cloud multimodal embeddings, with a sparse alternate viewpoint descriptor per eligible object. Instance-main-model visual descriptions from primary and existing alternate crop/context pairs; actual resource use in receipts. All retained observations are package-local.'}
        (out/'manifest.json').write_text(json.dumps(manifest,indent=2))
    times=timer.snapshot()
    write_build_log_with_accounting(package_dir=out,build_log={'status':'ok','started_at':started,'finished_at':datetime.now(timezone.utc).isoformat(),
        'runtime_seconds':times['build_wall_seconds'],'command':' '.join(sys.argv),'config_paths':[],'source_outputs':[],
        'warnings':[label+': '+stage['status'] for label,stage in [('Visual description stage',enrichment),('Alternate description stage',alternate_descriptions)] if stage['status'] in {'failed','partial','unavailable'}],
        'model_receipts':receipts,'object_count':len(nodes),'selected_frame_count':len(frames),**times},
        native_memory_artifact_paths=[out/'memory',out/'evidence'],frame_count=len(paths))


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    add_single_or_batch_arguments(parser)
    run_single_or_batch_from_args(parser.parse_args(),build_memory)
