"""Read-only private frame digests; no retained arrays, sensor calls or actor fields."""
import hashlib,json

def frame_boundary(observation, sequence, phase):
    result={'event':'private_frame_boundary','schema':'navigation.frame-boundary.v1','observation_sequence':sequence,'phase':phase,'frames':{},'errors':[]}
    for key in ('rgb','depth'):
        try:
            a=observation[key];shape=[int(v)for v in a.shape];dtype=str(a.dtype)
            header=json.dumps([shape,dtype],separators=(',',':')).encode()
            result['frames'][key]={'shape':shape,'dtype':dtype,'sha256':hashlib.sha256(header+b'\0'+a.tobytes(order='C')).hexdigest()}
        except Exception as exc:result['errors'].append({'field':key,'error_type':type(exc).__name__})
    return result
