"""Allocated-device and current EGL identity checks; no resource allocation.

CUDA_VISIBLE_DEVICES alone does not bind an OpenGL renderer. Multi-device
adapters select a visible device index and verify its actual EGL CUDA UUID.
"""
import ctypes
import os
import subprocess
import uuid


def _uuids(value):
    rows = [row.strip() for row in str(value or '').split(',') if row.strip()]
    if not rows or len(set(rows)) != len(rows) or any(not row.startswith('GPU-') for row in rows):
        raise ValueError('HABITAT_ALLOCATED_GPU_UUIDS_REQUIRED')
    return rows


def inventory(query=None):
    if query is None:
        query = subprocess.check_output(['nvidia-smi',
            '--query-gpu=index,uuid,pci.bus_id,name,driver_version',
            '--format=csv,noheader'], text=True, timeout=10)
    values = [tuple(part.strip() for part in row.split(',', 4))
              for row in query.splitlines() if row.strip()]
    if any(len(row) != 5 for row in values):
        raise ValueError('HABITAT_GPU_ALLOCATION_MISMATCH')
    rows = [dict(zip(('index', 'uuid', 'pci_bus_id', 'name', 'driver_version'), row)) for row in values]
    if {row['index'] for row in rows} != {str(i) for i in range(len(rows))}:
        raise ValueError('HABITAT_GPU_ALLOCATION_MISMATCH')
    return sorted(rows, key=lambda row: int(row['index']))


def allocated_devices(environment=None, query=None):
    env = os.environ if environment is None else environment
    expected = _uuids(env.get('NVIDIA_VISIBLE_DEVICES'))
    slots = env.get('NVIDIA_VISIBLE_GPUS_UUID')
    if slots is not None and set(_uuids(slots)) != set(expected):
        raise ValueError('HABITAT_GPU_ALLOCATION_MISMATCH')
    rows = inventory(query)
    if len(rows) != len(expected) or {row['uuid'] for row in rows} != set(expected):
        raise ValueError('HABITAT_GPU_ALLOCATION_MISMATCH')
    cuda = env.get('CUDA_VISIBLE_DEVICES', '').strip()
    if cuda and cuda not in (','.join(row['index'] for row in rows),
                             ','.join(row['uuid'] for row in rows)):
        raise ValueError('HABITAT_CUDA_DEVICE_MISMATCH')
    return rows


def renderer_device(environment=None, query=None):
    env = os.environ if environment is None else environment
    expected = env.get('NAVIGATION_GPU_UUID', '').strip()
    if not expected.startswith('GPU-') or ',' in expected:
        raise ValueError('HABITAT_GPU_UUID_REQUIRED')
    rows = inventory(query)
    if env.get('NAVIGATION_ALLOCATED_GPU_UUIDS'):
        assigned = _uuids(env['NAVIGATION_ALLOCATED_GPU_UUIDS'])
        try:
            index = int(env['NAVIGATION_GPU_INDEX'])
        except (KeyError, ValueError):
            raise ValueError('HABITAT_GPU_INDEX_REQUIRED') from None
        if (len(rows) != len(assigned) or {row['uuid'] for row in rows} != set(assigned)
                or index < 0 or index >= len(rows) or rows[index]['uuid'] != expected):
            raise ValueError('HABITAT_GPU_ALLOCATION_MISMATCH')
    else:
        if env.get('NAVIGATION_REQUIRE_SINGLE_GPU') != '1':
            raise ValueError('HABITAT_SINGLE_GPU_VISIBILITY_REQUIRED')
        index = 0
        if len(rows) != 1 or rows[0]['uuid'] != expected:
            raise ValueError('HABITAT_GPU_ALLOCATION_MISMATCH')
        assigned = [expected]
    return {**rows[index], 'gpu_device_id': index, 'allocated_uuids': assigned}


def current_egl_uuid():
    """Run on the simulator owner thread after creating its GL context."""
    egl = ctypes.CDLL('libEGL.so.1')
    egl.eglGetCurrentDisplay.argtypes = []
    egl.eglGetCurrentDisplay.restype = ctypes.c_void_p
    egl.eglGetProcAddress.argtypes = [ctypes.c_char_p]
    egl.eglGetProcAddress.restype = ctypes.c_void_p
    display = egl.eglGetCurrentDisplay()
    if not display:
        raise RuntimeError('NO_CURRENT_EGL_DISPLAY')
    def extension(name, *args):
        address = egl.eglGetProcAddress(name.encode())
        if not address:
            raise RuntimeError('UNSUPPORTED_' + name)
        return ctypes.CFUNCTYPE(ctypes.c_uint, *args)(address)
    attrib = ctypes.c_ssize_t
    query_display = extension('eglQueryDisplayAttribEXT', ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(attrib))
    query_device = extension('eglQueryDeviceAttribEXT', ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(attrib))
    device, cuda_device = attrib(), attrib()
    if not query_display(display, 0x322C, ctypes.byref(device)) or not device.value:
        raise RuntimeError('EGL_DEVICE_QUERY_FAILED')
    if not query_device(ctypes.c_void_p(device.value), 0x323A, ctypes.byref(cuda_device)):
        raise RuntimeError('EGL_CUDA_DEVICE_QUERY_UNSUPPORTED')
    cuda = ctypes.CDLL('libcuda.so.1')
    cuda.cuInit.argtypes, cuda.cuInit.restype = [ctypes.c_uint], ctypes.c_int
    if cuda.cuInit(0):
        raise RuntimeError('CU_INIT_FAILED')
    get_uuid = getattr(cuda, 'cuDeviceGetUuid_v2', None) or cuda.cuDeviceGetUuid
    get_uuid.argtypes, get_uuid.restype = [ctypes.c_void_p, ctypes.c_int], ctypes.c_int
    raw = (ctypes.c_ubyte * 16)()
    if get_uuid(ctypes.byref(raw), ctypes.c_int(cuda_device.value)):
        raise RuntimeError('CU_DEVICE_UUID_FAILED')
    return 'GPU-' + str(uuid.UUID(bytes=bytes(raw)))


def verify_renderer(device, probe=None):
    """A single visible device allows a recorded inventory fallback, never multi."""
    result = dict(device)
    try:
        actual = (probe or current_egl_uuid)()
    except Exception as exc:
        if len(device['allocated_uuids']) != 1:
            raise RuntimeError('HABITAT_EGL_GPU_IDENTITY_UNVERIFIED') from exc
        result.update(renderer_uuid=device['uuid'], renderer_identity_source='single_visible_inventory',
                      egl_cuda_mapping_verified=False, mapping_error=type(exc).__name__)
        return result
    if actual != device['uuid'] or actual not in device['allocated_uuids']:
        raise RuntimeError('HABITAT_EGL_GPU_ALLOCATION_MISMATCH')
    result.update(renderer_uuid=actual, renderer_identity_source='current_egl_device_to_cu_uuid',
                  egl_cuda_mapping_verified=True)
    return result
