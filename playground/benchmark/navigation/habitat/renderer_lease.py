"""Worker deployment limit for live renderers; independent of model/task policy.

An opted-in exclusive GPU allocation queues renderer lifetimes, including idle
time. OS file locks release on process exit. The outer worker cap bounds a hung
native call; the acquisition soft timer is not a hard C++ cancellation bound.
"""
import fcntl
import functools
import hashlib
import os
import tempfile
import time
from pathlib import Path


def acquire_renderer(method):
    @functools.wraps(method)
    def call(self, *args, **kwargs):
        mode = os.environ.get('NAVIGATION_RENDERER_CONCURRENCY', 'unrestricted')
        if mode not in ('unrestricted', 'exclusive'):
            raise ValueError('INVALID_RENDERER_CONCURRENCY')
        self._renderer_lease = None
        self.renderer_lease_evidence = {'mode': mode, 'pid': os.getpid(), 'wait_seconds': 0.0}
        if mode == 'exclusive':
            job = os.environ.get('NAVIGATION_SCHEDULER_JOB_ID')
            if not job:
                raise RuntimeError('RENDERER_LEASE_REQUIRES_ALLOCATION')
            gpu = os.environ.get('NAVIGATION_GPU_UUID', os.environ.get('CUDA_VISIBLE_DEVICES', '0'))
            key = hashlib.sha256((job + ':' + gpu).encode()).hexdigest()[:24]
            lease = open(Path(tempfile.gettempdir()) / ('navigation-renderer-' + key + '.lock'), 'a')
            start = time.monotonic()
            try:
                fcntl.flock(lease, fcntl.LOCK_EX)
            except BaseException:
                lease.close()
                raise
            self._renderer_lease = lease
            self.renderer_lease_evidence.update(wait_seconds=time.monotonic()-start, acquired_at=time.time(), allocation_key=key)
        try:
            return method(self, *args, **kwargs)
        except BaseException:
            release(self)
            raise
    return call


def release(self):
    lease = getattr(self, '_renderer_lease', None)
    if lease is not None:
        self._renderer_lease = None
        fcntl.flock(lease, fcntl.LOCK_UN)
        lease.close()
        self.renderer_lease_evidence['released_at'] = time.time()


def release_renderer(method):
    @functools.wraps(method)
    def call(self, *args, **kwargs):
        # A failed native destroy must not admit a peer while this process still
        # owns a live context. In that case only OS process teardown releases it.
        result = method(self, *args, **kwargs)
        release(self)
        return result
    return call
