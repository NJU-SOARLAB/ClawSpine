"""Exact, evidence-bound engine representation checks; no numeric tolerance.

Habitat/ Magnum stores sensor geometry as IEEE754 binary32. A protocol's decimal
input and the value read back from the engine therefore need not be equal in
Python binary64. Conversion is admitted only for named engine fields and only
when a proof binds both raw contracts and the engine binaries used by the worker.
"""
import copy
import math
import struct
from manifest import digest

SCHEMA = 'navigation.engine-numeric-conversion.v1'


def binary32(value):
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError('FINITE_ENGINE_NUMBER_REQUIRED')
    result = struct.unpack('!f', struct.pack('!f', value))[0]
    if not math.isfinite(result):
        raise ValueError('FINITE_ENGINE_NUMBER_REQUIRED')
    return result


def float32_paths(contract):
    # Do not canonicalize metrics, limits, policy flags or arbitrary numbers.
    paths = []
    for sensor in sorted(contract.get('sensors', {})):
        paths.append(('sensors', sensor, 'hfov_degrees'))
        for field in ('position_m', 'orientation_radians'):
            paths += [('sensors', sensor, field, i) for i in range(3)]
    # AgentConfiguration's body fields are Python floats in this runtime; they
    # stay exact. NavMeshSettings binary32 conversion is a separate receipt.
    return paths


def _get(obj, path):
    for part in path:
        obj = obj[part]
    return obj


def _set(obj, path, value):
    for part in path[:-1]:
        obj = obj[part]
    obj[path[-1]] = value


def conversion_proof(requested, effective, *, engine_sources, engine_version):
    """Call only on trusted worker readback; emits raw requested/actual values."""
    conversions = []
    for path in float32_paths(requested):
        before, after = _get(requested, path), _get(effective, path)
        if before != after:
            if binary32(before) != after:
                raise ValueError('ENGINE_READBACK_NOT_BINARY32_CONVERSION')
            conversions.append({'path': list(path), 'representation': 'IEEE754_binary32',
                                'requested': before, 'observed': after})
    row = {'schema': SCHEMA, 'engine': 'habitat_sim+magnum', 'engine_version': engine_version,
           'engine_sources': engine_sources, 'requested_sha256': digest(requested),
           'effective_sha256': digest(effective), 'conversions': conversions}
    row['proof_sha256'] = digest(row)
    if not runtime_contract_matches(requested, effective, row):
        raise ValueError('RUNTIME_CONTRACT_UNEXPLAINED_DIFFERENCE')
    return row


def runtime_contract_matches(requested, effective, proof=None):
    if requested == effective:
        return True
    if not isinstance(proof, dict):
        return False
    try:
        if (proof['schema'] != SCHEMA or proof['engine'] != 'habitat_sim+magnum' or
                proof['engine_version'] != '0.3.3' or
                proof['requested_sha256'] != digest(requested) or
                proof['effective_sha256'] != digest(effective) or
                proof['proof_sha256'] != digest({k:v for k,v in proof.items() if k != 'proof_sha256'})):
            return False
        sources = proof['engine_sources']
        if not isinstance(sources, dict):
            return False
        if not all(isinstance(sources.get(name), str) and len(sources[name]) == 64 and
                   all(c in '0123456789abcdef' for c in sources[name])
                   for name in ('habitat_sim_bindings_sha256', 'magnum_bindings_sha256')):
            return False
        admitted = copy.deepcopy(requested)
        allowed, seen = set(float32_paths(requested)), set()
        for row in proof['conversions']:
            path = tuple(row['path'])
            if path not in allowed or path in seen or row['representation'] != 'IEEE754_binary32':
                return False
            seen.add(path)
            before, after = _get(requested, path), _get(effective, path)
            if (before == after or row['requested'] != before or row['observed'] != after or
                    binary32(before) != after):
                return False
            _set(admitted, path, after)
        return admitted == effective
    except (KeyError, TypeError, ValueError, IndexError, OverflowError):
        return False
