"""CPU-only process fixture; never used as a navigation adapter."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time


class Fixture:
    def __init__(self, config):
        self.config = config
        self.child = None

    def prepare(self):
        pass

    def event(self, value):
        if self.config.get('event_file'):
            with Path(self.config['event_file']).open('a') as stream:
                stream.write(json.dumps(value) + '\n')

    def run(self, unit, episode):
        self.event({'kind': 'start', 'task': unit['id'], 'at': time.monotonic(),
                    'uid': self.config['actor_uid'], 'device': os.environ.get('NAVIGATION_GPU_UUID')})
        if unit.get('spawn_child'):
            self.child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])
            Path(self.config['child_pid_file']).write_text(str(self.child.pid))
        time.sleep(unit.get('delay', .05))
        self.event({'kind': 'end', 'task': unit['id'], 'at': time.monotonic()})
        return {'outcome': 'completed', 'evaluations': [{'episode_id': unit['id'],
                    'candidate_id': self.config['candidate_id'], 'model': self.config['model'],
                    'valid': True, 'success': True}], 'usage': [],
                'artifacts': {'actor_uid': self.config['actor_uid'], 'episode': str(episode),
                              'model': self.config['model']}, 'release': {}}

    def close(self):
        if self.child:
            self.child.terminate()
            self.child.wait(timeout=3)
        return {'fixture_released': True}


def factory(config):
    return Fixture(config)
