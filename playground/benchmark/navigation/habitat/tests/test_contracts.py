import gzip
import json
import hashlib
from pathlib import Path
import sys
import tempfile
import unittest
from types import SimpleNamespace
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend import EpisodeBridge, BridgeError, serve
import threading
import socket
import time
from manifest import compile_source, public_goal, scene_key, select_units, write_private
from evaluator import aggregate
from freeze import validate_freeze


class Env:
    current_episode = SimpleNamespace(episode_id='1', scene_id='mp3d/a/a.glb')
    episode_over = False
    def __init__(self): self.actions = []; self.closed = False
    def reset(self): return {'rgb': 'rgb', 'depth': 'depth', 'oracle': 'SECRET', 'gps': [1, 2]}
    def step(self, action): self.actions.append(action); return self.reset()
    def get_metrics(self): return dict(success=0, spl=0, distance_to_goal=3, ndtw=.5, path_length=1)
    def close(self): self.closed = True


def contract():
    return dict(suite='r2r_ce', unit_id='u', episode_id='1', scene_id='mp3d/a/a.glb', protocol_sha256='sha',
                actions=['STOP', 'MOVE_FORWARD', 'TURN_LEFT', 'TURN_RIGHT'], max_steps=3, wall_seconds=600, observation_keys=['rgb', 'depth'])


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.env = Env(); self.now = 0; self.events = []
        self.bridge = EpisodeBridge(self.env, contract(), lambda k, v: v, self.events.append, lambda: self.now)
    def test_no_oracle_and_no_true_pose(self):
        with self.assertRaisesRegex(BridgeError, 'NOT_ADMITTED'): self.bridge.request('observe', {})
        self.bridge.admit(); obs = self.bridge.request('observe', {})
        self.assertEqual(set(obs['frames']), {'rgb', 'depth'}); self.assertIsNone(obs['pose'])
        self.assertNotIn('SECRET', json.dumps(obs))
    def test_macro_budget_and_duplicate_do_not_move_twice(self):
        self.bridge.admit(); args = dict(invocation_id='a', action='MOVE_FORWARD', repeat=10)
        out = self.bridge.request('act', args)
        self.assertEqual(out['executed_primitives'], 3); self.assertEqual(out['terminal'], 'step_limit')
        self.assertEqual(self.bridge.request('act', args), out); self.assertEqual(len(self.env.actions), 3)
        with self.assertRaisesRegex(BridgeError, 'CONFLICT'): self.bridge.request('act', {**args, 'repeat': 2})
    def test_elapsed_time_cannot_reset(self):
        self.bridge.admit(); self.now = 600
        with self.assertRaisesRegex(BridgeError, 'TERMINAL'): self.bridge.request('act', dict(invocation_id='x', action='STOP'))
        self.assertFalse(self.env.actions); self.assertEqual(self.bridge.finish()['status'], 'timeout')
        self.assertTrue(self.env.closed)
    def test_stop_counts_and_release_is_idempotent(self):
        self.bridge.admit(); self.bridge.request('act', dict(invocation_id='stop', action='STOP'))
        self.assertEqual(self.bridge.steps, 1)
        a = self.bridge.finish(); self.assertEqual(a, self.bridge.finish()); self.assertTrue(a['released'])
    def test_backend_exception_never_replays(self):
        def fail(action): self.env.actions.append(action); raise RuntimeError('private target')
        self.env.step = fail; self.bridge.admit(); args = dict(invocation_id='bad', action='MOVE_FORWARD')
        with self.assertRaisesRegex(BridgeError, '^BACKEND_ACTION_FAILED$'): self.bridge.request('act', args)
        self.assertEqual(self.bridge.request('act', args)['status'], 'indeterminate_do_not_replay')
        self.assertEqual(len(self.env.actions), 1)
    def test_late_stop_cannot_win_and_metric_failure_still_releases(self):
        self.bridge.admit()
        def slow(action): self.now = 601; return self.env.reset()
        self.env.step = slow
        out = self.bridge.request('act', dict(invocation_id='late', action='STOP'))
        self.assertEqual(out['terminal'], 'timeout')
        def broken(): raise RuntimeError('bad metric')
        self.env.get_metrics = broken
        r = self.bridge.finish(); self.assertTrue(r['released']); self.assertIsNone(r['metrics'])
    def test_socket_actions_run_on_simulator_owner_thread(self):
        owner = threading.get_ident(); failures = []
        def action(action):
            self.assertEqual(threading.get_ident(), owner)
            self.env.actions.append(action)
            return self.env.reset()
        self.env.step = action
        with tempfile.TemporaryDirectory() as directory:
            public = str(Path(directory)/'body.sock'); admin = str(Path(directory)/'admin.sock')
            def rpc(path, method, params=None):
                with socket.socket(socket.AF_UNIX) as client:
                    client.settimeout(3); client.connect(path)
                    client.sendall((json.dumps(dict(id='x',method=method,params=params or {}))+'\n').encode())
                    response = json.loads(client.makefile('rb').readline())
                    if 'error' in response: raise AssertionError(response['error'])
                    return response['result']
            def caller():
                try:
                    deadline = time.monotonic()+3
                    while not Path(admin).exists() and time.monotonic()<deadline: time.sleep(.01)
                    rpc(admin,'admit'); rpc(public,'act',dict(action='TURN_LEFT',invocation_id='t'))
                    rpc(admin,'finish')
                except Exception as e: failures.append(e)
            thread = threading.Thread(target=caller);thread.start()
            serve(self.bridge,public,admin,4);thread.join(4)
        self.assertFalse(failures);self.assertEqual(self.env.actions,['TURN_LEFT']);self.assertTrue(self.env.closed)
    def test_identity_mismatch_closes_env(self):
        c = contract(); c['episode_id'] = 'wrong'
        with self.assertRaisesRegex(BridgeError, 'IDENTITY'): EpisodeBridge(self.env, c, None, self.events.append)
        self.assertTrue(self.env.closed)


