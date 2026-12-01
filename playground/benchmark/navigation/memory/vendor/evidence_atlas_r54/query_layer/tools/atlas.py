"""Portable read-only atlas tools. Learned query vectors are evaluator injected."""
import json
from pathlib import Path
from functools import lru_cache
import re
import numpy as np
import relations
import caption_lexical
import vertical_state


@lru_cache(maxsize=3)
def load(root):
    p=Path(root)
    a=json.loads((p/'memory/atlas.json').read_text())
    z=np.load(p/'memory/embeddings.npz')
    vectors={k:z[k].astype(np.float32) for k in z.files}
    return a,vectors,{n['id']:n for n in a['objects']},{f['id']:f for f in a['frames']}


def horizon(a,args):
    return min(float(args.get('_memforge_current_time_seconds',a['horizon_seconds'])),float(args.get('before_seconds',a['horizon_seconds'])))


def observations(n,h):
    return [o for o in n['observations'] if o['time_seconds']<=h+1e-6]


def select_context_frames(selected,fs,h,budget=4,witnesses=None):
    """Greedy view coverage, with diminishing returns for already visible candidates.

    This selects evidence, not object identity: all candidate ranks remain intact.
    Normalized box area prevents tiny distant detections from claiming full coverage.
    """
    if not selected:
        return []
    support={}
    weights=np.asarray([1/np.sqrt(i+1) for i in range(len(selected))])
    for i,(_,n) in enumerate(selected):
        for obs in observations(n,h):
            fid=obs['frame_id']
            if fid not in fs or fs[fid]['time_seconds']>h:
                continue
            x1,y1,x2,y2=obs['box_xyxy_normalized']
            quality=min(1.,np.sqrt(max(0.,(x2-x1)*(y2-y1)))/.25)
            if fid not in support:
                support[fid]=np.zeros(len(selected))
            support[fid][i]=max(support[fid][i],quality)
    # Share a target's coverage weight with its evaluated directional sources.
    # Another co-visible frame cannot certify the same camera-relative predicate.
    if witnesses:
        extra=[];extra_weights=[]
        for i,(_,node) in enumerate(selected):
            sources=[w['source_frame_id'] for w in witnesses.get(node['id'],[])
                     if w.get('source_frame_id') in support
                     and support[w['source_frame_id']][i]>0]
            if not sources:
                continue
            weights[i]/=2
            for fid in sources:
                extra.append((fid,i))
                extra_weights.append(weights[i]/len(sources))
        if extra:
            support={fid:np.concatenate([quality,np.asarray([
                quality[i] if fid==source else 0. for source,i in extra])])
                     for fid,quality in support.items()}
            weights=np.concatenate([weights,np.asarray(extra_weights)])
    covered=np.zeros(len(weights));picked=[]
    for _ in range(budget):
        gains={fid:float(weights@np.maximum(quality-covered,0)) for fid,quality in support.items() if fid not in picked}
        if not gains:
            break
        fid=max(gains,key=gains.get)
        if gains[fid]<=1e-8:
            break
        picked.append(fid)
        covered=np.maximum(covered,support[fid])
    return picked


def tokens(text):
    return {x[:-1] if x.endswith('s') and len(x)>3 else x for x in re.findall(r'[a-z0-9]+',text.lower())}


def intervals(obs,step):
    ts=sorted(set(o['time_seconds'] for o in obs))
    runs=[]
    for t in ts:
        if not runs or t-runs[-1][1]>max(step*2.5,.01):
            runs.append([t,t])
        else:
            runs[-1][1]=t
    return runs


