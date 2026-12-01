"""One private post-rejection sensor acquisition; never recover or admit a failed trial."""
import time
from step_telemetry import step_snapshot

def rejected_startup_sample(env, first_observation, contract):
    start=time.monotonic()
    result={'event':'private_rejected_startup_resample','schema':'navigation.rejected-startup-resample.v1','additional_acquisitions':0,
            'before':step_snapshot(env,first_observation,0,'REJECTED_STARTUP_ORIGINAL')}
    try:
        # Exact pinned sim_env factory uses this same sensor read and normalization
        # in reset(). No reset, action, pose update, admission or actor delivery.
        acquire=getattr(env.sim,'get_sensor_observations')
        normalize=getattr(env,'_observation')
        if not callable(acquire)or not callable(normalize):raise TypeError('UnsupportedSensorInterface')
        result['additional_acquisitions']=1
        observation=normalize(acquire())
        result['after']=step_snapshot(env,observation,0,'REJECTED_STARTUP_RESAMPLE')
        # Evidence only: never feed a subsequent CLEAR back into admission.
        from startup_guard import assess
        result['resampled_triage']=assess(observation['rgb'],observation['depth'],contract)
    except Exception as exc:
        result['error_type']=type(exc).__name__
    result['elapsed_seconds']=time.monotonic()-start
    return result
