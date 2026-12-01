"""Content-addressed immutable dependency preparation; mutable episodes stay private."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile


def closure(paths):
    rows = []
    for path in paths:
        p = Path(path)
        resolved = p.resolve(strict=True)  # Includes the target of every symlink.
        if not resolved.is_file():raise ValueError('Runtime dependency must be a file: ' + str(p))
        rows.append({'path': str(p), 'resolved': str(resolved), 'bytes': resolved.stat().st_size,
                     'sha256': hashlib.sha256(resolved.read_bytes()).hexdigest()})
    return rows


def prepare_cache(root, inputs, prepare):
    root = Path(root);root.mkdir(parents=True, exist_ok=True)
    key = hashlib.sha256(json.dumps(closure(inputs), sort_keys=True).encode()).hexdigest()
    target = root / key
    with (root / (key + '.lock')).open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if (target / 'ready.json').is_file():return target
        temporary = Path(tempfile.mkdtemp(prefix='.prepare-', dir=root))
        try:
            prepare(temporary)
            (temporary / 'ready.json').write_text(json.dumps({'key': key, 'ready': True}))
            os.rename(temporary, target)
        finally:
            if temporary.exists():shutil.rmtree(temporary)
    return target
