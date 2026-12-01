"""Exercise the full controller/search loop with explicit CPU-only fake actors."""
import argparse
import json
from pathlib import Path
import sys
import time

from .controller import Controller, initialize
from .project import publish
from .store import utc
from .worker import Execution
from .smoke import SmokeExecution


def run(root):
    root = Path(root).resolve()
    actor = Path(__file__).parent / 'examples/contract_actor.py'
    executor = {'argv': [sys.executable, str(actor), 'evaluate', '{job_file}'], 'timeout_seconds': 5, 'gpus': 0, 'token_budget': 0}
    config = {'id': 'synthetic-controller-contract', 'deadline': utc(time.time() + 120),
              'limits': {'max_workers': 2, 'max_gpus': 0},
              'search': {'enabled': True, 'seed': 12, 'policy': {'alpha': .5, 'max_candidates': 3}, 'scopes': {}}}
    for model in ['fixture-a', 'fixture-b']:
        scope = 'synthetic/' + model
        config['search']['scopes'][scope] = {'model': model, 'episodes': [{'episode_id': 'dev-' + str(i)} for i in range(3)],
            'executor': executor, 'max_expansions': 1, 'proposal_seconds': 5, 'proposal_token_budget': 0,
            'smoke': {'timeout_seconds': 5, 'review_seconds': 5, 'token_budget': 0, 'review_token_budget': 0},
            'selection': {'baseline_id': 'seed-' + model, 'after_dev': 2,
                          'episodes': [{'episode_id': 'selection-' + str(i)} for i in range(2)]}}
    initialize(root, config)
    def fake_factory(spec, directory, deadline):
        if spec.get('integration_smoke'):
            def body(s, folder, until):
                return Execution({**s, 'kind': 'command', 'argv': [sys.executable, str(actor), 'smoke', str(directory / 'job.json')]}, folder, until)
            def reviewer(s, folder, until):
                class SyntheticObserver(Execution):
                    def poll(self):
                        value = super().poll()
                        if value is not None:value['session_id'] = 'synthetic-no-model-call'
                        return value
                return SyntheticObserver({**s, 'kind': 'command', 'argv': [sys.executable, str(actor), 'review', str(directory / 'job.json')]}, folder, until)
            return SmokeExecution(spec, directory, deadline, body_factory=body, reviewer_factory=reviewer)
        if spec.get('kind') == 'codex':
            spec = {**spec, 'kind': 'command', 'argv': [sys.executable, str(actor), 'proposal', str(directory / 'job.json')]}
        return Execution(spec, directory, deadline)
    controller = Controller(root, execution_factory=fake_factory)
    try:
        for model in ['fixture-a', 'fixture-b']:
            source = root / ('seed-' + model);source.mkdir();(source / 'prompt.md').write_text('Synthetic fixture; no real model or simulator.')
            controller.store.add_candidate('seed-' + model, source, scope='synthetic/' + model)
        for _ in range(600):
            changed = controller.tick()
            if not changed and not controller.running and all(t['state'] not in {'ready', 'running'} for t in controller.store.tasks()):break
            time.sleep(.02)
        else:raise RuntimeError('Synthetic loop did not terminate')
        data = publish(controller.store, config)
        assert len(data['candidates']) == 4
        assert all(t['state'] == 'done' for t in data['tasks'])
        assert all(r['complete'] for r in data['results'])
        controller.stop('synthetic demo complete', final='finished')
        return publish(controller.store, config)
    finally:controller.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__);parser.add_argument('--root', required=True)
    args = parser.parse_args();data = run(args.root)
    print(json.dumps({'run': data['run'], 'tasks': len(data['tasks']), 'candidates': len(data['candidates']),
                      'all_comparisons_complete': all(r['complete'] for r in data['results']), 'synthetic': True}, ensure_ascii=False, indent=2))
