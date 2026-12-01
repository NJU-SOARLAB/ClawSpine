"""Back up the explicitly selected run; no campaign path embedded in a script."""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shlex
import sqlite3
import subprocess


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True, type=Path)
    root = parser.parse_args().root.resolve()
    dest = root.parent / 'backups' / datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    dest.mkdir(parents=True, mode=0o700)
    with sqlite3.connect((root / 'state.sqlite').as_uri() + '?mode=ro', uri=True) as source:
        with sqlite3.connect(dest / 'tasks.sqlite') as target:source.backup(target)
    for name, path in [('evolution.json', root / 'evolution.json'), ('memory.json', root.parent / 'memory.json'),
                       ('accounting.json', root.parent / 'memory-accounting.json'), ('system.toml', root.parent / 'system.toml')]:
        if path.exists():(dest / name).write_bytes(path.read_bytes())
    private = os.environ.get('CLAWSPINE_BACKUP_ENV_FILE')
    if private:
        env = os.environ.copy()
        for line in Path(private).read_text().splitlines():
            if not line.strip() or line.lstrip().startswith('#'):continue
            key, value = line.split('=', 1)
            env[key] = shlex.split(value)[0]
        binary = env.pop('PG_DUMP_BINARY')
        subprocess.run([binary, '-Fc', '-f', str(dest / 'memory.dump')], env=env,
                       capture_output=True, check=True, timeout=180)
    print(json.dumps({'status': 'backed_up', 'directory': str(dest), 'run_root': str(root)}))


if __name__ == '__main__':main()
