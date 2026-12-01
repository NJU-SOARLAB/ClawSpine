"""Bounded same-state input acquisition; content quality never chooses an action."""
import asyncio
from concurrent.futures import CancelledError
import hashlib
import json
import threading
import time
from pathlib import Path

import numpy as np
from startup_guard import assess

VERSION = 'structural-input-acquisition-v3'
CANCELLATION_ERRORS = (asyncio.CancelledError, CancelledError)


def owned(observation):
    return {k: np.array(observation[k], copy=True, order='C') for k in ('rgb', 'depth')}


def digest(observation):
    return {k: hashlib.sha256(observation[k].tobytes()).hexdigest() for k in ('rgb', 'depth')}


def save_sample(env, frame, label, metadata):
    # Only failures/recoveries need private samples. A dark or sparse image is
    # valid sensory input, not a reason to copy privileged world-state evidence.
    if not hasattr(env, 'output'):
        return
    from PIL import Image
    root = Path(env.output)
    np.savez_compressed(root / ('input-' + label + '-rgbd.npz'), rgb=frame['rgb'], depth=frame['depth'])
    rgb = frame['rgb']
    if rgb.dtype == np.uint8 and rgb.ndim == 3 and rgb.shape[2] == 3 and all(rgb.shape[:2]):
        Image.fromarray(rgb).save(root / ('input-' + label + '-rgb.png'))
    from step_telemetry import step_snapshot
    metadata = {**metadata, 'source_state': step_snapshot(env, frame,
        metadata.get('sequence', metadata.get('observation_sequence', 0)), metadata.get('action', 'UNKNOWN'))}
    (root / 'input-recovery.private.json').write_text(json.dumps(metadata, indent=2) + '\n')


def check_readback(diagnostics):
    """Fail on reported renderer/API errors, never on RGB color frequencies.

    Integer poison values can also be real pixels. Nonfinite floating readbacks
    are rejected by array validation instead. Legacy getters without diagnostics
    still undergo the same structural validation.
    """
    if diagnostics is None:
        return
    if not isinstance(diagnostics, dict) or not isinstance(diagnostics.get('context', {}), dict):
        raise TypeError('INPUT_READBACK_DIAGNOSTICS_INVALID')
    context = diagnostics.get('context', {})
    if context.get('egl_context_present') is False:
        raise RuntimeError('INPUT_READBACK_EGL_CONTEXT_MISSING')
    if context.get('error_type'):
        raise RuntimeError('INPUT_READBACK_API_ERROR:' + str(context['error_type']))
    # read_current reads/clears pre_error before this draw. It is historical GL
    # state, not evidence that the current observation failed to render.
    if context.get('post_error') not in (None, 0):
        raise RuntimeError('INPUT_READBACK_GL_ERROR:post_error:' + str(context['post_error']))


def acquire_current(env, initial, contract, record, sequence, action):
    start = time.monotonic()
    receipts = []
    stage = 'initial_copy'
    attempt = 0
    try:
        initial = owned(initial)
        stage = 'initial_validation'
        first = assess(initial['rgb'], initial['depth'], contract)
        receipts.append({'acquisition': 0, 'triage': first, 'digests': digest(initial)})
        if first['status'] == 'FAIL':
            stage = 'initial_sample'
            save_sample(env, initial, 'initial', {'sequence': sequence, 'action': action, 'attempts': receipts})
        current = initial
        rebuilt = None
        # Preserve one explicit fresh readback. Additional redraws/rebuilds are
        # only for structurally invalid data, never for low visual structure.
        # The five-second limit remains a soft between-getter budget.
        for attempt in range(1, 5):
            if attempt == 4:
                if not hasattr(env, 'rebuild_renderer_same_state'):
                    break
                stage = 'renderer_rebuild'
                rebuilt = env.rebuild_renderer_same_state()
            elif attempt > 1 and time.monotonic() - start > 5:
                continue
            stage = 'sensor_readback'
            observation = env.read_current() if hasattr(env, 'read_current') else env._observation(env.sim.get_sensor_observations())
            stage = 'readback_copy'
            current = owned(observation)
            stage = 'readback_validation'
            quality = assess(current['rgb'], current['depth'], contract)
            diagnostics = getattr(env, 'readback_diagnostics', None)
            receipts.append({'acquisition': attempt, 'triage': quality, 'digests': digest(current),
                             'renderer_rebuild': rebuilt, 'readback': diagnostics})
            check_readback(diagnostics)
            if quality['status'] != 'FAIL':
                event = {'event': 'input_acquisition', 'version': VERSION, 'observation_sequence': sequence,
                         'action': action, 'status': 'USABLE', 'timestamp_monotonic': time.monotonic(),
                         'thread_id': threading.get_ident(), 'source': 'explicit_current_sensor_draw_readback',
                         'attempts': receipts, 'recovered': first['status'] == 'FAIL' or attempt > 1,
                         'content_quality': quality['status'], 'content_quality_is_admission': False,
                         'initial_content_changed': digest(initial) != digest(current),
                         'elapsed_seconds': time.monotonic() - start}
                stage = 'acquisition_receipt'
                record(event)
                if event['recovered']:
                    stage = 'recovery_sample'
                    save_sample(env, current, 'final', event)
                return current
        stage = 'recovery_exhausted'
        raise RuntimeError('INPUT_ACQUISITION_UNRECOVERABLE:' + ','.join(receipts[-1]['triage']['reasons']))
    except (Exception, asyncio.CancelledError) as error:
        # Keep the first concrete exception before EpisodeBridge closes the
        # renderer/socket. Re-raise its original type; cancellation is not an
        # input-quality failure and is never retried by this helper.
        event = {'event': 'input_acquisition_exception', 'version': VERSION, 'observation_sequence': sequence,
                 'action': action, 'acquisition': attempt, 'stage': stage,
                 'error_type': type(error).__name__, 'message': str(error),
                 'cancelled': isinstance(error, CANCELLATION_ERRORS), 'attempts': receipts,
                 'elapsed_seconds': time.monotonic() - start}
        try:
            record(event)
        except Exception as recording_error:
            raise error from recording_error
        raise
