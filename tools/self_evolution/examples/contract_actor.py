"""Synthetic contract fixture; not a navigation agent or a scored benchmark."""
import json
import base64
from pathlib import Path
import os
import sys


def main():
    mode, path = sys.argv[1:]
    spec = json.loads(Path(path).read_text())
    if mode == 'smoke':
        folder = Path(os.environ['SELF_EVOLUTION_EPISODE_DIR'])
        frames = {}
        for when in ['before', 'after']:
            p = folder / (when + '.png')
            p.write_bytes(base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='))
            frames[when] = {'id': when, 'path': str(p), 'available': True}
        result = {'outcome': 'completed', 'smoke_evidence': [{'observation': frames, 'synthetic': True}], 'release': {'synthetic': True}}
    elif mode == 'review':
        result = {'outcome': 'completed', 'smoke_review': {'verdict': 'pass', 'summary': 'Synthetic reviewer fixture only; no real Codex inspection',
            'observation_ids': ['before', 'after'], 'checks': {k: 'pass' for k in ['observation', 'model', 'tools', 'action', 'memory', 'evaluator', 'stop_release']}}}
    elif mode == 'proposal':
        source = Path(spec['cwd'])
        (source / 'synthetic-candidate.txt').write_text('CPU contract fixture only\n')
        result = {'outcome': 'completed', 'candidate': {'artifact': str(source), 'proposal': 'Synthetic scheduling fixture, not an observed capability gain'}}
    else:
        result = {'outcome': 'completed', 'evaluations': [
            {'episode_id': unit['episode_id'], 'model': spec['model'], 'split': spec['split'], 'valid': True,
             'success': False, 'metrics': {'synthetic': True, 'spl': 0}}
            for unit in spec['units']], 'release': {'fixture_process_released': True}}
    result['usage'] = [{'provider': 'synthetic', 'model': 'fixture', 'input_tokens': 0, 'output_tokens': 0,
                        'cached_input_tokens': 0, 'cost_cny': 0}]
    Path(os.environ['SELF_EVOLUTION_RESULT_FILE']).write_text(json.dumps(result))


if __name__ == '__main__':main()