def object_result(n,a,args,score=None,attach=True):
    h=horizon(a,args)
    obs=observations(n,h)
    if not obs:
        return None
    pos=np.median([o['position_3d'] for o in obs],axis=0)
    runs=intervals(obs,a['sample_interval_seconds'])
    labels=list(dict.fromkeys(o.get('detector_label',n['labels'][0]) for o in obs))[:6]
    r={'entity_id':n['id'],'detector_labels':labels,'summary':'Observed object; detector labels are fallible: '+', '.join(labels),
       'position_3d':pos.round(4).tolist(),
       'observation_count':len(obs),'first_seen_seconds':obs[0]['time_seconds'],'last_seen_seconds':obs[-1]['time_seconds'],
       'visible_intervals_seconds':runs,'longest_visible_duration_seconds':max(b-a for a,b in runs),
       'total_observed_duration_seconds':sum(b-a for a,b in runs),
       'evidence_frames':list(dict.fromkeys(o['frame_id'] for o in obs))[::max(1,len(obs)//8)][:10]}
    if h>=a['horizon_seconds']:
        r.update(bbox_min=n['bbox_min'],bbox_max=n['bbox_max'])
    if score is not None:
        r['score']=round(float(score),4)
    current=args.get('_memforge_current_position')
    if current is not None:
        r['distance_from_current_position_m']=round(float(np.linalg.norm(pos-np.asarray(current))),3)
    if attach and n['image_time_seconds']<=h:
        r['image_path']=n['image_path']
        r['image_frame_id']=n['best_frame']
    description=n.get('visual_description')
    if description and description['time_seconds']<=h:
        r['visual_description']=description
    return r


def contextual_object_scores(a,v,q,h):
    """A target's context is any causal view that actually observed that target."""
    frame_scores=v['frames']@q
    scores_by_frame={f['id']:float(frame_scores[i]) for i,f in enumerate(a['frames']) if f['time_seconds']<=h}
    fallback=v['objects']@q
    return np.asarray([max((scores_by_frame[o['frame_id']] for o in observations(n,h)
                            if o['frame_id'] in scores_by_frame),default=float(fallback[i]))
                       for i,n in enumerate(a['objects'])],dtype=np.float32)


def appearance_scores(a,v,q,h,multiview):
    scores=v['objects']@q
    chosen={}
    secondary=v['alternates']@q if multiview and 'alternates' in v else None
    for i,n in enumerate(a['objects']):
        if n['image_time_seconds']>h:
            scores[i]=-np.inf
        alt=n.get('alternate_view')
        if secondary is not None and alt and alt['time_seconds']<=h:
            value=float(secondary[alt['embedding_index']])
            if value>scores[i]:
                scores[i]=value
                chosen[n['id']]=alt
    return scores,chosen


def search_objects(package_dir,arguments,*,context_scoring=True,compact=True):
    a,v,ns,fs=load(str(package_dir))
    q=np.asarray(arguments['_memforge_runtime_models']['embedder']['value'],dtype=np.float32)
    query=arguments['query']
    target=arguments.get('target') or query
    if context_scoring:
        target_q,relation_state=relations.prepare(arguments)
    else:
        target_q=np.asarray(arguments['_memforge_runtime_models']['farm_vl_embedder']['value'],dtype=np.float32)
    h=horizon(a,arguments)
    description_scores=contextual_object_scores(a,v,q,h) if context_scoring else v['objects']@q
    target_scores,appearance=appearance_scores(a,v,target_q,h,context_scoring)
    score=.75*target_scores+.25*description_scores
    qt=tokens(target)
    lexical=caption_lexical.score_documents(a,target,h) if context_scoring else {}
    candidates=[]
    for i,n in enumerate(a['objects']):
        obs=observations(n,h)
        # A descriptor is usable only if its actual image was available at the horizon.
        if not obs or not np.isfinite(target_scores[i]):
            continue
        labels={o.get('detector_label',n['labels'][0]) for o in obs}
        hit=max((len(qt & tokens(label))/max(len(qt),len(tokens(label)),1) for label in labels),default=0)
        s=float(score[i])+.10*hit
        if n['id'] in lexical:
            s+=.10*lexical[n['id']]['normalized_bm25']
        candidates.append((s,n))
    candidates.sort(key=lambda x:x[0],reverse=True)
    if context_scoring:
        candidates,relation_witnesses=relations.rerank(candidates,a,v,fs,h,appearance,relation_state,appearance_scores)
    offset=int(arguments.get('offset',0))
    limit=int(arguments.get('limit',12))
    selected=candidates[offset:offset+limit]
    results=[object_result(n,a,arguments,s,attach=i<12) for i,(s,n) in enumerate(selected)]
    for row in results:
        support=lexical.get(row['entity_id'])
        if support:
            description=ns[row['entity_id']]['visual_description']
            row['description_lexical_support']={
                'normalized_bm25':round(support['normalized_bm25'],5),
                'matched_terms':support['matched_terms'],
                'source_frame_id':description['frame_id'],
                'source_time_seconds':description['time_seconds'],
                'meaning':'Literal target-word overlap with a source-grounded description; nearby objects or ambiguous wording may also match.'}
    for i,row in enumerate(results):
        alt=appearance.get(row['entity_id'])
        if alt and i<12:
            row.update(image_path=alt['image_path'],image_frame_id=alt['frame_id'],
                       image_time_seconds=alt['time_seconds'])
            description=alt.get('visual_description')
            if description and description['frame_id']==alt['frame_id'] and description['time_seconds']<=h:
                row['selected_view_description']=description
    if compact:
        for row in results:
            for key in ('summary','evidence_frames','visible_intervals_seconds',
                        'longest_visible_duration_seconds','total_observed_duration_seconds'):
                row.pop(key,None)
    image_count=0
    for r in results:
        if 'image_path' in r:
            image_count+=1
            r['image_ordinal']=image_count
    context=[]
    for fid in select_context_frames(selected,fs,h,witnesses=relation_witnesses if context_scoring else None):
        view=view_result(fs[fid],ns,a,arguments)
        if view is None:
            continue
        targets=[]
        for _,other in selected:
            for obs in other['observations']:
                if obs['frame_id']==fid:
                    targets.append({'entity_id':other['id'],'box_xyxy_normalized':obs['box_xyxy_normalized']})
                    break
        view['retrieved_targets_in_image']=targets
        if context_scoring:
            pairs=[]
            for _,other in selected:
                for witness in relation_witnesses.get(other['id'],[]):
                    if witness.get('source_frame_id')!=fid:
                        continue
                    anchor=ns.get(witness['anchor_entity_id'])
                    if anchor is None:
                        continue
                    target_obs=next((o for o in observations(other,h) if o['frame_id']==fid),None)
                    anchor_obs=next((o for o in observations(anchor,h) if o['frame_id']==fid),None)
                    if target_obs is not None and anchor_obs is not None:
                        pairs.append({'target_entity_id':other['id'],
                                      'anchor_entity_id':anchor['id'],
                                      'anchor_description':witness['anchor_description'],
                                      'predicate':witness['predicate'],
                                      'target_box_xyxy_normalized':target_obs['box_xyxy_normalized'],
                                      'anchor_box_xyxy_normalized':anchor_obs['box_xyxy_normalized']})
                        if witness.get('anchor_b_entity_id') in ns:
                            second=ns[witness['anchor_b_entity_id']]
                            second_obs=next((o for o in observations(second,h) if o['frame_id']==fid),None)
                            if second_obs is not None:
                                pairs[-1].update(anchor_b_entity_id=second['id'],
                                                 anchor_b_description=witness['anchor_b_description'],
                                                 anchor_b_box_xyxy_normalized=second_obs['box_xyxy_normalized'])
            if pairs:
                view['relational_hypotheses_in_image']=pairs
        view['image_ordinal']=image_count+len(context)+1
        context.append(view)
        if len(context)>=4:
            break
    packet={'results':results,'scene_context':context,'retrieval_query':{'target':target,'full_description':query},'candidate_count':len(candidates),'observation_horizon_seconds':h,
            'evidence':'Target crop appearance cosine (75%) plus the best full-description scene-view cosine among that object\'s causal observations (25%), with a weak target-label match. Scene similarity supplies contextual support, not a verified spatial relation or proof of presence. Images 1 onward correspond to image_ordinal fields: object crops first, then full scene context. Use retrieved_targets_in_image boxes to identify the target in context and check relations before choosing; the highest similarity may be the wrong instance.',
            'sampling_interval_seconds':a['sample_interval_seconds']}
    if context_scoring and any(row['entity_id'] in appearance for row in results):
        packet['appearance_evidence']='Target appearance uses the better match among at most two causal views per object. The selected crop is identified by image_frame_id; visual descriptions retain their own source frame and may describe a different side.'
    if context_scoring:
        packet['evidence']+=' A bounded positive description-word match supplements visual similarity. It uses only certain descriptions available before the horizon; this lexical cue is not proof of identity or an observed relationship.'
        packet=relations.finish(packet,relation_state,relation_witnesses)
    return packet


def view_result(f,ns,a,args,score=None,attach=True):
    h=horizon(a,args)
    if f['time_seconds']>h:
        return None
    objects=[]
    for oid in f['objects']:
        if oid not in ns:
            continue
        n=ns[oid]
        for obs in n['observations']:
            if obs['frame_id']==f['id']:
                objects.append({'entity_id':oid,'detector_label':obs.get('detector_label',n['labels'][0]),
                                'position_3d':obs['position_3d'],'box_xyxy_normalized':obs['box_xyxy_normalized']})
                break
    r={'frame_id':f['id'],'time_seconds':f['time_seconds'],'time_minutes':f['time_seconds']/60,
       'camera_position':f['camera_position'],'objects':objects[:45],
       'summary':'Scene observation; camera_position is the observer, not an object location.'}
    if attach:r['image_path']=f['image_path']
    if score is not None:r['score']=round(float(score),4)
    return r


def search_views(package_dir,arguments):
    a,v,ns,fs=load(str(package_dir))
    q=np.asarray(arguments['_memforge_runtime_models']['embedder']['value'],dtype=np.float32)
    scores=v['frames']@q
    h=horizon(a,arguments)
    eligible=[i for i,f in enumerate(a['frames']) if f['time_seconds']<=h and f['time_seconds']>=arguments.get('after_seconds',0)]
    eligible.sort(key=lambda i:float(scores[i]),reverse=True)
    picked=[]
    # Avoid spending the image budget on adjacent near-identical camera observations.
    for i in eligible:
        f=a['frames'][i]
        if any(abs(f['time_seconds']-a['frames'][j]['time_seconds'])<a['sample_interval_seconds']*2 and
               np.linalg.norm(np.asarray(f['camera_position'])-a['frames'][j]['camera_position'])<1 for j in picked):
            continue
        picked.append(i)
    offset=int(arguments.get('offset',0))
    picked=picked[offset:offset+int(arguments.get('limit',4))]
    return {'results':[view_result(a['frames'][i],ns,a,arguments,scores[i]) for i in picked],
            'observation_horizon_seconds':h,'evidence':'Scene image retrieval independent of detector vocabulary. Object boxes are normalized [left,top,right,bottom]; use their depth-derived positions when returning object coordinates.'}


def inspect_evidence(package_dir,arguments):
    a,v,ns,fs=load(str(package_dir))
    results=[]
    ids=arguments.get('entity_ids',[])
    wanted_frames=list(arguments.get('frame_ids',[]))
    h=horizon(a,arguments)
    for oid in ids[:5]:
        if oid not in ns:continue
        n=ns[oid]
        r=object_result(n,a,arguments,attach=False)
        if r is None:continue
        obs=observations(n,h)
        best=n['best_frame'] if n['image_time_seconds']<=h else obs[-1]['frame_id']
        wanted_frames.append(best)
        center=np.asarray(r['position_3d'])
        neighbors=[]
        for m in a['objects']:
            if m['id']==oid:continue
            mo=observations(m,h)
            if not mo:continue
            mp=np.median([o['position_3d'] for o in mo],axis=0)
            d=float(np.linalg.norm(mp-center))
            if d<=float(arguments.get('radius_m',3)):
                neighbors.append({'entity_id':m['id'],'detector_labels':list(dict.fromkeys(o.get('detector_label',m['labels'][0]) for o in mo))[:3],
                                  'position_3d':mp.round(4).tolist(),'distance_m':round(d,3),'displacement_xyz_m':(mp-center).round(4).tolist()})
        neighbors.sort(key=lambda m:m['distance_m'])
        r['neighbors']=neighbors[:15]
        results.append(r)
    views=[]
    for fid in dict.fromkeys(wanted_frames):
        if fid in fs:
            r=view_result(fs[fid],ns,a,arguments)
            if r is not None:views.append(r)
        if len(views)>=5:break
    return {'results':results,'views':views,'evidence':'Neighbor relations are metric Euclidean geometry. Left/right is viewpoint-dependent; interpret it in the attached scene image, not from arbitrary world axes.'}


def scene_episodes(times, scores, horizon_seconds):
    """Segment repeated visual support in time; boundaries are sampling estimates."""
    times=np.asarray(times,dtype=float)
    scores=np.asarray(scores,dtype=float)
    if not len(times):
        return [],{'reliable':False,'reason':'no observations before horizon'}
    if len(times)>2:
        padded=np.pad(scores,(1,1),mode='edge')
        smooth=np.median(np.stack([padded[:-2],padded[1:-1],padded[2:]]),axis=0)
    else:
        smooth=scores.copy()
    peak=float(np.max(smooth));median=float(np.median(smooth))
    threshold=max(float(np.quantile(smooth,.75)),peak-.08)
    meta={'reliable':peak-median>=.025,'threshold':round(threshold,4),
          'peak_similarity':round(peak,4),'median_similarity':round(median,4),
          'reason':'relative visual support; verify episode images before interpreting as occupancy'}
    if not meta['reliable']:
        meta['reason']='visual similarity is nearly uniform; no defensible episode boundaries'
        return [],meta
    selected=np.flatnonzero(smooth>=threshold)
    step=float(np.median(np.diff(times))) if len(times)>1 else 0.
    groups=[]
    for i in selected:
        if not groups or times[i]-times[groups[-1][-1]]>max(2.5*step,1e-6):
            groups.append([int(i)])
        else:
            groups[-1].append(int(i))
    episodes=[]
    for group in groups:
        first,last=group[0],group[-1]
        start=float((times[first-1]+times[first])/2) if first else float(times[first])
        end=float((times[last]+times[last+1])/2) if last+1<len(times) else min(float(horizon_seconds),float(times[last]+step/2))
        best=max(group,key=lambda i:float(scores[i]))
        episodes.append({'first_support_index':first,'last_support_index':last,'representative_index':best,
                         'start_seconds':start,'end_seconds':end,'duration_seconds':max(0,end-start),
                         'peak_similarity':float(scores[best]),'support_count':len(group),
                         'boundary_uncertainty_seconds':step})
    return episodes,meta


def surface_visibility_summary(node, a, h):
    """Surface agreement estimates visibility; it does not verify current identity."""
    witnesses=[w for w in node.get('depth_visibility',[])
               if w['time_seconds']<=h and w['mask_source_time_seconds']<=w['time_seconds']]
    if not witnesses:
        return None
    ts=sorted(set([o['time_seconds'] for o in observations(node,h)]+
                  [w['time_seconds'] for w in witnesses]))
    step=a['sample_interval_seconds']
    runs=[]
    for t in ts:
        if not runs or t-runs[-1][1]>max(1.5*step,1e-6):
            runs.append([t,t])
        else:
            runs[-1][1]=t
    covered=[[max(0,start-step/2),min(h,end+step/2)] for start,end in runs]
    # Return only actual source witnesses; untested gaps do not become absences.
    chosen=np.unique(np.linspace(0,len(witnesses)-1,min(6,len(witnesses))).astype(int))
    return {'supported_intervals_seconds':runs,
            'longest_supported_run_seconds':max(end-start for start,end in runs),
            'estimated_total_sample_coverage_seconds':sum(end-start for start,end in covered),
            'sampling_uncertainty_seconds':step,'supported_sample_count':len(ts),
            'depth_witness_count':len(witnesses),
            'source_witnesses':[witnesses[i] for i in chosen],
            'interpretation':'Depth agrees with multiple projected surface pixels from an earlier or current semantic mask. This estimates geometric visibility between detections under a locally static-surface assumption. It is not a fresh semantic identification, continuous-presence proof, or room occupancy.'}


def search_timeline(package_dir,arguments):
    a,v,ns,fs=load(str(package_dir))
    args=dict(arguments)
    args['limit']=min(6,max(1,int(args.get('limit') or 4)))
    h=horizon(a,args)
    if args['scope']=='object_visibility':
        packet=search_objects(package_dir,args,context_scoring=False,compact=False)
        results=[]
        for row in packet['results']:
            runs=row['visible_intervals_seconds']
            step=a['sample_interval_seconds']
            # Sample-width intervals expose quantization uncertainty without
            # claiming that an object was visible across a missed-detection gap.
            padded=[]
            for start,end in runs:
                start=max(0,start-step/2);end=min(h,end+step/2)
                if padded and start<=padded[-1][1]:padded[-1][1]=max(padded[-1][1],end)
                else:padded.append([start,end])
            result={k:row[k] for k in ['entity_id','detector_labels','position_3d','score','image_path','image_ordinal'] if k in row}
            first,last=row['first_seen_seconds'],row['last_seen_seconds']
            result['time_summary']={
                'first_observed_seconds':first,'last_observed_seconds':last,
                'seconds_since_first_observation':max(0,h-first),'seconds_since_last_observation':max(0,h-last),
                'minutes_since_first_observation':max(0,h-first)/60,
                'observed_intervals_seconds':runs,
                'longest_detection_run_seconds':row['longest_visible_duration_seconds'],
                'total_detection_span_seconds':row['total_observed_duration_seconds'],
                'estimated_sample_coverage_seconds':sum(end-start for start,end in padded),
                'sampling_uncertainty_seconds':step,'observation_count':row['observation_count']}
            visibility=surface_visibility_summary(ns[row['entity_id']],a,h)
            if visibility is not None:
                result['geometry_supported_visibility']=visibility
            results.append(result)
        boundary_views=[];seen=set()
        for row in results[:2]:
            obs=observations(ns[row['entity_id']],h)
            fid=obs[0]['frame_id']
            if fid in seen or fid not in fs:continue
            seen.add(fid)
            view=view_result(fs[fid],ns,a,args)
            if view:
                view['boundary_kind']='first recorded observation of candidate'
                view['for_entity_id']=row['entity_id']
                # This key follows results alphabetically in serialized JSON.
                view['image_ordinal']=sum('image_path' in r for r in results)+len(boundary_views)+1
                boundary_views.append(view)
        packet={'results':results,'temporal_boundary_views':boundary_views,'observation_horizon_seconds':h,
                'evidence':'Object detection timelines. Seconds since first observation answers how long ago first seen. Duration is a run length or sum of runs, never the observation horizon or first-to-last envelope. Sparse detections undercount visibility; sample coverage is an estimate, not continuous-presence proof.'}
        if any('geometry_supported_visibility' in r for r in results):
            packet['evidence']+=' For visible duration, geometry_supported_visibility supplies a separate depth-supported run/coverage estimate across missed detections. Choose the visually matching entity before interpreting its duration; keep detection first/last times distinct from geometric surface support.'
        return packet
    eligible=[i for i,f in enumerate(a['frames']) if f['time_seconds']<=h]
    q=np.asarray(args['_memforge_runtime_models']['embedder']['value'],dtype=np.float32)
    # The full visual scene/event description is used for temporal place evidence.
    scores=v['frames']@q
    times=[a['frames'][i]['time_seconds'] for i in eligible]
    episodes,quality=scene_episodes(times,scores[eligible],h)
    # Keep strongest episodes, then show them chronologically so revisits are explicit.
    chosen=sorted(sorted(episodes,key=lambda e:e['peak_similarity'],reverse=True)[:args['limit']],key=lambda e:e['start_seconds'])
    results=[]
    for ep in chosen:
        i=eligible[ep['representative_index']]
        view=view_result(a['frames'][i],ns,a,args,scores[i])
        view['episode']={k:round(val,4) if isinstance(val,float) else val for k,val in ep.items() if not k.endswith('_index')}
        view['episode'].update(seconds_since_start=max(0,h-ep['start_seconds']),minutes_since_start=max(0,h-ep['start_seconds'])/60,
                               duration_minutes=ep['duration_seconds']/60,
                               first_support_frame_id=a['frames'][eligible[ep['first_support_index']]]['id'],
                               last_support_frame_id=a['frames'][eligible[ep['last_support_index']]]['id'])
        results.append(view)
    if not results:
        for i in sorted(eligible,key=lambda i:float(scores[i]),reverse=True)[:args['limit']]:
            results.append(view_result(a['frames'][i],ns,a,args,scores[i]))
    packet={'results':results,'episode_quality':quality,'episode_count':len(episodes),
            'estimated_total_dwell_seconds':sum(e['duration_seconds'] for e in episodes) if quality['reliable'] else None,
            'observation_horizon_seconds':h,
            'evidence':'Chronological visual-support episodes. Verify representative images match the queried place/event. Boundaries are estimated between sampled frames; gaps and repeated visits remain separate. Total dwell sums supported episode durations, not elapsed time between first and last visit. A scene camera position is the observer, not an object location.'}

    if vertical_state.relevant(args['query']):
        ledger,membership=vertical_state.evidence(a,h)
        if ledger is not None:
            packet['vertical_camera_history']=ledger
            for row in results:
                if row['frame_id'] in membership:
                    row['camera_height_level_id']='height_level_'+str(membership[row['frame_id']])
            packet['evidence']+=' For floor or stair transitions, vertical_camera_history supplies pose-derived upward/downward crossings, separately from visual episodes. Initial occupancy on a level is not a transition to that level. For level dwell use the matching level total; for first going up/down use the first matching directional crossing and its elapsed time. Relative height levels require interpretation against the question and visual evidence.'
    return packet
