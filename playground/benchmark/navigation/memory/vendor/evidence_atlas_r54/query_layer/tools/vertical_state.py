"""Causal camera-height states and transitions; no semantic room labels."""
import numpy as np
import re

def infer(frames,horizon):
    from scipy.ndimage import gaussian_filter1d
    from scipy.signal import find_peaks
    frames=[f for f in frames if f['time_seconds']<=horizon]
    if len(frames)<3:return None
    downs=np.asarray([np.asarray(f['camera_rotation'])[:,1] for f in frames]);up=-np.median(downs,0);norm=np.linalg.norm(up)
    if norm<.5:return None
    up/=norm
    if np.mean((-downs@up)>.85)<.8:return None
    heights=np.asarray([f['camera_position'] for f in frames])@up
    if np.ptp(heights)<1.5:return None
    edges=np.arange(heights.min()-.3,heights.max()+.4,.1);hist,edges=np.histogram(heights,edges);density=gaussian_filter1d(hist.astype(float),1)
    peaks,_=find_peaks(density,distance=15,prominence=max(1,.05*len(frames)))
    if len(peaks)<2:return None
    centers=(edges[peaks]+edges[peaks+1])/2
    labels=np.argmin(abs(heights[:,None]-centers),axis=1)
    centers=np.asarray([np.median(heights[labels==i]) for i in range(len(centers))])
    labels=np.argmin(abs(heights[:,None]-centers),axis=1)
    times=np.asarray([f['time_seconds'] for f in frames]);step=float(np.median(np.diff(times)));mid=(times[:-1]+times[1:])/2;left=np.r_[times[0],mid];right=np.r_[mid,min(horizon,times[-1]+step/2)]
    levels=[];transitions=[]
    for i,c in enumerate(centers):
        intervals=[]
        for j in np.flatnonzero(labels==i):
            if intervals and intervals[-1]['last_index']==j-1:intervals[-1].update(end_seconds=float(right[j]),last_index=int(j))
            else:intervals.append(dict(start_seconds=float(left[j]),end_seconds=float(right[j]),first_index=int(j),last_index=int(j)))
        levels.append(dict(index=i,height_m=float(c),total_dwell_seconds=sum(r['end_seconds']-r['start_seconds'] for r in intervals),intervals=intervals))
    for j in np.flatnonzero(labels[1:]!=labels[:-1])+1:
        transitions.append(dict(from_level=int(labels[j-1]),to_level=int(labels[j]),time_seconds=float(mid[j-1]),elapsed_seconds=float(horizon-mid[j-1]),source_frame_ids=[frames[j-1]['id'],frames[j]['id']]))
    return dict(up_vector=up.tolist(),levels=levels,transitions=transitions,labels=labels.tolist(),sampling_uncertainty_seconds=step)


def relevant(query):
    return bool(re.search(r'\b(?:floors?|levels?|storeys?|stories|upstairs|downstairs|stairs|staircase|stairway|stairwell)\b',query.lower()))


def evidence(atlas,horizon):
    frames=[f for f in atlas['frames'] if f['time_seconds']<=horizon]
    state=infer(frames,horizon)
    if state is None:return None,{}
    levels=[]
    for level in state['levels']:
        visits=[]
        for run in level['intervals']:
            visits.append({'start_seconds':round(run['start_seconds'],4),'end_seconds':round(run['end_seconds'],4),
                           'duration_seconds':round(run['end_seconds']-run['start_seconds'],4),
                           'first_frame_id':frames[run['first_index']]['id'],'last_frame_id':frames[run['last_index']]['id']})
        levels.append({'level_id':'height_level_'+str(level['index']),
                       'order_from_lowest_observed':level['index'],
                       'median_camera_height_m':round(level['height_m'],4),
                       'total_dwell_seconds':round(level['total_dwell_seconds'],4),
                       'total_dwell_minutes':round(level['total_dwell_seconds']/60,4),
                       'visits':visits})
    transitions=[]
    for transition in state['transitions']:
        transitions.append({'from_level_id':'height_level_'+str(transition['from_level']),
                            'to_level_id':'height_level_'+str(transition['to_level']),
                            'direction':'upward' if transition['to_level']>transition['from_level'] else 'downward',
                            'crossing_seconds':round(transition['time_seconds'],4),
                            'seconds_since_crossing':round(transition['elapsed_seconds'],4),
                            'minutes_since_crossing':round(transition['elapsed_seconds']/60,4),
                            'source_frame_ids':transition['source_frame_ids']})
    return {'levels':levels,'transitions':transitions,
            'initial_level_id':'height_level_'+str(state['labels'][0]),
            'sampling_uncertainty_seconds':state['sampling_uncertainty_seconds'],
            'inferred_up_vector':state['up_vector'],
            'interpretation':'Relative observed height levels inferred from persistent camera-height modes, not named building floors. Crossing times interpolate between adjacent sampled poses at the midpoint between stable height levels. Starting on a level is initial occupancy, not an upward or downward transition. For first ascent/descent use the first matching transition; for time spent on a level sum its visits. A sequence may not observe every floor; ramps, tall steps, camera-height changes and uncertain up direction limit this inference.'},dict(zip((f['id'] for f in frames),state['labels']))
