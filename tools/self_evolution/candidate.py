"""A candidate is runnable source, optional native plugins, and research evidence."""
import hashlib
import json
from pathlib import Path


def manifest(root):
    root = Path(root).resolve()
    files = {}
    for p in sorted(root.rglob('*')):
        if p.is_symlink():raise ValueError('Candidate files must be self-contained')
        if p.is_file():files[p.relative_to(root).as_posix()] = hashlib.sha256(p.read_bytes()).hexdigest()
    if 'prompt.md' not in files:raise ValueError('Candidate prompt.md required')
    spec = json.loads((root / 'candidate.json').read_text()) if 'candidate.json' in files else {}
    plugins = spec.get('plugins', [])
    if not isinstance(plugins, list):raise ValueError('plugins must be a list')
    seen = set()
    for row in plugins:
        entry = row.get('entry', '')
        if row.get('id') in seen or not row.get('id') or not entry.endswith('.mjs') or entry not in files:
            raise ValueError('Each plugin needs a unique id and existing relative .mjs entry')
        seen.add(row['id'])
        if not isinstance(row.get('config', {}), dict):raise ValueError('Plugin config must be an object')
    return {'schema': 'self-evolution.candidate.v1', 'files': files, 'plugins': plugins,
            'context_policy': spec.get('context_policy'), 'research': spec.get('research', {}),
            'mechanism': spec.get('mechanism'), 'prediction': spec.get('prediction'),
            'falsification': spec.get('falsification'), 'change_kind': 'module' if plugins else 'prompt',
            'sha256': hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()}


def install(root, destination, expected):
    import shutil
    root, destination = Path(root), Path(destination)
    if manifest(root)['sha256'] != expected['sha256']:raise ValueError('Candidate changed before load')
    destination.mkdir(parents=True, exist_ok=True)
    for name in expected['files']:
        path = destination / name
        path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(root / name, path);path.chmod(0o444)
    for p in destination.rglob('*'):
        if p.is_dir():p.chmod(0o755)
    return expected
