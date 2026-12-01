"""Trusted Habitat-Lab bridge. Run only inside a bounded md-ak worker.

The actor connects to a public Unix socket, never to the private task/config,
admin socket, simulator filesystem, or metrics. Deployment must enforce mounts /
UID separation. This module does not pretend a shared-UID process is a sandbox.
"""
from __future__ import annotations
import argparse
import base64
import hashlib
import importlib
import io
import json
import os
from pathlib import Path
import socketserver
import queue
from concurrent.futures import Future
import threading
import time

ACTIONS = {'STOP', 'MOVE_FORWARD', 'TURN_LEFT', 'TURN_RIGHT', 'LOOK_UP', 'LOOK_DOWN', 'SUBTASK_STOP', 'ANSWER'}


def public_goal_projection(goal):
    """Project only the declared current goal; never forward arbitrary env data."""
    kind = goal.get('kind')
    keys = {'object': ('category',), 'instruction': ('text',), 'description': ('text',),
            'question': ('text', 'answer_options', 'answer_vocabulary_size', 'answer_vocabulary_sha256',
                         'answer_action', 'answer_id_semantics'), 'image': ('image',), 'complete': ()}
    if kind not in keys:
        raise BridgeError('PUBLIC_GOAL_KIND_INVALID')
    out = {'kind': kind}
    for key in keys[kind]:
        if key in goal:
            out[key] = goal[key]
    for key in ('subgoal_index', 'subgoal_count'):
        if key in goal:
            if type(goal[key]) is not int or goal[key] < 0:
                raise BridgeError('PUBLIC_SUBGOAL_INVALID')
            out[key] = goal[key]
    if kind == 'image':
        image = goal['image']
        if image.get('media_type') != 'image/png' or image.get('encoding') != 'rgb8':
            raise BridgeError('PUBLIC_GOAL_IMAGE_INVALID')
        out['image'] = {k: image[k] for k in ('media_type', 'encoding', 'width', 'height', 'data_base64')}
    if kind == 'question' and 'answer_options' in out:
        out['answer_options'] = [{'answer_id': r['answer_id'], 'text': r['text']} for r in out['answer_options']]
    return out


class BridgeError(Exception):
    pass


