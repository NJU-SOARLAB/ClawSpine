"""Prepare one private Habitat batch runtime inside an md-ak worker."""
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


def assigned_gpu(environment, query=None):
    """Require one scheduler-visible device before starting a Habitat batch."""
    visible = environment.get('NVIDIA_VISIBLE_DEVICES', '').strip()
    if not visible.startswith('GPU-') or ',' in visible:
        raise ValueError('HABITAT_SINGLE_GPU_VISIBILITY_REQUIRED')
    slots = environment.get('NVIDIA_VISIBLE_GPUS_UUID')
    if slots is not None and slots.strip() != visible:
        raise ValueError('HABITAT_GPU_ALLOCATION_MISMATCH')
    cuda = environment.get('CUDA_VISIBLE_DEVICES')
    if cuda and cuda.strip() not in ('0', visible):
        raise ValueError('HABITAT_CUDA_DEVICE_MISMATCH')
    if query is None:
        query = subprocess.check_output(
            ['nvidia-smi', '--query-gpu=index,uuid,pci.bus_id,name,driver_version',
             '--format=csv,noheader'], text=True, timeout=10)
    rows = [[part.strip() for part in line.split(',', 4)] for line in query.splitlines() if line.strip()]
    if len(rows) != 1 or len(rows[0]) != 5 or rows[0][0] != '0' or rows[0][1] != visible:
        raise ValueError('HABITAT_GPU_ALLOCATION_MISMATCH')
    return dict(zip(('index', 'uuid', 'pci_bus_id', 'name', 'driver_version'), rows[0]))


def runtime_environment(settings, job_env):
    env = {**job_env, **settings['env']}
    # Scheduler device identity is a fact of this allocation, never a value a
    # historical foundation may replace. Lane selection happens after bootstrap.
    for key in ('NVIDIA_VISIBLE_DEVICES', 'NVIDIA_VISIBLE_GPUS_UUID', 'CUDA_VISIBLE_DEVICES'):
        env.pop(key, None)
        if key in job_env:
            env[key] = job_env[key]
    deadline_value = job_env.get('SELF_EVOLUTION_DEADLINE_EPOCH')
    env.pop('SELF_EVOLUTION_DEADLINE_EPOCH', None)
    deadline = float(deadline_value) if deadline_value else None
    if deadline is not None:
        env['SELF_EVOLUTION_DEADLINE_EPOCH'] = str(deadline)
    return env, deadline


