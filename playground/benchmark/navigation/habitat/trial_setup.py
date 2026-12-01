"""Prepare one isolated native trial in a scheduled worker, never on the host."""
import json
import os
from pathlib import Path
import shutil
import sys

from baseline_batch import verify_trial_config, verify_deployment, file_sha
from sim_env import camera_intrinsics


def prepare(config_path, destination, *, verified_inputs=None):
    if not os.environ.get('NAVIGATION_SCHEDULER_JOB_ID'):
        raise ValueError('SCHEDULED_WORKER_REQUIRED')
    trial, candidate, prompt, unit, env = verified_inputs or verify_trial_config(config_path)
    if verified_inputs is None:
        verify_deployment(candidate, os.environ)
    # Reuse the measured public runtime/native-addon closure; this module never
    # invokes the integrated admission's hard-coded episode/prompt/model loop.
    sys.path.insert(0, os.environ['INTEGRATED_SOURCE'])
    from setup_instance import unpack, build, copy_executable
    root = Path(destination)
    if len(str(root / 'jail-trial/bridge/memory.sock').encode()) >= 108:
        raise ValueError('USE_SHORT_PRIVATE_WORKER_OUTPUT_FOR_UNIX_SOCKETS')
    root.mkdir(mode=0o700, parents=True, exist_ok=False)
    # Separate UIDs also prevent signals between concurrent authoring actors.
    uid = trial['actor_uid']
    jail = build(root / 'jail-trial', os.environ['PUBLIC_NODE'], uid=uid)
    (jail / 'public').mkdir(mode=0o755)
    os.chmod(jail / 'public', 0o755)
    source = jail / 'public/source'
    prepared_source = Path(os.environ['INTEGRATED_SOURCE']) / 'source'
    if trial.get('schema') == 'self-evolution.habitat-trial.v2' and (prepared_source / 'node_modules').is_dir():
        shutil.copytree(prepared_source, source, symlinks=True)
    else:
        unpack(os.environ['PUBLIC_RUNTIME_TAR'], source)
        unpack(os.environ['PUBLIC_OVERLAY_TAR'], source)
    for addon in source.rglob('*.node'):
        if any(x in str(addon) for x in ('musl', 'linux-arm', 'darwin', 'win32')):
            continue
        if addon.read_bytes()[:4] == b'\x7fELF':
            copy_executable(jail, addon, '/public/source/' + str(addon.relative_to(source)))
    nav = source / 'playground/benchmark/navigation'
    shutil.copytree(Path(os.environ['INTEGRATED_SOURCE']) / 'source/playground/benchmark/navigation', nav, dirs_exist_ok=True)
    for path in (jail / 'public').rglob('*'):
        if not path.is_symlink():
            os.chmod(path, 0o755 if path.is_dir() or path.stat().st_mode & 0o111 else 0o644)
    for name, mode in [('bridge', 0o750), ('profile', 0o755), ('public/candidate', 0o755)]:
        path = jail / name
        path.mkdir(mode=mode)
        os.chmod(path, mode)
    os.chown(jail / 'bridge', 0, uid)
    if trial.get('candidate_manifest'):
        from tools.self_evolution.candidate import install
        install(trial['binding']['artifact'], jail / 'public/candidate', trial['candidate_manifest'])
    prompt_copy = jail / 'public/candidate/instructions.md'
    shutil.copyfile(prompt['path'], prompt_copy)
    os.chmod(prompt_copy, 0o444)
    if file_sha(prompt_copy) != prompt['sha256']:
        raise ValueError('PROMPT_COPY_CHANGED')
    key = root / 'observation-key'
    key.write_bytes(os.urandom(32)); key.chmod(0o600)
    p = json.loads(Path(env['protocol_path']).read_text())
    prepared = json.loads(Path(env['unit_path']).read_text())
    sensors = p['sensors'].copy()
    if 'depth' not in sensors:
        if env.get('depth_policy') != 'aligned_rgbd_extension_v1':
            raise ValueError('EXPLICIT_DEPTH_POLICY_REQUIRED')
        sensors['depth'] = p['proposed_depth_extension']
    rgb, depth = sensors['rgb'], sensors['depth']
    ep = prepared['episode']
    seconds = trial['wall_seconds']
    contract = dict(unit_id=unit['unit_id'], suite=unit['suite'], episode_id=ep['episode_id'], scene_id=ep['scene_id'],
                    protocol_sha256=env['protocol_file_sha256'], max_steps=p['max_primitive_steps'],
                    wall_seconds=seconds, actions=p['actions'], observation_keys=['rgb', 'depth'],
                    depth={'normalized': depth['normalize_depth'], 'min_m': depth['min_depth_m'], 'max_m': depth['max_depth_m']},
                    intrinsics=camera_intrinsics(rgb), depth_intrinsics=camera_intrinsics(depth), rgb_depth_registered=True)
    if trial.get('schema') == 'self-evolution.habitat-trial.v2':
        contract['input_acquisition'] = 'same-state-renderer-recovery-v2'
        contract['observation_export_dir'] = str(root / 'observation-frames')
    if trial.get('integration_smoke'):
        contract['max_motion_actions'] = trial['integration_smoke']['max_actions']
    contract['action_feedback_version'] = 'estimated-net-v1'
    contract['motion_scales'] = {k: p['motion'][k] for k in ('forward_step_m', 'turn_degrees', 'look_degrees')}
    if unit['suite'] not in {'r2r_ce', 'rxr_ce'}:
        contract['public_goal_sensor'] = True
    if unit['suite'] == 'mp3d_eqa':
        contract['answer_vocabulary_size'] = len(prepared['answer_vocab'])
    env = {**env, 'private_output': str(root / 'body-private')}
    body = dict(env_factory=trial['runtime']['env_factory'], env=env, config_path=env['protocol_path'], contract=contract,
                private_trace=str(root / 'body-trace.private.jsonl'), public_socket=str(jail / 'bridge/body.sock'),
                admin_socket=str(root / 'admin.sock'), hard_wall_seconds=seconds + trial['startup_seconds'] + trial['cleanup_seconds'],
                actor_gid=uid, pose_estimator='estimated_rgbd_orb_pnp_v1', attestation_key=str(key))
    memory = dict(model=trial['model'], instance_id=trial['trial_id'], unit_id=unit['unit_id'],
                  state_dir=str(root / 'memory-private'), attestation_key=str(key), socket=str(jail / 'bridge/memory.sock'),
                  actor_gid=uid, wall_seconds=body['hard_wall_seconds'],
                  max_observations=trial['memory_max_observations'])
    goal = ({'kind': 'instruction', 'text': ep['instruction']['instruction_text']}
            if unit['suite'] in {'r2r_ce', 'rxr_ce'} else None)
    if trial.get('public_instruction'):
        goal = {'kind': 'instruction', 'text': trial['public_instruction']}
    setup = dict(jail=str(jail), unit_id=unit['unit_id'], uid=uid, guard=str(Path(os.environ['INTEGRATED_SOURCE']) / 'jail_guard.py'),
                 actions=p['actions'], initial_goal=goal, prompt_path=str(prompt_copy), prompt_sha256=prompt['sha256'])
    for name, data in [('body-config.json', body), ('memory-config.json', memory), ('setup.json', setup)]:
        path = root / name
        with path.open('x') as stream:
            json.dump(data, stream); stream.write('\n')
        path.chmod(0o600)
    return {'prepared': True, 'scored': trial['scored'], 'trial_id': trial['trial_id']}


if __name__ == '__main__':
    os.umask(0o077)
    if len(sys.argv) == 3 and sys.argv[1] == '--verify':
        _, candidate, _, _, _ = verify_trial_config(sys.argv[2])
        verify_deployment(candidate, os.environ)
        print('{"verified":true}')
    else:
        print(json.dumps(prepare(*sys.argv[1:])))