class EpisodeBridge:
    def __init__(self, env, contract, encode, record, clock=time.monotonic, *, pose_estimator=None, attestation_key=None):
        self.env, self.contract, self.encode, self.record, self.clock = env, contract, encode, record, clock
        if contract['suite'] not in {'r2r_ce', 'rxr_ce', 'hm3d_objectnav', 'hm3d_ovon', 'goat_bench', 'mp3d_eqa'}:
            raise BridgeError('SUITE_BRIDGE_NOT_ADMITTED')
        terminal_action = 'ANSWER' if contract['suite'] == 'mp3d_eqa' else 'STOP'
        if not set(contract['actions']) <= ACTIONS or terminal_action not in contract['actions']:
            raise BridgeError('INVALID_ACTION_CONTRACT')
        if contract['max_steps'] <= 0 or not 0 < contract['wall_seconds'] <= (1800 if contract['suite'] == 'goat_bench' else 600):
            raise BridgeError('INVALID_BUDGET')
        if not {'rgb', 'depth'} <= set(contract['observation_keys']):
            raise BridgeError('RGBD_REQUIRED')
        if not set(contract['observation_keys']) <= {'rgb', 'depth'}:
            # New public sensors require an explicit implementation/review.
            raise BridgeError('UNIMPLEMENTED_PUBLIC_SENSOR')
        self.lock = threading.RLock()
        self.admitted_at = None
        self.steps = 0
        self.sequence = 0
        self.terminal = None
        self.released = False
        self.cache = {}
        self.pose_estimator = pose_estimator
        self.attestation_key = attestation_key
        self.pose = None
        if pose_estimator is not None and (not contract.get('rgb_depth_registered') or
                not contract.get('intrinsics') or not contract.get('depth_intrinsics')):
            raise BridgeError('RGBD_ESTIMATOR_CALIBRATION_REQUIRED')
        reset_started = time.monotonic()
        self.last_observation = env.reset()
        from input_recovery import acquire_current
        try:
            self.last_observation = acquire_current(env,self.last_observation,contract,record,0,'STARTUP')
        except BaseException:
            env.close()
            raise
        self.reset_elapsed_seconds = time.monotonic() - reset_started
        current = env.current_episode
        if str(current.episode_id) != str(contract['episode_id']) or current.scene_id != contract['scene_id']:
            env.close()
            raise BridgeError('ENV_EPISODE_IDENTITY_MISMATCH')
        self.capture_pose()
        self.record({'event': 'ready', 'unit_id': contract['unit_id'], 'protocol_sha256': contract['protocol_sha256']})

    def capture_pose(self):
        self.capture_timestamp = self.clock()
        if self.pose_estimator is None:
            return
        # The estimator receives ONLY onboard pixels and camera calibration.
        # Neither action commands nor simulator state enter its interface.
        import numpy as np
        depth = np.asarray(self.last_observation['depth']).squeeze().astype(np.float32)
        calibration = self.contract['depth']
        if calibration['normalized']:
            depth = depth * (calibration['max_m'] - calibration['min_m']) + calibration['min_m']
        self.pose = self.pose_estimator.update(
            self.last_observation['rgb'][..., :3], depth, self.contract['intrinsics'],
            depth_intrinsics=self.contract['depth_intrinsics'],
            observation_id=str(self.sequence), timestamp_seconds=self.capture_timestamp)
        self.record({'event': 'estimated_pose', 'observation_sequence': self.sequence,
                     'pose': self.pose, 'timestamp_seconds': self.capture_timestamp})

    def admit(self):
        with self.lock:
            if self.admitted_at is not None:
                raise BridgeError('ALREADY_ADMITTED')
            if self.released:
                raise BridgeError('RELEASED')
            self.admitted_at = self.clock()
            self.record({'event': 'admitted', 'unit_id': self.contract['unit_id']})
            return self.status()

    def check_budget(self):
        if self.admitted_at is None:
            raise BridgeError('NOT_ADMITTED')
        if self.terminal is None and self.clock() - self.admitted_at >= self.contract['wall_seconds']:
            self.terminal = 'timeout'
            self.record({'event': 'terminal', 'status': self.terminal})

    def status(self):
        return {'unit_id': self.contract['unit_id'], 'observation_sequence': self.sequence,
                'primitive_steps': self.steps, 'max_primitive_steps': self.contract['max_steps'],
                'elapsed_seconds': 0 if self.admitted_at is None else max(0, self.clock() - self.admitted_at),
                'terminal': self.terminal, 'released': self.released}

    def observation(self):
        # Explicit projection: no goals, world pose, semantic labels, oracle,
        # navigability, success, distance-to-target, or arbitrary env fields.
        frames = {key: self.encode(key, self.last_observation[key]) for key in self.contract['observation_keys']}
        result = {**self.status(), 'frames': frames, 'pose': self.pose,
                  'timestamp_seconds': self.capture_timestamp,
                  'pose_source': self.pose.get('source') if self.pose else 'unavailable_requires_admitted_rgbd_estimator'}
        for key in ('intrinsics', 'depth_intrinsics', 'rgb_depth_registered'):
            if key in self.contract:
                result[key] = self.contract[key]
        if self.contract.get('public_goal_sensor'):
            result['public_goal'] = public_goal_projection(self.env.public_goal())
        if self.attestation_key is not None:
            from attestation import sign
            result['observation_hmac'] = sign(result, self.attestation_key)
        return result

    def request(self, method, params):
        with self.lock:
            if self.released:
                raise BridgeError('RELEASED')
            self.check_budget()
            if method == 'status':
                return self.status()
            if method == 'observe':
                if self.terminal:
                    raise BridgeError('EPISODE_TERMINAL')
                return self.observation()
            if method not in ('act', 'answer'):
                raise BridgeError('METHOD_NOT_ALLOWED')
            invocation = params.get('invocation_id')
            action, repeat = params.get('action'), params.get('repeat', 1)
            answer_id = None
            if method == 'answer':
                action, repeat, answer_id = 'ANSWER', 1, params.get('answer_id')
                if self.contract['suite'] != 'mp3d_eqa' or type(answer_id) is not int or not 0 <= answer_id < self.contract['answer_vocabulary_size']:
                    raise BridgeError('INVALID_ANSWER_ID')
            elif action == 'ANSWER':
                raise BridgeError('ANSWER_TOOL_REQUIRED')
            if not isinstance(invocation, str) or not 1 <= len(invocation) <= 128:
                raise BridgeError('INVOCATION_ID_REQUIRED')
            identity = (action, repeat, answer_id)
            if invocation in self.cache:
                prior, response = self.cache[invocation]
                if identity != prior:
                    raise BridgeError('INVOCATION_CONFLICT')
                return response
            if self.terminal:
                raise BridgeError('EPISODE_TERMINAL')
            if action not in self.contract['actions'] or type(repeat) is not int or not 1 <= repeat <= 20:
                raise BridgeError('INVALID_ACTION')
            if action == 'STOP' and repeat != 1:
                raise BridgeError('STOP_REPEAT_INVALID')
            if action == 'SUBTASK_STOP' and (self.contract['suite'] != 'goat_bench' or repeat != 1):
                raise BridgeError('SUBTASK_STOP_REPEAT_INVALID')
            performed = 0
            # Reserve an ID before actuation: failed/lost invocations cannot replay.
            self.cache[invocation] = (identity, {'invocation_id': invocation, 'status': 'indeterminate_do_not_replay'})
            try:
                for _ in range(repeat):
                    self.check_budget()
                    if self.terminal:
                        break
                    if action == 'STOP':
                        # STOP is a lifecycle operation; no getter, encoder or pose update.
                        self.env.step(action='STOP')
                        self.steps += 1
                        performed += 1
                        self.terminal = 'stopped'
                        self.record({'event':'primitive','invocation_id':invocation,'action':action,
                                     'primitive_step':self.steps,'observation_sequence':self.sequence,
                                     'observation_reacquired':False})
                        break
                    self.last_observation = (self.env.step(action=action, answer_id=answer_id)
                                             if action == 'ANSWER' else self.env.step(action=action))
                    self.steps += 1
                    self.sequence += 1
                    from input_recovery import acquire_current
                    try:
                        self.last_observation = acquire_current(self.env,self.last_observation,self.contract,self.record,self.sequence,action)
                    except BaseException:
                        self.finish('input_acquisition_unrecoverable')
                        raise
                    performed += 1
                    # Capture an owned digest before pose/odometry processing.
                    try:
                        from frame_boundary import frame_boundary
                        self.record(frame_boundary(self.last_observation, self.sequence, 'before_capture_pose'))
                    except Exception as boundary_error:
                        self.record({'event': 'private_frame_boundary_error',
                                     'observation_sequence': self.sequence,
                                     'error_type': type(boundary_error).__name__})
                    self.capture_pose()
                    # Private read-only diagnostic: no actor fields or additional action.
                    try:
                        from step_telemetry import step_snapshot
                        diagnostic = step_snapshot(self.env, self.last_observation, self.sequence, action)
                    except Exception as exc:
                        diagnostic = {'event': 'private_step_telemetry_error', 'observation_sequence': self.sequence,
                                      'error_type': type(exc).__name__}
                    self.record(diagnostic)
                    self.record({'event': 'primitive', 'invocation_id': invocation, 'action': action,
                                 'primitive_step': self.steps, 'observation_sequence': self.sequence,
                                 'elapsed_seconds': self.clock() - self.admitted_at})
                    if self.clock() - self.admitted_at >= self.contract['wall_seconds']:
                        self.terminal = 'timeout'
                    elif action == 'STOP':
                        self.terminal = 'stopped'
                    elif action == 'ANSWER':
                        self.terminal = 'answered'
                    elif self.env.episode_over:
                        self.terminal = 'environment_terminal'
                    elif self.steps >= self.contract['max_steps']:
                        self.terminal = 'step_limit'
                    self.check_budget()
                    if self.terminal:
                        break
            except Exception:
                self.terminal = self.terminal or 'backend_error'
                self.record({'event': 'terminal', 'status': self.terminal, 'invocation_id': invocation})
                raise BridgeError('BACKEND_ACTION_FAILED') from None
            if action == 'STOP':
                response = {**self.status(), 'invocation_id':invocation, 'executed_primitives':performed,
                            'observation_reacquired':False}
            else:
                response = {**self.observation(), 'invocation_id': invocation, 'executed_primitives': performed}
            self.cache[invocation] = (identity, response)
            return response

    def finish(self, reason='cancelled'):
        with self.lock:
            if self.released:
                return self.receipt
            if self.admitted_at is not None:
                self.check_budget()
            self.terminal = self.terminal or reason
            metric_error = None
            try:
                metrics = self.env.get_metrics() if self.admitted_at is not None else None
            except Exception:
                metrics = None
                metric_error = 'OFFICIAL_METRIC_READ_FAILED'
            self.receipt = {'unit_id': self.contract['unit_id'], 'suite': self.contract['suite'],
                            'admitted': self.admitted_at is not None, 'status': self.terminal,
                            'metrics': metrics, 'metric_error': metric_error, 'primitive_steps': self.steps,
                            'protocol_sha256': self.contract['protocol_sha256'], 'released': False}
            try:
                self.env.close()
                self.released = True
                self.receipt['released'] = True
            finally:
                self.record({'event': 'final', **self.receipt})
            return self.receipt


