"""Export compact trusted receipts first; archive data, omit reproducible runtime.

Actor symlinks are preserved as links and never dereferenced by the privileged
collector. Output is private. This exporter does not judge task success.
"""
import argparse
import json
from pathlib import Path
import shutil
import tarfile

def export(source, destination):
    source, destination = Path(source), Path(destination)
    destination.mkdir(mode=0o700, parents=True, exist_ok=True)
    trusted = ('receipt.private.json', 'generation-wire.private.json', 'generation-rejections.private.json', 'acquisition-validation.private.json', 'acquisition-check-command.private.json', 'native-follow.private.json', 'bootstrap-diagnostic.private.json')
    exported = []
    archive_jobs = []
    for shard in sorted(source.glob('s*')):
        if not shard.is_dir() or shard.is_symlink():
            continue
        out = destination / shard.name
        out.mkdir(mode=0o700, exist_ok=True)
        ledger = shard / 'shard.private.json'
        if ledger.is_file() and not ledger.is_symlink():
            shutil.copy2(ledger, out / ledger.name)
        trials = [p for p in shard.iterdir() if p.is_dir() and not p.is_symlink()]
        # All authoritative per-trial metadata goes out before any archive.
        for trial in trials:
            target = out / trial.name
            target.mkdir(mode=0o700, exist_ok=True)
            for name in trusted:
                p = trial / name
                if p.is_file() and not p.is_symlink():
                    shutil.copy2(p, target / name)
            for p in trial.glob('process-*.private.log'):
                if p.is_file() and not p.is_symlink():
                    shutil.copy2(p, target / p.name)
            for name in ('body-trace.private.jsonl', 'setup.json'):
                p = trial / 'instance' / name
                if p.is_file() and not p.is_symlink():
                    shutil.copy2(p, target / name)
            # Billing and memory request facts must survive a later archive timeout.
            for name in ('provider_usage.jsonl', 'gateway-queries.jsonl', 'gateway-ingest.jsonl'):
                p = trial / 'instance' / 'memory-private' / name
                if p.is_file() and not p.is_symlink():
                    target_memory = target / 'instance' / 'memory-private'
                    target_memory.mkdir(mode=0o700, parents=True, exist_ok=True)
                    shutil.copy2(p, target_memory / name)
            exported.append(str(target.relative_to(destination)))
            archive_jobs.append((trial, target))
    # Finish compact publication for ALL shards before any potentially large tar.
    for trial, target in archive_jobs:
        def keep(member):
            return None if 'node_modules' in Path(member.name).parts or '__pycache__' in Path(member.name).parts else member
        paths = [trial / 'instance' / name for name in ('body-private', 'memory-private')]
        paths += [p for jail in (trial / 'instance').glob('jail-*') for p in (jail / 'dsh-home', jail / 'workspace')]
        with tarfile.open(target / 'evidence.private.tgz', 'w:gz', dereference=False) as archive:
            for p in paths:
                if p.exists() and not p.is_symlink():
                    archive.add(p, arcname=str(p.relative_to(trial)), filter=keep)
    return {'trials_exported': len(exported), 'private_outputs': exported, 'public_runtime_omitted': True}

if __name__ == '__main__':
    p=argparse.ArgumentParser();p.add_argument('source');p.add_argument('destination');a=p.parse_args()
    print(json.dumps(export(a.source,a.destination)))