def main():
    batch, output = map(Path, sys.argv[1:])
    foundation = Path(__file__).resolve().parent
    settings = json.loads((foundation / 'runtime.json').read_text())
    batch_spec = json.loads(batch.read_text())
    use_infra = batch_spec.get('infra', {}).get('enabled') is True
    os.umask(0o077)
    output.mkdir(parents=True, exist_ok=True)
    scratch = Path(tempfile.mkdtemp(prefix='sev-'))
    # The current job owns its deadline; an old foundation must not override it.
    env, deadline = runtime_environment(settings, os.environ)
    if deadline is not None and time.time() >= deadline:
        raise RuntimeError('experiment deadline elapsed')
    env.pop('DISPLAY', None)
    try:
        # Only data extraction here; no historical controller is imported.
        for archive, destination in [
            (env['PUBLIC_RUNTIME_TAR'], scratch / 'native-source/source'),
            (env['PUBLIC_OVERLAY_TAR'], scratch / 'native-source/source'),
            (settings['memory_base'], scratch / 'memory-source'),
            (settings['accepted_overlay'], scratch),
            (str(foundation / 'source.tar.gz'), scratch),
        ]:
            destination.mkdir(parents=True, exist_ok=True)
            with tarfile.open(archive) as source:
                source.extractall(destination)
        repo = scratch / 'native-source/source'
        expected_sources = json.loads((foundation / 'source-manifest.json').read_text())
        source_readback = []
        for name, expected in expected_sources.items():
            source = scratch / name
            actual = hashlib.sha256(source.read_bytes()).hexdigest()
            if actual != expected:
                raise ValueError('foundation consumer source mismatch: ' + name)
            source_readback.append({'path': name, 'sha256': actual})
        (output / 'foundation-consumer-readback.json').write_text(json.dumps(
            {'verified': True, 'files': source_readback}, indent=2) + '\n')
        # Re-read the candidate on its actual scheduled consumer. Publisher-side
        # hashing alone cannot detect a later truncated NAS file.
        sys.path.insert(0, str(repo))
        from tools.rsi_infra.gpu_binding import allocated_devices
        devices = allocated_devices(os.environ) if use_infra else [assigned_gpu(os.environ)]
        gpu = devices[0]
        if use_infra:
            env['NAVIGATION_ALLOCATED_GPU_UUIDS'] = ','.join(row['uuid'] for row in devices)
            for key in ('NAVIGATION_GPU_UUID', 'NAVIGATION_GPU_INDEX', 'NAVIGATION_REQUIRE_SINGLE_GPU'):
                env.pop(key, None)
        else:
            env['NAVIGATION_GPU_UUID'] = gpu['uuid']
            env['NAVIGATION_REQUIRE_SINGLE_GPU'] = '1'
        (output / 'gpu-allocation.json').write_text(json.dumps(
            {'devices': devices, 'count': len(devices)} if use_infra else gpu, indent=2) + '\n')
        from tools.self_evolution.habitat_transport import verify_publication
        publication = verify_publication(batch.parent)
        (output / 'candidate-consumer-readback.json').write_text(json.dumps(publication, indent=2) + '\n')
        with (output / 'bootstrap.log').open('w') as log:
            from tools.self_evolution.runtime_cache import prepare_cache
            def prepare_deps(destination):
                subprocess.run([env['HABITAT_PYTHON'], '-m', 'pip', 'install', '--no-deps', '--no-index',
                                '--no-build-isolation', '--target', str(destination), *settings['habitat_packages']],
                               stdout=log, stderr=subprocess.STDOUT, check=True, timeout=90)
            deps = prepare_cache(settings.get('dependency_cache', str(foundation / '.dependency-cache')),
                                 [env['HABITAT_PYTHON'], *settings['habitat_packages']], prepare_deps)
        # The captured provider adapter is authoritative; the shared memory
        # archive supplies dependencies, not a stale model-routing implementation.
        provider_source = repo / 'playground/benchmark/navigation/memory/providers.py'
        provider_target = scratch / 'memory-source/control/memory/providers.py'
        if provider_source.is_file() and provider_target.parent.is_dir():
            shutil.copyfile(provider_source, provider_target)
        credentials = {}
        if env.get('TOKEN_KEY_FILE'):
            credentials['BAILIAN_TOKEN_KEY'] = Path(env['TOKEN_KEY_FILE']).read_text().strip()
        if env.get('DEEPSEEK_API_KEY_FILE'):
            credentials['DEEPSEEK_API_KEY'] = Path(env['DEEPSEEK_API_KEY_FILE']).read_text().strip()
        scheduler_job = (os.environ.get('MD_AK_JOB_ID') or os.environ.get('JOB_ID')
                         or os.environ.get('NAVIGATION_SCHEDULER_JOB_ID'))
        if not scheduler_job:
            raise ValueError('SCHEDULED_WORKER_REQUIRED')
        env.update(INTEGRATED_SOURCE=str(scratch / 'native-source'),
                   MEMORY_SOURCE=str(scratch / 'memory-source'),
                   MEMORY_EXTRA_PYTHONPATH=settings['memory_deps'] + ':' + str(scratch / 'memory-source/src/spatial_memory_evaluation'),
                   HABITAT_EXTRA_PYTHONPATH=str(deps),
                   PYTHONPATH=str(repo),
                   **credentials,
                   NAVIGATION_SCHEDULER_JOB_ID=scheduler_job,
                   SELF_EVOLUTION_RESULT_FILE=str(output / 'batch-result.json'))
        receipt = {'foundation_sha256': hashlib.sha256((foundation / 'source.tar.gz').read_bytes()).hexdigest(),
                   'scratch': str(scratch), 'deadline_epoch': deadline,
                   'gpu_allocation': devices if use_infra else gpu, 'infra_enabled': use_infra}
        (output / 'bootstrap-receipt.json').write_text(json.dumps(receipt, indent=2) + '\n')
        argv = ([sys.executable, '-m', 'tools.rsi_infra.native_bridge', 'batch', str(batch), str(output)]
                if use_infra else [sys.executable, '-m', 'tools.self_evolution.worker', 'batch', str(batch), '--workdir', str(output)])
        if deadline is not None:
            argv += ['--deadline-epoch', str(deadline)]
        child = subprocess.run(argv, cwd=repo, env=env,
                               timeout=max(1, deadline - time.time() + 25) if deadline is not None else None)
        return child.returncode
    finally:
        shutil.rmtree(scratch, ignore_errors=True)


if __name__ == '__main__':
    sys.exit(main())