def png_encoder(contract):
    # Imports only in scheduled runtime, never during host-side component tests.
    import numpy as np
    from PIL import Image

    def encode(key, data):
        if key == 'rgb':
            array = np.asarray(data)[..., :3]
            if array.dtype != np.uint8:
                raise BridgeError('RGB_DTYPE_MISMATCH')
            metadata = {'encoding': 'rgb8'}
        else:
            depth = np.asarray(data).squeeze().astype(np.float32)
            if depth.ndim != 2 or not np.isfinite(depth).all():
                raise BridgeError('INVALID_DEPTH')
            calibration = contract['depth']
            if calibration['normalized']:
                depth = depth * (calibration['max_m'] - calibration['min_m']) + calibration['min_m']
            if np.any(depth < 0) or np.any(depth > 65.535):
                raise BridgeError('DEPTH_RANGE_UNSUPPORTED')
            array = np.rint(depth * 1000).astype(np.uint16)
            metadata = {'encoding': 'depth_mm_u16', 'meters_per_unit': .001}
        buffer = io.BytesIO()
        Image.fromarray(array).save(buffer, format='PNG')
        return {'media_type': 'image/png', 'data_base64': base64.b64encode(buffer.getvalue()).decode(),
                'width': array.shape[1], 'height': array.shape[0], **metadata}
    return encode


