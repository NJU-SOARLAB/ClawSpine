"""Read-only launch evidence checks before native smoke; no LLM or scheduling.

The outer deployment prepares an actual scheduled GPU probe and data manifest.
This ordinary controller command verifies those exact receipts and live scheduler
terminal state. It never infers allocation from cluster aggregate free counts.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import time


def sha256(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def audit_files(manifest):
    errors, count, size = [], 0, 0
    for name, expected in manifest.items():
        path = Path(name)
        try:
            if 'symlink' in expected:
                if not path.is_symlink() or str(path.readlink()) != expected['symlink'] or not path.exists():
                    raise ValueError('broken or changed symlink')
            else:
                if not path.is_file():
                    raise ValueError('missing regular file')
                if 'bytes' in expected and path.stat().st_size != expected['bytes']:
                    raise ValueError('size mismatch')
                if sha256(path) != expected['sha256']:
                    raise ValueError('sha256 mismatch')
                size += path.stat().st_size
            count += 1
        except (OSError, ValueError) as error:
            errors.append({'path': name, 'reason': str(error)[:250]})
    return {'passed': not errors, 'files_checked': count, 'bytes_hashed': size,
            'error_count': len(errors), 'errors': errors[:25]}


def check_receipt(binding, *, now=None):
    path = Path(binding['path'])
    if sha256(path) != binding['sha256']:
        raise ValueError('PREFLIGHT_RECEIPT_HASH_MISMATCH: ' + str(path))
    data = json.loads(path.read_text())
    if data.get('passed') is not True:
        raise ValueError('PREFLIGHT_RECEIPT_NOT_PASSED: ' + str(path))
    if now is None:now = time.time()
    age = now - float(data['observed_epoch'])
    if age < -60 or age > binding.get('max_age_seconds', 3600):
        raise ValueError('PREFLIGHT_RECEIPT_STALE: ' + str(path))
    for key, value in binding.get('identity', {}).items():
        if data.get(key) != value:
            raise ValueError('PREFLIGHT_IDENTITY_MISMATCH: ' + key)
    return data


def run(spec):
    checks = []
    files = audit_files(spec.get('local_files', {}))
    checks.append({'name': 'local_data', 'status': 'passed' if files['passed'] else 'failed', 'details':'Declared local configuration and evidence file hashes', **files})
    if not files['passed']:raise ValueError('LOCAL_DATA_INTEGRITY_FAILED: ' + json.dumps(files['errors']))
    receipts = {}
    for name, binding in spec['receipts'].items():
        receipts[name] = check_receipt(binding)
        checks.append({'name': name, 'status': 'passed', 'details':'Fresh identity and hash bound receipt', 'path': binding['path'], 'sha256': binding['sha256']})
    probe = receipts['gpu_probe']
    if probe.get('cluster') != spec['cluster'] or not probe.get('gpu_query') or not probe.get('render_checks'):
        raise ValueError('GPU_PROBE_BINDING_INCOMPLETE')
    if any(row.get('passed') is not True for row in probe['render_checks']):
        raise ValueError('GPU_RENDER_PROBE_FAILED')
    # The actual job must have run and released; a CLI recommendation cannot pass.
    reply = subprocess.run([spec['mdak_cli'], 'detail', '--job', str(probe['job_id'])],
                           capture_output=True, text=True, timeout=45, check=True)
    import re
    status = re.search(r'\bStatus\s*:\s*([A-Z_]+)', reply.stdout)
    run_id = re.search(r'\bRun ID\s*:\s*(\S+)', reply.stdout)
    if not status or status[1] != 'SUCCEEDED' or not run_id or run_id[1] != probe['run_id']:
        raise ValueError('GPU_PROBE_SCHEDULER_NOT_VERIFIED')
    checks.append({'name':'gpu_allocation_and_release','status':'passed','details':'Actual scheduled GPU/renderer probe completed and released','cluster':spec['cluster'],
                   'job_id':probe['job_id'],'gpu_query':probe['gpu_query'],
                   'note':'Historical actual allocation, not a reservation of future capacity'})
    return {'passed':True,'observed_epoch':time.time(),'cluster':spec['cluster'],'checks':checks,
            'scope':spec.get('scope'),'data_identity':spec.get('data_identity'),
            'selection_evidence':spec.get('selection_evidence'),
            'limitation':'Preflight verifies declared data and actual GPU/renderer evidence; native model/tool smoke follows.'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--spec', required=True)
    args = parser.parse_args()
    result_file = Path(os.environ['SELF_EVOLUTION_RESULT_FILE'])
    result_file.parent.mkdir(parents=True, exist_ok=True)
    evidence_file = result_file.with_name('resource-preflight.json')
    try:
        evidence = run(json.loads(Path(args.spec).read_text()))
        result = {'outcome':'completed','artifacts':{'resource_preflight':str(evidence_file)},
                  'evaluations':[],'usage':[],'release':{'execution_not_started':True}}
    except Exception as error:
        evidence = {'passed':False,'observed_epoch':time.time(),'error':str(error)[:3000]}
        result = {'outcome':'infra_error','failure':{'code':'RESOURCE_PREFLIGHT_FAILED','message':str(error)[:3000],
                  'retryable':False},'artifacts':{'resource_preflight':str(evidence_file)},
                  'evaluations':[],'usage':[],'release':{'execution_not_started':True}}
    evidence_file.write_text(json.dumps(evidence,ensure_ascii=False,indent=2)+'\n')
    result_file.write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n')
    print(json.dumps({'outcome':result['outcome'],'evidence':str(evidence_file)}))


if __name__ == '__main__':main()
