#!/usr/bin/env python3
"""Publish verified module identities without rewriting historical decisions."""
import argparse
import fcntl
import hashlib
import json
import os
import tarfile
from pathlib import Path

PRODUCER = 'candidate-module-bindings-v1'
PREFIX = 'native-source/source/playground/benchmark/navigation/'
MODULES = ('memory-plugin.mjs', 'habitat/native-trial.mjs', 'habitat/plugin.mjs',
           'habitat/memory-remote-plugin.mjs', 'habitat/suite_env.py',
           'habitat/backend.py', 'habitat/runtime_contract.py', 'habitat/batch_worker.py')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def read(root, relative):
    p = root / relative
    if p.is_symlink() or p.resolve() != p or not p.is_file():
        raise ValueError('Source must be a regular local file: ' + relative)
    data = p.read_bytes()
    return data, {'path': relative, 'sha256': sha(data), 'bytes': len(data)}


def verified_modules(root, directory, formal=False):
    archive_name = 'source-overlay.tgz' if formal else 'source.tgz'
    inventory_name = 'native-tree.json' if formal else ('source-manifest.json' if directory.endswith('a1') else 'source-files.json')
    archive, archive_ref = read(root, directory + '/' + archive_name)
    inventory, inventory_ref = read(root, directory + '/' + inventory_name)
    inv = json.loads(inventory)
    release = json.loads(read(root, directory + '/release.json')[0]) if formal or directory.endswith('a2') else inv
    expected_archive = release['source_overlay_sha256'] if formal else release['archive_sha256']
    if sha(archive) != expected_archive:
        raise ValueError('Archive identity mismatch')
    expected_inventory = release.get('native_tree_sha256' if formal else 'source_inventory_sha256')
    if expected_inventory and sha(inventory) != expected_inventory:
        raise ValueError('Inventory identity mismatch')
    modules = []
    with tarfile.open(root / archive_ref['path'], 'r:gz') as tar:
        for module in MODULES:
            member = tar.getmember(PREFIX + module)
            if not member.isfile() or member.size > 2 * 1024 * 1024:
                raise ValueError('Invalid module archive entry')
            data = tar.extractfile(member).read()
            inventory_key = member.name.removeprefix('native-source/') if formal else member.name
            if sha(data) != inv['files'][inventory_key]:
                raise ValueError('Module inventory/archive identity mismatch: ' + module)
            modules.append({'module': module, 'sha256': sha(data), 'bytes': len(data),
                            'archive_path': archive_ref['path'], 'archive_member': member.name,
                            'verification': 'sealed_archive_and_inventory_match'})
    return modules, [archive_ref, inventory_ref]


def build_events(root):
    root = Path(root).resolve()
    run_id = json.loads((root / 'run.json').read_text())['run_id']
    specs = [('control/habitat/prompt-authoring-a1', ['B0', 'P1-progress'], False),
             ('control/habitat/prompt-authoring-a2', ['P2-route-recovery'], False),
             ('control/habitat/local-b0-v1', ['B0-local-v1'], True),
             ('control/habitat/prompt-authoring-a2', ['B0'], False)]
    result = []
    for directory, candidates, formal in specs:
        modules, refs = verified_modules(root, directory, formal)
        source = json.loads(read(root, directory + ('/freeze-receipt.json' if formal else '/comparison.json'))[0])
        for candidate in candidates:
            payload = {'module_bindings': modules, 'artifact_provenance': refs,
                       'provenance_kind': 'sealed_archive_module_verification'}
            digest = sha(json.dumps([run_id, candidate, payload], sort_keys=True).encode())[:24]
            result.append({'event_id': PRODUCER + '-' + digest, 'source_id': PRODUCER,
                           'source_seq': len(result) + 1, 'run_id': run_id, 'type': 'candidate',
                           'occurred_at': source['at'], 'candidate_id': candidate,
                           'generation': 0 if candidate.startswith('B0') else 1, 'split': 'dev',
                           'payload': payload})
    return result


def ingest(root):
    root = Path(root).resolve()
    events = build_events(root)
    target = root / 'results/events' / (PRODUCER + '.jsonl')
    target.parent.mkdir(parents=True, exist_ok=True)
    with open(target.with_suffix('.lock'), 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        existing = [json.loads(x) for x in target.read_text().splitlines()] if target.exists() else []
        known = {e['event_id']: e for e in existing}
        if len(known) != len(existing):
            raise ValueError('Duplicate module binding event IDs')
        by_sequence = {e['source_seq']: e['event_id'] for e in existing}
        if any(e['source_seq'] in by_sequence and by_sequence[e['source_seq']] != e['event_id'] for e in events):
            raise ValueError('A previously published source sequence changed identity')
        if any(e['event_id'] in known and known[e['event_id']] != e for e in events):
            raise ValueError('Previously published module bindings changed')
        pending = [e for e in events if e['event_id'] not in known]
        if pending:
            with os.fdopen(os.open(target, os.O_CREAT | os.O_APPEND | os.O_WRONLY, 0o600), 'a') as out:
                for e in pending:
                    out.write(json.dumps(e, sort_keys=True) + '\n')
                out.flush()
                os.fsync(out.fileno())
    return {'producer': PRODUCER, 'added': len(pending), 'total': len(events),
            'modules_per_binding_event': len(MODULES), 'output': str(target.relative_to(root))}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    print(json.dumps(ingest(parser.parse_args().root)))
