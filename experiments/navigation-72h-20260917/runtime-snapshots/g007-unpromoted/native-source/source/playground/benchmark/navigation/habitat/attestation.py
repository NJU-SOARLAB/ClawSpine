"""Authenticate only public RGBD observation payloads between trusted services."""
import hashlib,hmac,json
FIELDS=('unit_id','observation_sequence','timestamp_seconds','pose','frames','intrinsics','depth_intrinsics','rgb_depth_registered')
def numeric_canonical(value):
    # JSON round-trips through Node erase .0 on integral floating-point values.
    if isinstance(value, bool) or value is None or isinstance(value, str): return value
    if isinstance(value, (int, float)): return 0.0 if value == 0 else float(value)
    if isinstance(value, list): return [numeric_canonical(v) for v in value]
    if isinstance(value, dict): return {k:numeric_canonical(v) for k,v in value.items()}
    raise TypeError('UNSUPPORTED_OBSERVATION_VALUE')
def observation_bytes(observation):
    return json.dumps(numeric_canonical({k:observation[k]for k in FIELDS}),sort_keys=True,separators=(',',':'),allow_nan=False).encode()
def sign(observation,key):
    return hmac.new(key,observation_bytes(observation),hashlib.sha256).hexdigest()
def verify(observation,key):
    provided=observation.get('observation_hmac')
    return isinstance(provided,str) and hmac.compare_digest(provided,sign(observation,key))
