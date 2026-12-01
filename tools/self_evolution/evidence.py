"""Small public DEV evidence packages, never evaluator files or selection paths."""
import json
from pathlib import Path
import shutil


def export_dev(source, destination):
    source, destination = Path(source), Path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    result = json.loads(source.read_text())
    binding = result.get('binding', {})
    if binding.get('split') not in {'dev', None}:raise ValueError('Only DEV evidence belongs in proposal context')
    evidence = result.get('integration_evidence', {})
    public = {'binding': {k: binding.get(k) for k in ['candidate_id','model','split','episode_id']},
              'outcome': result.get('outcome'), 'failure': result.get('failure'),
              'observations': [], 'tools': [], 'action': evidence.get('action', {}),
              'model_description': evidence.get('model', {}).get('description')}
    public['action'].pop('receipt_id', None)
    for role, frame in evidence.get('observation', {}).items():
        if not isinstance(frame, dict):continue
        path = Path(frame.get('path', ''))
        if path.is_file() and path.suffix in {'.png','.jpg','.jpeg'}:
            target = destination / (role + path.suffix)
            shutil.copyfile(path,target)
            public['observations'].append({'role':role,'path':str(target),'id':frame.get('id')})
    for call in evidence.get('tools', {}).get('calls', []):
        public['tools'].append({k:call.get(k) for k in ['name','status','id']})
    target = destination / 'public-dev.json';target.write_text(json.dumps(public,ensure_ascii=False,indent=2)+'\n')
    return target
