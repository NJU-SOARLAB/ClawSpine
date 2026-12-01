"""Read-only fresh tree campaign checks; never approves a native smoke."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import time


def sha(path):
    digest = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            digest.update(chunk)
    return digest.hexdigest()


REMOTE_CHECK = r'''
import hashlib,json,pathlib,sys,time
s=json.load(sys.stdin); cache={};count=0
def verify(path,expected=None):
 global count
 p=pathlib.Path(path)
 if not p.is_file():raise ValueError('REQUIRED_FILE_MISSING: '+str(p))
 if expected is not None:
  if str(p) not in cache:
   h=hashlib.sha256()
   with p.open('rb') as f:
    for chunk in iter(lambda:f.read(1048576),b''):h.update(chunk)
   cache[str(p)]=h.hexdigest()
  if cache[str(p)]!=expected:raise ValueError('FROZEN_FILE_CHANGED: '+str(p))
 else:
  with p.open('rb') as f:f.read(1)
 count+=1
root=pathlib.Path(s['foundation'])
for name,expected in s['foundation_files'].items():verify(root/name,expected)
runtime=json.loads((root/'runtime.json').read_text())
required=[runtime[k] for k in ('memory_base','accepted_overlay')]
required+=runtime.get('habitat_packages',[])
required += [value for key,value in runtime['env'].items() if isinstance(value,str)
             and value.startswith('/data/nas_ray/') and key!='HABITAT_RUNTIME']
for value in required:
 for name in value.split(':'):
  if not name.startswith('/data/nas_ray/'):continue
  p=pathlib.Path(name)
  if not p.exists():raise ValueError('FOUNDATION_DEPENDENCY_MISSING: '+name)
  if p.is_file():verify(p)
units=s['units']
for identity,unit in units.items():
 ref=unit['env_config'];verify(ref['path'],ref['sha256'])
 env=json.loads(pathlib.Path(ref['path']).read_text())
 for name,value in env.items():
  if name.endswith('_path'):
   expected=env.get(name[:-5]+'_sha256')
   if name=='protocol_path':expected=env.get('protocol_file_sha256')
   verify(value,expected)
print(json.dumps({'passed':True,'units':len(units),'file_checks':count,
 'unique_files_hashed':len(cache),'observed_epoch':time.time(),
 'scope':'SSH publication/data readability only; no scheduled GPU or native smoke'}))
'''


def run(spec):
    index = Path(spec['runtime_index'])
    if sha(index) != spec['runtime_index_sha256']:
        raise ValueError('RUNTIME_INDEX_CHANGED')
    units = json.loads(index.read_text())['units']
    requested = spec['required_episode_ids']
    if len(set(requested)) != len(requested) or not set(requested).issubset(units):
        raise ValueError('COHORT_INDEX_INCOMPLETE')
    prior = Path(spec['prior_receipt'])
    if sha(prior) != spec['prior_receipt_sha256']:
        raise ValueError('PRIOR_SITE_RECEIPT_CHANGED')
    proof = json.loads(prior.read_text())
    gpu = proof['gpu_identity']
    inventory = gpu['inventory']
    if (proof['cluster'] != spec['cluster'] or not gpu['expected'].startswith('GPU-')
            or len(inventory) != 1 or gpu['expected'] not in inventory[0]
            or '4090' not in inventory[0] or not proof['release_acknowledged']):
        raise ValueError('PRIOR_4090_SITE_IDENTITY_INCOMPLETE')
    payload = {key: spec[key] for key in ('foundation', 'foundation_files')}
    payload['units'] = {key: units[key] for key in requested}
    reply = subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', spec['host'],
                            'python -c ' + shlex.quote(REMOTE_CHECK)],
                           input=json.dumps(payload), text=True, capture_output=True,
                           timeout=spec.get('readback_timeout_seconds', 180))
    if reply.returncode:
        raise RuntimeError('TREE_NAS_READBACK_FAILED: ' + reply.stderr[-1200:])
    readback = json.loads(reply.stdout)
    if not readback.get('passed') or readback.get('units') != len(requested):
        raise ValueError('TREE_NAS_READBACK_INCOMPLETE')
    return {'passed': True, 'observed_epoch': time.time(), 'scope': spec['scope'], 'model': spec['model'],
        'cluster': spec['cluster'], 'consumer': {'cluster': spec['cluster'], 'ssh_host': spec['host']},
        'checks': [
            {'name': 'frozen_cohort_index', 'status': 'passed', 'units': len(requested),
             'details': 'Every configured DEV and selection input is present and readable', **readback},
            {'name': 'new_foundation', 'status': 'passed', 'source_sha256': spec['shared_runtime'],
             'details': 'New immutable source archive, bootstrap and runtime hashes verified on NAS',
             'foundation': spec['foundation']},
            {'name': 'prior_4090_site_evidence', 'status': 'passed', 'job_id': gpu['job_id'],
             'details': 'Historical allocated UUID and physical release evidence only; no new smoke pass',
             'source': str(prior), 'original_source': proof['original_source']}],
        'limitation': 'No GPU is allocated by preflight. New native smoke must verify the configured model and artifact, runnable execution, evaluator binding and release; it does not grade navigation behavior.'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--spec', required=True)
    args = parser.parse_args()
    destination = Path(os.environ['SELF_EVOLUTION_RESULT_FILE'])
    destination.parent.mkdir(parents=True, exist_ok=True)
    receipt = destination.with_name('resource-preflight.json')
    try:
        evidence = run(json.loads(Path(args.spec).read_text()))
        result = {'outcome': 'completed', 'evaluations': [], 'usage': []}
    except Exception as error:
        evidence = {'passed': False, 'observed_epoch': time.time(), 'error': str(error)[:1500]}
        result = {'outcome': 'infra_error', 'failure': {'code': 'TREE_PREFLIGHT_FAILED',
                  'message': str(error)[:1500], 'retryable': False}, 'evaluations': [], 'usage': []}
    result.update(artifacts={'resource_preflight': str(receipt)}, release={'execution_not_started': True})
    receipt.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + '\n')
    destination.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
    print(json.dumps({'outcome': result['outcome'], 'receipt': str(receipt)}))


if __name__ == '__main__':
    main()