class ManifestTests(unittest.TestCase):
    def test_private_write_is_immutable_and_restricts_permissions(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)/'private.json'; write_private(p, {'secret_fixture': 1})
            self.assertEqual(p.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError): write_private(p, {})
    def test_source_projection_hash_and_scene_alias(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)/'train.json.gz'
            e = dict(episode_id=1, scene_id='mp3d/a/a.glb', start_position=[0, 0, 0], start_rotation=[0, 0, 0, 1],
                     instruction=dict(instruction_text='Turn left.  '), goals=[dict(position=[9, 9, 9])], reference_path=[[0, 0, 0]])
            raw = gzip.compress(json.dumps(dict(episodes=[e])).encode()); p.write_bytes(raw)
            spec = dict(suite='r2r_ce', split='train', path=str(p), sha256=hashlib.sha256(raw).hexdigest())
            row = compile_source(spec)[0]
            self.assertEqual(public_goal(row), dict(kind='instruction', text='Turn left.  '))
            with self.assertRaisesRegex(ValueError, 'HASH'): compile_source({**spec, 'sha256': 'wrong'})
        self.assertEqual(scene_key('hm3d/train/0001-foo/foo.basis.glb'), scene_key('hm3d_v0.2/val/foo/foo.basis.glb'))
    def test_objectnav_category_scopes_reused_episode_ids(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)/'train.json'
            episodes = [dict(episode_id='0', scene_id='hm3d/a/a.basis.glb', start_position=[0,0,0], start_rotation=[0,0,0,1], object_category=c) for c in ['chair','plant']]
            p.write_text(json.dumps(dict(episodes=episodes, goals_by_category={f'a.basis.glb_{c}':[dict(position=[1,0,0])] for c in ['chair','plant']})))
            rows = compile_source(dict(suite='hm3d_objectnav',split='train',path=str(p),sha256=hashlib.sha256(p.read_bytes()).hexdigest()))
            self.assertNotEqual(rows[0]['unit_id'], rows[1]['unit_id'])
            self.assertEqual(rows[1]['source']['episode_index'],1)
    def test_cross_suite_holdout_and_retained_denominator(self):
        rows = [dict(unit_id=f'{s}-{i}', suite=s, scene=f'hm3d:{i}', stratum='seen', subgoal_count=10 if s == 'goat_bench' else 1) for s in ['goat_bench', 'hm3d_ovon'] for i in range(40)]
        quotas = {s: {c: {'seen': 2} for c in ['dev', 'selection', 'holdout']} for s in ['goat_bench', 'hm3d_ovon']}
        m = select_units(rows, quotas); self.assertEqual(m, select_units(list(reversed(rows)), quotas))
        hold = {r['scene'] for r in m['units'] if r['cohort'] == 'holdout'}
        dev = {r['scene'] for r in m['units'] if r['cohort'] != 'holdout'}
        self.assertFalse(hold & dev); self.assertEqual(m['planned'], 12); self.assertEqual(m['subgoals_planned'], 66)
        with self.assertRaisesRegex(ValueError, 'INSUFFICIENT'): select_units(rows[:1], quotas)
    def test_freeze_rejects_unadmitted_or_reduced_pool(self):
        errors = validate_freeze({'units': []}, {'suites': [dict(suite_slug='r2r_ce',dev=16,selection=8,holdout=16,wall_seconds=600)]}, {})
        self.assertIn('GATE_NOT_PASSED:official_protocol_parity',errors)
        self.assertIn('PLANNED_COUNT_MISMATCH:r2r_ce:holdout',errors)
    def test_evaluator_retains_notrun_and_infra(self):
        units = [dict(unit_id=str(i), suite='r2r_ce') for i in range(3)]
        receipts = [dict(unit_id='0', suite='r2r_ce', admitted=False, status='infra_failure'),
                    dict(unit_id='1', suite='r2r_ce', admitted=True, status='stopped', metrics=dict(success=1, spl=.7, distance_to_goal=1, ndtw=.8, path_length=5))]
        report = aggregate(units, receipts)
        self.assertEqual(report['planned'], 3); self.assertEqual(report['measured'], 1)
        self.assertEqual(report['verified_successes_over_planned'], 1/3)
        self.assertIsNone(report['rows'][0]['goalSuccess']); self.assertEqual(report['rows'][2]['status'], 'not-run')
        with self.assertRaisesRegex(ValueError, 'DUPLICATE'): aggregate(units, receipts + receipts[:1])


if __name__ == '__main__': unittest.main()
