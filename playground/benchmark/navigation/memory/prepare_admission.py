"""Freeze deployable memory-a1 assets; never submit jobs or touch registry."""
from pathlib import Path
import argparse
import hashlib
import json
import shutil
import yaml

ROOT = Path(__file__).resolve().parents[2]
CONTROL = ROOT / 'control/memory'
parser = argparse.ArgumentParser(); parser.add_argument('--attempt', default='a1', choices=['a1', 'a2', 'a3'])
ATTEMPT = parser.parse_args().attempt
STAGE = CONTROL / ('deploy-memory-' + ATTEMPT)
NAS = '/data/nas_ray/home/user/ClawSpineVLN72h/navigation-20260917T183002Z'
DEST = NAS + '/memory/admission-' + ATTEMPT
STAGE.mkdir(exist_ok=False)
for filename in ['sidecar.py', 'providers.py', 'capture_rgbd.py', 'admit_runtime.py', 'run_admission.sh']:
    target = STAGE / 'control/memory' / filename
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(CONTROL / filename, target)
shutil.copytree(CONTROL / 'vendor', STAGE / 'control/memory/vendor', ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
shutil.copytree(ROOT / 'src/spatial_memory_evaluation/spatial_memory_evaluation',
                STAGE / 'src/spatial_memory_evaluation/spatial_memory_evaluation',
                ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
odometry = STAGE / 'src/ClawSpine/playground/benchmark/navigation/habitat/odometry.py'
odometry.parent.mkdir(parents=True)
shutil.copy2(ROOT / 'src/ClawSpine/playground/benchmark/navigation/habitat/odometry.py', odometry)
files = [{'path': str(path.relative_to(STAGE)), 'sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'bytes': path.stat().st_size}
         for path in sorted(STAGE.rglob('*')) if path.is_file()]
manifest = {'schema': 'navigation.memory-source-snapshot.v1', 'sealed_snapshot_authorized': True, 'files': files}
manifest_path = CONTROL / ('memory-' + ATTEMPT + '-source-manifest.json')
manifest_path.write_text(json.dumps(manifest, indent=2) + '\n')
digest = hashlib.sha256(manifest_path.read_bytes()).hexdigest()
shutil.copy2(manifest_path, STAGE / 'source-manifest.json')
verify = '\n'.join(f"printf '%s  %s\\n' '{row['sha256']}' '{DEST}/{row['path']}' | sha256sum --check --status" for row in files)
job = dict(config_version=1, run_id='nav72h-memory-admission-' + ATTEMPT, cluster='aliyun_sh_h100',
           image='md-ak-sh-registry-vpc.cn-shanghai.cr.aliyuncs.com/infra/ai-base:ubuntu22.04-sim5.1.0-lab_2.3.2-ray2.52.0-cu12.8_devel-v2',
           md_ai_kit_version='2.3.0', num_gpus=1, check_all_reduce=False, cwd=DEST, working_dir=DEST,
           source={'kind': 'sealed-snapshot', 'manifest_sha256': digest,
                   'scope': 'unscored RGBD odometry detector prefix-memory admission; both exact models, no native actor'},
           os_env_vars=dict(EXPERIMENT_RUN_ID='navigation-20260917T183002Z', SUBMISSION_ORIGIN='wuying-local-md-ak-2.3.0',
                            EXPECTED_NAS_VOLUME='cpfs-01001ycyu8e1xcu8anp7t', NAVIGATION_RUN_NAS=NAS,
                            MEMORY_SOURCE=DEST, MEMORY_PYTHON='/opt/miniforge/envs/isaacray510/bin/python',
                            HABITAT_PYTHON=NAS + '/runtime/habitat-sim-0.3.3/bin/python',
                            SCENE_ADMISSION=NAS + '/habitat/native-a3/sample-scene-admission.json',
                            MEMFORGE_YOLOE_11L_SEG_PF_MODEL=NAS + '/models/yoloe-11l-seg-pf.pt',
                            CLAWSPINE_DETECTOR_DEVICE='cuda:0', TOKEN_KEY_FILE=NAS + '/private/habitat-native-token',
                            CLAWSPINE_EMBEDDING_API_KEY_FILE=NAS + '/private/embedding-api-key',
                            OUTPUT_DIR=NAS + '/admission/memory-' + ATTEMPT, HABITAT_SIM_LOG='quiet', MAGNUM_LOG='quiet',
                            NVIDIA_DRIVER_CAPABILITIES='all', PYTHONUNBUFFERED='1', PYTHONDONTWRITEBYTECODE='1',
                            LD_LIBRARY_PATH=NAS + '/runtime/habitat-sim-0.3.3/lib:/usr/local/nvidia/lib:/usr/local/nvidia/lib64'),
           tasks=[dict(name='memory-rgbd-detector-prefix-admission', type='shell', workload_backend='k8s', timeout=840,
                       cmd=['/bin/bash', '-lc', 'set -euo pipefail\n' + verify + '\nexec timeout --signal=TERM --kill-after=15s 780s /bin/bash "'+ DEST +'/control/memory/run_admission.sh"\n'])])
(CONTROL / ('memory-' + ATTEMPT + '.yaml')).write_text(yaml.safe_dump(job, sort_keys=False))
print(json.dumps(dict(stage=str(STAGE), destination=DEST, files=len(files), source_manifest_sha256=digest,
                      yaml=str(CONTROL / ('memory-' + ATTEMPT + '.yaml')), submitted=False)))
