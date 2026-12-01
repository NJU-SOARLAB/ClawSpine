"""Minimal scheduled Habitat diagnostic consumer; no actor or model services."""
from pathlib import Path
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time


def main():
    if not os.environ.get('NAVIGATION_SCHEDULER_JOB_ID'):
        raise RuntimeError('SCHEDULED_WORKER_REQUIRED')
    settings_path, batch, output = map(Path, sys.argv[1:])
    settings = json.loads(settings_path.read_text())
    output.mkdir(parents=True, exist_ok=False)
    gpu = subprocess.run(['nvidia-smi', '--query-gpu=name,uuid,driver_version',
                          '--format=csv,noheader'], capture_output=True, text=True, check=True, timeout=10).stdout
    (output / 'consumer-identity.json').write_text(json.dumps({'gpu': gpu, 'pid': os.getpid()}, indent=2) + '\n')
    scratch = Path(tempfile.mkdtemp(prefix='habitat-counterpart-'))
    try:
        manifest = json.loads(Path(settings['payload_manifest']).read_text())
        for index, (name, row) in enumerate(manifest.items()):
            if index % 1000 == 0:
                (output / 'consumer-progress.json').write_text(json.dumps({
                    'stage': 'payload_verification', 'completed_files': index,
                    'total_files': len(manifest), 'last_path': name, 'time': time.time()}) + '\n')
            path = Path(name)
            if 'symlink' in row:
                if not path.is_symlink() or str(path.readlink()) != row['symlink']:
                    raise ValueError('PAYLOAD_SYMLINK_CHANGED: ' + name)
            elif hashlib.sha256(path.read_bytes()).hexdigest() != row['sha256']:
                raise ValueError('PAYLOAD_BYTES_CHANGED: ' + name)
        foundation = Path(settings['foundation'])
        with tarfile.open(foundation / 'source.tar.gz') as archive:
            archive.extractall(scratch)
        sources = json.loads((foundation / 'source-manifest.json').read_text())
        for name, expected in sources.items():
            if hashlib.sha256((scratch / name).read_bytes()).hexdigest() != expected:
                raise ValueError('FOUNDATION_SOURCE_CHANGED: ' + name)
        repo = scratch / 'native-source/source'
        sys.path.insert(0, str(repo))
        from tools.self_evolution.habitat_transport import verify_publication
        candidate = verify_publication(batch.parent)
        (output / 'consumer-readback.json').write_text(json.dumps({
            'payload_manifest_sha256': hashlib.sha256(Path(settings['payload_manifest']).read_bytes()).hexdigest(),
            'payload_files': len(manifest), 'foundation_files': len(sources),
            'foundation_sha256': hashlib.sha256((foundation / 'source.tar.gz').read_bytes()).hexdigest(),
            'candidate': candidate, 'gpu': gpu}, indent=2) + '\n')
        python = settings['habitat_python']
        deps = scratch / 'python-deps'
        with (output / 'dependencies.log').open('w') as log:
            subprocess.run([python, '-m', 'pip', 'install', '--no-index', '--no-deps',
                            '--no-build-isolation', '--target', str(deps), settings['fastdtw_archive']],
                           stdout=log, stderr=subprocess.STDOUT, check=True, timeout=90)
        env = {**os.environ, 'HABITAT_PYTHON': python, 'HABITAT_EXTRA_PYTHONPATH': str(deps),
               'PYTHONPATH': str(repo), 'PYTHONUNBUFFERED': '1',
               'LD_LIBRARY_PATH': str(Path(python).parents[1] / 'lib') + ':/usr/local/nvidia/lib:/usr/local/nvidia/lib64',
               'SELF_EVOLUTION_RESULT_FILE': str(output / 'batch-result.json')}
        env.pop('DISPLAY', None)
        return subprocess.run([sys.executable, '-m', 'tools.self_evolution.worker', 'batch', str(batch),
                               '--workdir', str(output)], cwd=repo, env=env).returncode
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


if __name__ == '__main__':
    sys.exit(main())
