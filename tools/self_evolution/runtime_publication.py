"""Publish engineering artifacts on NAS; no model calls or GPU submissions."""
from copy import deepcopy
import json
import os
from pathlib import Path

from .foundation import build, publish, sha
from .worker import _atomic_json


def prepare(spec, destination):
    source, reference = (Path(spec[k]).resolve() for k in ('source','reference_source'))
    changed = []
    for previous in sorted(reference.rglob('*')):
        relative = previous.relative_to(reference)
        if not previous.is_file() or previous.is_symlink() or any(p in {'__pycache__','tests','.git'} for p in relative.parts):continue
        current = source / relative
        if current.is_symlink() or not current.is_file():
            raise ValueError('Runtime repair removed/replaced reference file: ' + str(relative))
        if current.read_bytes() != previous.read_bytes():changed.append(str(relative))
    for current in sorted(source.rglob('*')):
        relative = current.relative_to(source)
        if current.is_file() and not current.is_symlink() and not (reference / relative).exists() and (
                str(relative).startswith(('tools/self_evolution/','playground/benchmark/navigation/'))
                and not any(p in {'__pycache__','tests','.git'} for p in relative.parts)):
            changed.append(str(relative))
    if not changed:raise ValueError('Runtime repair has no source changes')
    base = Path(spec['base_foundation']).resolve()
    if destination.exists():
        revision = json.loads((destination / 'revision.json').read_text())
        expected = {r['path']:r['after'] for r in revision['changed']}
        actual = {'native-source/source/' + n:sha((source/n).read_bytes()) for n in changed}
        if expected != actual or revision['base_archive_sha256'] != sha((base/'source.tar.gz').read_bytes()):
            raise ValueError('Existing publication differs from requested repair')
    else:build(base,source,destination,changed,'Controller deployment of ' + spec['repair_id'])
    return destination


def main():
    import argparse
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--spec',required=True)
    args=parser.parse_args();spec=json.loads(Path(args.spec).read_text())
    result_file=Path(os.environ['SELF_EVOLUTION_RESULT_FILE'])
    try:
        destination=prepare(spec,result_file.parent/'foundation')
        executor=deepcopy(spec['executor']);argv=executor['job']['argv']
        if len(argv)<2 or not argv[1].endswith('/bootstrap.py'):raise ValueError('Unsupported native bootstrap binding')
        receipt=publish(destination,spec['remote_directory'],spec['host'])
        argv[1]=str(Path(spec['remote_directory'])/'bootstrap.py')
        result={'outcome':'completed','evaluations':[],'usage':[],
                'runtime_deployment':{'executor':executor,'source_sha256':receipt['source_sha256'],'publication_receipt':receipt},
                'artifacts':{'runtime_foundation':str(destination)},'release':{'execution_not_started':True}}
    except Exception as error:
        result={'outcome':'infra_error','failure':{'code':'RUNTIME_PUBLICATION_FAILED','message':str(error)[:2000],'retryable':False},
                'evaluations':[],'usage':[],'release':{'execution_not_started':True}}
    _atomic_json(result_file,result)
    print(json.dumps({'outcome':result['outcome'],'result':str(result_file)}))


if __name__=='__main__':main()
