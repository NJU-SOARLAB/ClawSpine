"""Actionable native startup failures and real CPU-only candidate preparation."""
import hashlib
import json
from pathlib import Path
import re
import subprocess

from .candidate import manifest
from .worker import _atomic_json


class PreparationError(ValueError):
    def __init__(self, receipt, path):
        self.failure = receipt['failure']
        self.artifacts = {'candidate_preparation': str(path)}
        super().__init__(self.failure['message'])


def startup_failure(directory):
    """Only error lines, never goals, prompts or selection evidence, leave private logs."""
    first = None
    for path in sorted(Path(directory).glob('process-*.private.log')):
        with path.open('rb') as stream:
            text = stream.read(256 * 1024).decode('utf8', errors='replace')
        for line in text.splitlines():
            if 'JsonSchemaError: unsupported JSON schema' in line:
                message = line[line.index('JsonSchemaError:'):][:6000]
                return {'code': 'CANDIDATE_PLUGIN_CONTRACT', 'message': message, 'retryable': False,
                        'failure_domain': 'candidate_plugin_contract', 'evidence': str(path),
                        'signature': hashlib.sha256(message.encode()).hexdigest()}
            match = re.match(r'^\s*([A-Za-z]*Error: .+)$', line)
            if match and first is None:
                first = {'code': 'NATIVE_STARTUP_ERROR', 'message': match[1][:2000],
                         'retryable': False, 'failure_domain': 'outer_runtime', 'evidence': str(path)}
    return first


def historical_failure(attempt):
    """Read old collected receipts without rewriting their original verdicts."""
    for directory in sorted(Path(attempt).glob('**/native-evidence')):
        issue = startup_failure(directory)
        if issue:return issue
    return None


def prepare_candidate(artifact, attempt, *, dependency_root=None, node='node'):
    candidate = manifest(artifact)
    if not candidate['plugins']:return None
    root = Path(__file__).resolve().parents[2]
    command = [node, str(root / 'tools/self_evolution/validate_candidate.mjs'), str(artifact), str(dependency_root or root)]
    try:
        result = subprocess.run(command, capture_output=True, text=True, timeout=30)
        receipt = json.loads(result.stdout.strip().splitlines()[-1])
        if receipt.get('status') not in {'passed', 'failed'} or (result.returncode and receipt['status'] == 'passed'):
            raise ValueError('Invalid DSH validator result')
    except (OSError, subprocess.TimeoutExpired, ValueError, IndexError) as error:
        receipt = {'status': 'failed', 'failure': {'code': 'DSH_VALIDATOR_UNAVAILABLE',
                   'message': str(error)[:2000], 'retryable': False, 'failure_domain': 'outer_runtime'}}
    receipt.update(candidate_sha256=candidate['sha256'], command=command)
    path = Path(attempt) / 'candidate-preparation.json'
    _atomic_json(path, receipt)
    if receipt['status'] != 'passed':raise PreparationError(receipt, path)
    return receipt