def load_habitat_env(config):
    """Load real official registrations/config. Pinned loader is private worker input.

    env_factory is optional for upstream incompatible Habitat versions. No actor
    controls imports, dataset, scene, config overrides, or episode selection.
    """
    if config.get('env_factory'):
        module, function = config['env_factory'].split(':')
        return getattr(importlib.import_module(module), function)(config)
    for module in config['registration_modules']:
        importlib.import_module(module)
    module, function = config['config_loader'].split(':')
    cfg = getattr(importlib.import_module(module), function)(config['config_path'])
    import habitat
    return habitat.Env(config=cfg)


def serve(bridge, public_socket, admin_socket, hard_wall_seconds, *, actor_gid=None):
    class Server(socketserver.ThreadingUnixStreamServer):
        daemon_threads = True

    requests = queue.Queue(maxsize=32)

    def handler(admin=False):
        class Handler(socketserver.StreamRequestHandler):
            def handle(self):
                self.request.settimeout(30)
                while True:
                    raw = self.rfile.readline(65537)
                    if not raw or len(raw) > 65536:
                        break
                    request = {}
                    try:
                        request = json.loads(raw)
                        method, params = request['method'], request.get('params', {})
                        future = Future()
                        requests.put((admin, method, params, future), timeout=1)
                        result = future.result(timeout=30)
                        response = {'id': request.get('id'), 'result': result}
                    except BridgeError as error:
                        response = {'id': request.get('id'), 'error': str(error)}
                    except Exception:
                        response = {'id': request.get('id'), 'error': 'BACKEND_REQUEST_FAILED'}
                    self.wfile.write((json.dumps(response, allow_nan=False) + '\n').encode())
                    self.wfile.flush()
        return Handler

    paths = [Path(public_socket), Path(admin_socket)]
    servers = []
    try:
        for path, admin in zip(paths, (False, True)):
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            if path.exists():
                raise BridgeError('SOCKET_ALREADY_EXISTS')
            server = Server(str(path), handler(admin))
            if not admin and actor_gid is not None:
                os.chown(path, -1, actor_gid)
                os.chmod(path, 0o660)
            else:
                os.chmod(path, 0o600)
            servers.append(server)
            threading.Thread(target=server.serve_forever, daemon=True).start()
        start = time.monotonic()
        while not bridge.released and time.monotonic() - start < hard_wall_seconds:
            # Habitat's EGL context belongs to the simulator construction thread.
            # Socket threads only enqueue; ALL simulator operations stay here.
            try:
                admin, method, params, future = requests.get(timeout=.1)
            except queue.Empty:
                pass
            else:
                try:
                    if admin:
                        if method == 'admit':
                            result = bridge.admit()
                        elif method == 'finish':
                            result = bridge.finish(params.get('reason', 'cancelled'))
                        else:
                            raise BridgeError('ADMIN_METHOD_NOT_ALLOWED')
                    else:
                        result = bridge.request(method, params)
                    future.set_result(result)
                except Exception as error:
                    future.set_exception(error)
            if bridge.admitted_at is not None and not bridge.released:
                bridge.check_budget()
                if bridge.terminal == 'timeout':
                    bridge.finish('timeout')
        if not bridge.released:
            bridge.finish('worker_wall_limit')
    finally:
        for server in servers:
            server.shutdown()
            server.server_close()
        for path in paths[:len(servers)]:
            path.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--private-config', required=True)
    args = parser.parse_args()
    if os.environ.get('NAVIGATION_SCHEDULER_JOB_ID') is None:
        raise SystemExit('SCHEDULER_JOB_ID_REQUIRED')
    config = json.loads(Path(args.private_config).read_text())
    # Hash the config actually read by Habitat; inherited includes must also be
    # covered by the enclosing sealed source manifest before scored admission.
    if hashlib.sha256(Path(config['config_path']).read_bytes()).hexdigest() != config['contract']['protocol_sha256']:
        raise SystemExit('PROTOCOL_CONFIG_HASH_MISMATCH')
    log = Path(config['private_trace'])
    log.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with open(log, 'x', opener=lambda p, f: os.open(p, f, 0o600)) as output:
        def record(event):
            output.write(json.dumps(event, allow_nan=False) + '\n')
            output.flush()
        env = load_habitat_env(config)
        estimator = None
        if config.get('pose_estimator') == 'estimated_rgbd_orb_pnp_v1':
            from odometry import RGBDLocalOdometry
            estimator = RGBDLocalOdometry()
        elif config.get('pose_estimator') is not None:
            env.close()
            raise BridgeError('UNKNOWN_POSE_ESTIMATOR')
        bridge = EpisodeBridge(env, config['contract'], png_encoder(config['contract']), record,
                               pose_estimator=estimator,
                               attestation_key=Path(config['attestation_key']).read_bytes() if config.get('attestation_key') else None)
        try:
            # Diagnostic-only private snapshot; errors never change sensor admission.
            try:
                from startup_telemetry import snapshot_startup
                snapshot_startup(env, config['contract'],
                                 Path(config['private_trace']).parent / 'startup-telemetry.private.json',
                                 reset_elapsed_seconds=bridge.reset_elapsed_seconds)
            except Exception as telemetry_error:
                record({'event': 'startup_telemetry_error', 'error_type': type(telemetry_error).__name__})
            # Prospective-only first-observation triage. Full readiness is consumed
            # by the existing materializer; this catches new per-instance faults.
            from startup_guard import check_first_observation
            try:
                check_first_observation(bridge.last_observation, config['contract'],
                                        str(Path(config['private_trace']).parent / 'startup-observation'))
            except RuntimeError as startup_error:
                if str(startup_error) == 'OUTER_SENSOR_REVIEW_REQUIRED:UNKNOWN':
                    try:
                        from startup_resample import rejected_startup_sample
                        record(rejected_startup_sample(env, bridge.last_observation, config['contract']))
                    except Exception as diagnostic_error:
                        record({'event': 'private_rejected_startup_resample_error',
                                'error_type': type(diagnostic_error).__name__})
                # Original failure is preserved; diagnostic cannot enable admission.
                raise
            serve(bridge, config['public_socket'], config['admin_socket'], min(config['hard_wall_seconds'], 2100),
                  actor_gid=config.get('actor_gid'))
        finally:
            if not bridge.released:
                bridge.finish('worker_exit')


if __name__ == '__main__':
    main()
