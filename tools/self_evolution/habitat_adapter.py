"""Real Habitat/DSH adapter for fresh v2 budgets; never imports historical scores.

The actor receives the candidate prompt and public instruction only. Existing
Habitat runtime files supply isolated scene/sensor setup and private measurements.
An independent command projects those measurements after native release. Smoke
exports genuine memory-ingested camera PNGs and wire/tool/action receipts.
"""
from __future__ import annotations
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import uuid

REPO = Path(__file__).resolve().parents[2]
HABITAT = REPO / 'playground/benchmark/navigation/habitat'
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))
from tools.self_evolution.native_adapter import NativeAdapter
from tools.self_evolution.worker import _atomic_json, failure


def file_sha(path):
    value = hashlib.sha256()
    with Path(path).open('rb') as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            value.update(chunk)
    return value.hexdigest()


def binding(path):
    return {'path': str(Path(path).resolve()), 'sha256': file_sha(path)}


def read_bound(ref):
    if file_sha(ref['path']) != ref['sha256']:
        raise ValueError('FROZEN_INPUT_CHANGED')
    return json.loads(Path(ref['path']).read_text())


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def lines(path):
    return [json.loads(line) for line in Path(path).read_text().splitlines() if line.strip()] if Path(path).is_file() else []


def verify_trial(path):
    trial = json.loads(Path(path).read_text())
    if trial.get('schema') != 'self-evolution.habitat-trial.v2' or trial.get('configuration_sha256') != digest({k: v for k, v in trial.items() if k != 'configuration_sha256'}):
        raise ValueError('V2_CONFIGURATION_CHANGED')
    for ref in trial['frozen_files']:
        if file_sha(ref['path']) != ref['sha256']:
            raise ValueError('V2_FROZEN_FILE_CHANGED')
    env = read_bound(trial['runtime']['env_config'])
    prepared = json.loads(Path(env['unit_path']).read_text())
    if prepared['suite'] != trial['suite']:
        raise ValueError('V2_SUITE_MISMATCH')
    return trial, {}, trial['prompt'], {'unit_id': trial['unit_id'], 'suite': trial['suite']}, env


def prepare_trial(config_path, destination):
    verified = verify_trial(config_path)
    sys.path.insert(0, str(HABITAT))
    from trial_setup import prepare
    return prepare(config_path, destination, verified_inputs=verified)


class HabitatAdapter(NativeAdapter):
    def __init__(self, config):
        config = dict(config)
        script = str(Path(__file__).resolve())
        config['run_argv'] = [sys.executable, script, 'run', '{unit_file}', '{episode_dir}/trial.private.json', '{episode_dir}']
        config['evaluate_argv'] = [sys.executable, script, 'evaluate', '{episode_dir}/trial.private.json', '{episode_dir}']
        wall = config.get('smoke_wall_seconds', 180) if config.get('split') == 'smoke' else config.get('wall_seconds', 120)
        startup = config.get('startup_seconds', 120); cleanup = config.get('cleanup_seconds', 30)
        for name, value in [('startup_seconds', startup), ('cleanup_seconds', cleanup)]:
            if type(value) is not int or value < 1:raise ValueError(name + ' must be positive integer')
        config.setdefault('timeout_seconds', wall + startup + cleanup + 15)
        config.setdefault('evaluate_timeout_seconds', 30)
        super().__init__(config)
        self.index_ref = binding(config['runtime_index'])
        self.index = read_bound(self.index_ref)
        self.prompt = (self.artifact / config.get('prompt_file', 'prompt.md')).resolve()
        if not self.prompt.is_relative_to(self.artifact) or not self.prompt.is_file():
            raise ValueError('Candidate prompt must be inside artifact')
        self.foundation = None

    def prepare(self):
        # Hash the actual source and runtime inputs before any admitted episode.
        required = ['HABITAT_PYTHON', 'MEMORY_PYTHON', 'PUBLIC_NODE', 'PUBLIC_RUNTIME_TAR', 'PUBLIC_OVERLAY_TAR']
        # Large immutable runtime archives are bound once per batch, not reread
        # for each episode. Trial verification covers mutable source and inputs.
        self.root.mkdir(parents=True, exist_ok=True)
        deployment = [binding(os.environ[key]) for key in required]
        _atomic_json(self.root / 'deployment-bindings.json', deployment)
        sources = []
        integrated = Path(os.environ['INTEGRATED_SOURCE'])
        sources.extend(integrated / name for name in ['setup_instance.py', 'jail_guard.py'])
        sources.extend(p for p in (integrated / 'source/playground/benchmark/navigation').rglob('*')
                       if p.is_file() and p.suffix in {'.py', '.mjs', '.json', '.md'})
        memory = Path(os.environ['MEMORY_SOURCE']) / 'control/memory'
        sources.extend(p for p in memory.rglob('*') if p.is_file() and p.suffix in {'.py', '.json'})
        sources.extend(p for p in HABITAT.parent.rglob('*') if p.is_file() and p.suffix in {'.py', '.mjs', '.json', '.md'})
        sources.extend([Path(__file__), Path(__file__).with_name('habitat_bridge.mjs'),
                        REPO / 'scripts/rsi/native-session.mjs', REPO / 'scripts/arena/dsh-client.mjs',
                        REPO / 'scripts/dsh/web-auth.mjs'])
        memory_source = Path(os.environ['MEMORY_SOURCE']) / 'src/spatial_memory_evaluation'
        sources.extend(p for p in memory_source.rglob('*.py') if p.is_file() and '__pycache__' not in p.parts)
        sources.extend((REPO / 'tools/rsi_infra').glob('*.py'))
        self.foundation = [binding(p) for p in sorted(set(sources))]
        return super().prepare()

    def freeze(self, unit, episode):
        from tools.self_evolution.candidate import manifest
        episode = Path(episode); episode.mkdir(parents=True, exist_ok=True)
        episode_id = unit.get('episode_id', unit.get('id'))
        runtime = self.index['units'][unit.get('source_episode_id', episode_id)]
        if runtime['env_factory'] not in {'sim_env:make_env', 'suite_env:make_env'}:
            raise ValueError('Unsupported Habitat env factory')
        env = read_bound(runtime['env_config'])
        prepared = json.loads(Path(env['unit_path']).read_text())
        protocol = json.loads(Path(env['protocol_path']).read_text())
        refs = [self.index_ref, binding(self.prompt), runtime['env_config']]
        candidate_manifest = manifest(self.artifact)
        refs.extend(binding(self.artifact / name) for name in candidate_manifest['files'])
        for key, path in env.items():
            expected = env.get(key[:-5] + '_sha256') if key.endswith('_path') else None
            if key == 'protocol_path':expected = env['protocol_file_sha256']
            if expected:
                if file_sha(path) != expected:raise ValueError('RUNTIME_INPUT_CHANGED')
                refs.append({'path': path, 'sha256': expected})
        smoke = self.smoke_limits if self.smoke else None
        wall = self.config.get('smoke_wall_seconds', 180) if self.smoke else self.config.get('wall_seconds', 120)
        if type(wall) is not int or not 1 <= wall <= 600:raise ValueError('Invalid wall_seconds')
        trial = {'schema': 'self-evolution.habitat-trial.v2', 'trial_id': uuid.uuid4().hex,
                 'unit_id': episode_id, 'candidate_id': self.config['candidate_id'], 'model': self.config['model'],
                 'suite': prepared['suite'], 'cohort': self.config['split'], 'split': self.config['split'],
                 'attempt': 1, 'scored': not self.smoke, 'wall_seconds': wall,
                 'startup_seconds': self.config.get('startup_seconds', 120), 'cleanup_seconds': self.config.get('cleanup_seconds', 30),
                 'deadline_epoch': self.config.get('deadline_epoch', time.time() + wall + self.config.get('startup_seconds', 120) + self.config.get('cleanup_seconds', 30) + 15),
                 'runtime': runtime, 'prompt': binding(self.prompt),
                 'public_instruction': unit.get('instruction', unit.get('instructions')),
                 'memory_max_observations': protocol['max_primitive_steps'] + 1,
                 'subgoal_count': 1, 'actor_uid': self.config.get('actor_uid', 61001),
                 'integration_smoke': smoke, 'frozen_files': refs + (self.foundation or []),
                 'candidate_manifest': candidate_manifest,
                 'context_policy': self.config.get('context_policy') or candidate_manifest.get('context_policy'),
                 'binding': {'artifact': str(self.artifact), 'candidate_id': self.config['candidate_id'],
                             'model': self.config['model'], 'split': self.config['split'], 'episode_id': episode_id}}
        if self.config.get('model_route'):
            trial['model_route'] = dict(self.config['model_route'])
        trial['configuration_sha256'] = digest(trial)
        _atomic_json(episode / 'trial.private.json', trial)
        return trial

    def run(self, unit, episode_dir):
        self.freeze(unit, episode_dir)
        return super().run(unit, episode_dir)


def factory(config):
    return HabitatAdapter(config)


def renderer_failure(target):
    """Keep the measured sensor failure instead of a generic service-start error."""
    path = Path(target) / 'input-recovery.private.json'
    if not path.is_file():
        return None
    evidence = json.loads(path.read_text())
    if evidence.get('status') != 'UNRECOVERABLE':
        return None
    attempts = evidence.get('attempts', [])
    final = attempts[-1] if attempts else {}
    readback = final.get('readback') or {}
    return {'code': 'SENSOR_REVIEW_REQUIRED' if (final.get('triage') or {}).get('status') == 'UNKNOWN' else 'INPUT_ACQUISITION_INVALID',
            'message': 'Native RGB-D did not pass observation triage; hardware failure is not established.',
            'retryable': False, 'owner': 'outer-controller',
            'action': 'Inspect sensor triage and synchronous readback evidence in an isolated new version.',
            'waiting_external': False,
            'hardware_defect_proven': False, 'gpu_identity': readback.get('gpu_identity'),
            'graphics_context': readback.get('context'), 'sensor_triage': final.get('triage'),
            'observation_sequence': evidence.get('observation_sequence', evidence.get('sequence')),
            'evidence': str(path)}


def input_acquisition_failure(target, receipt, trace):
    """Surface the first recorded acquisition exception, not the later socket EOF."""
    event = next((row for row in trace if row.get('event') == 'input_acquisition_exception'), None)
    source = 'body-trace.private.jsonl'
    if event is None:
        event = (receipt.get('body_receipt') or {}).get('input_acquisition_failure')
        source = 'receipt.private.json'
    if not isinstance(event, dict) or not all(isinstance(event.get(k), str) for k in ('stage', 'error_type', 'message')):
        return None
    detail = {k: event.get(k) for k in ('stage', 'error_type', 'message', 'cancelled',
                                       'observation_sequence', 'action', 'acquisition')}
    cancelled = detail['cancelled'] is True
    return {'code': 'INPUT_ACQUISITION_CANCELLED' if cancelled else 'INPUT_ACQUISITION_EXCEPTION',
            'message': detail['error_type'] + ': ' + detail['message'],
            'retryable': False, 'domain': 'cancellation' if cancelled else 'input_acquisition',
            'hardware_defect_proven': False, 'input_acquisition_failure': detail,
            'observation_sequence': detail['observation_sequence'], 'stage': detail['stage'],
            'error_type': detail['error_type'], 'evidence': str(Path(target) / source)}


def collect_native(trial, live, episode):
    """Copy trusted small files, then derive evidence without judging smoke."""
    live, episode = Path(live), Path(episode)
    target = episode / 'native-evidence'; target.mkdir(parents=True, exist_ok=True)
    names = ['receipt.private.json', 'generation-wire.private.json', 'generation-local-rejections.private.json', 'native-follow.private.json',
             'instance/body-trace.private.jsonl', 'instance/memory-private/gateway-queries.jsonl',
             'instance/memory-private/gateway-ingest.jsonl', 'instance/memory-private/provider_usage.jsonl',
             'instance/memory-private/observations.jsonl']
    for name in names:
        path = live / name
        if path.is_file() and not path.is_symlink():shutil.copyfile(path, target / path.name)
    for name in ['effective-config.json', 'input-recovery.private.json', 'input-initial-rgb.png', 'input-final-rgb.png']:
        path = live / 'instance/body-private' / name
        if path.is_file() and not path.is_symlink():shutil.copyfile(path, target / name)
    for path in live.glob('process-*.private.log'):
        if path.is_file() and not path.is_symlink():shutil.copyfile(path, target / path.name)
    receipt_path = target / 'receipt.private.json'
    receipt = json.loads(receipt_path.read_text()) if receipt_path.exists() else {}
    trace = lines(target / 'body-trace.private.jsonl')
    actions = [row for row in trace if row.get('event') == 'primitive']
    queries = lines(target / 'gateway-queries.jsonl')
    ingests = lines(target / 'gateway-ingest.jsonl')
    wire = receipt.get('wire', [])
    frame_root = live / 'instance/observation-frames'
    if not frame_root.is_dir():frame_root = live / 'instance/memory-private/incoming'
    frames = sorted(frame_root.glob('*-rgb.png'), key=lambda p: int(p.name.split('-')[0]))
    observed = set(h for request in wire for h in request.get('image_sha256s', []))
    frame_refs = []
    for path in frames:
        if path.is_symlink():continue
        destination = target / path.name
        shutil.copyfile(path, destination)
        seq = path.name.split('-')[0]
        frame_refs.append({'id': trial['unit_id'] + ':' + seq, 'path': str(destination), 'frame_id': seq,
                           'sha256': file_sha(destination)})
    snapshot_file = target / 'native-follow.private.json'
    snapshot = json.loads(snapshot_file.read_text()) if snapshot_file.exists() else {}
    from tools.self_evolution.public_depth_evidence import collect_public_depth
    collect_public_depth(trial, live, target, snapshot)
    events = [r.get('event', {}) for r in snapshot.get('records', [])]
    results = {}
    result_receipts = {}
    for event in events:
        if event.get('type') != 'tool/result':continue
        for item in event.get('data', {}).get('message', {}).get('content', []):
            if item.get('type') == 'tool-result':
                results[item.get('toolCallId')] = item
                result_receipts[item.get('toolCallId')] = str(snapshot_file) + ':' + str(event.get('seq'))
    from tools.self_evolution.smoke_provenance import clip_fields, memory_projection
    calls = []
    for event in events:
        if event.get('type') not in {'tool/call', 'tool/ptc-dispatch'}:continue
        data = event.get('data', {}); call_id = data.get('callId')
        result = results.get(call_id)
        call = {'id': call_id or str(event.get('seq')), 'name': data.get('name'),
                'status': 'missing_result' if result is None else 'error' if result.get('isError') else 'returned',
                'receipt_id': str(snapshot_file) + ':' + str(event.get('seq'))}
        # Model observations can be written through a tool instead of final
        # prose. Retain the actual call/readback, not an inferred success or a
        # rewritten description. Match results by call ID; omit image bytes.
        arguments = data.get('arguments')
        if isinstance(arguments, dict):arguments = json.dumps(arguments, ensure_ascii=False)
        if isinstance(arguments, str):
            call.update(arguments=arguments, arguments_truncated=len(arguments) > 2000)
        if result is not None:
            result_text = '\n'.join(item['text'] for item in result.get('content', [])
                                    if isinstance(item, dict) and item.get('type') == 'text'
                                    and isinstance(item.get('text'), str))
            call.update(result_text=result_text, result_text_truncated=len(result_text) > 2000,
                        result_receipt_id=result_receipts[call_id])
        calls.append(clip_fields(call, tuple(call)))
    descriptions = []
    for e in events:
        data = e.get('data', {})
        msg = data.get('message', {})
        for item in msg.get('content', []) if e.get('type') == 'assistant/message' and isinstance(msg, dict) and isinstance(msg.get('content'), list) else []:
            if isinstance(item, dict) and item.get('type') == 'text':descriptions.append(item.get('text', ''))
    memory_results = []
    observation_rows = lines(target / 'observations.jsonl')
    mapped_observations = set()
    for event in events:
        data = event.get('data', {})
        if event.get('type') != 'tool/call':continue
        try:arguments = json.loads(data.get('arguments', '{}'))
        except (TypeError, json.JSONDecodeError):arguments = {}
        query_text = arguments.get('query')
        result = results.get(data.get('callId'), {})
        canonical = {}
        for item in result.get('content', []):
            if item.get('type') == 'text':
                try:
                    value = json.loads(item.get('text', ''))
                    if isinstance(value, dict) and 'snapshot_version' in value:canonical = value
                except json.JSONDecodeError:pass
        if not canonical:continue  # Identify memory by its returned contract, never a tool-name whitelist.
        if isinstance(query_text, str):
            descriptions.append('Actual model ' + str(data.get('name')) + ' query (not a final description): ' + query_text)
        def frame_rows(value):
            if isinstance(value, dict):
                if any(key in value for key in ['image_path', 'frame_id', 'image_frame_id']):yield value
                for child in value.values():yield from frame_rows(child)
            elif isinstance(value, list):
                for child in value:yield from frame_rows(child)
        packet_rows = list(frame_rows(canonical.get('packet', {})))
        frame_times = {}
        for row in packet_rows:
            if row.get('frame_id') and isinstance(row.get('time_seconds'), (int, float)):
                frame_times.setdefault(row['frame_id'], set()).add(row['time_seconds'])
        matches = []
        for row in packet_rows:
            # Atlas result timestamps are inherited from observations.jsonl.
            # Require a unique stored timestamp within packet rounding (1 us); never equate JPEG
            # delivery bytes with source PNG hashes or infer f0 means sequence 0.
            timestamp = row.get('time_seconds')
            if timestamp is None:
                times = frame_times.get(row.get('image_frame_id'), set())
                if len(times) == 1:timestamp = next(iter(times))
            candidates = [o for o in observation_rows if isinstance(timestamp, (int, float))
                          and isinstance(o.get('time_seconds'), (int, float)) and abs(o['time_seconds'] - timestamp) <= 1e-6]
            observation_id = candidates[0].get('observation_id') if len(candidates) == 1 else None
            if observation_id:mapped_observations.add(observation_id)
            matches.append({k: row[k] for k in ['frame_id', 'image_frame_id', 'entity_id', 'detector_labels', 'time_seconds', 'image_path', 'summary'] if k in row} |
                           {'observation_id': observation_id, 'mapping': 'unique_observation_timestamp_within_1us' if observation_id else 'unresolved'})
        memory_results.append({'tool': data.get('name'), 'query': query_text, 'call_id': data.get('callId'),
                               'snapshot_version': canonical.get('snapshot_version'), 'results': matches,
                               'image_delivery': canonical.get('image_delivery', []),
                               'is_error': result.get('isError'), 'source': 'native_tool_call_and_result'})
    _atomic_json(target / 'memory-result-provenance.json', memory_results)
    retrieved = set(h for query in queries for h in query.get('image_sha256s', []))
    seen_retrieved = retrieved & observed
    motion_sequences = {str(a.get('observation_sequence')) for a in actions if a.get('action') not in {'STOP', 'ANSWER', 'SUBTASK_STOP'}}
    after_frames = [f for f in frame_refs if f['frame_id'] in motion_sequences]
    raw = {'observation': {'before': frame_refs[0] if frame_refs else {},
                           'after': after_frames[-1] if after_frames else frame_refs[-1] if len(frame_refs) > 1 else {}},
           'model': {'id': receipt.get('model'), 'session_id': receipt.get('session_id'), 'calls': len(wire),
                     'observed_image_ids': [f['id'] for f in frame_refs if f['sha256'] in observed],
                     'description': '\n'.join(descriptions)},
           'tools': {'calls': calls},
           'action': {'count': sum(a['action'] not in {'STOP', 'ANSWER', 'SUBTASK_STOP'} for a in actions),
                      'receipt_id': str(target / 'body-trace.private.jsonl'), 'status': 'executed' if actions else 'missing',
                      'description': json.dumps(actions)},
           'memory': {'status': 'image_roundtrip' if seen_retrieved else 'missing_image_roundtrip',
                      'receipt_id': str(target / 'gateway-queries.jsonl'), 'model': trial['model'],
                      'stored_observation_ids': [trial['unit_id'] + ':' + str(row['observation_sequence']) for row in ingests if row.get('admitted')],
                      'retrieved_observation_ids': sorted(mapped_observations) if seen_retrieved else [],
                      'provenance': memory_projection(memory_results, events, wire),
                      'description': json.dumps({'native_result_count': len(memory_results), 'source_png_hash_equivalence_claimed': False, 'provenance_file': str(target / 'memory-result-provenance.json')}, ensure_ascii=False)},
           'stop': {'status': receipt.get('body_receipt', {}).get('status'), 'receipt_id': str(receipt_path),
                    'description': json.dumps({'released': receipt.get('released'), 'actions': [a['action'] for a in actions]})}}
    candidate = receipt.get('candidate_manifest') or {}
    raw['runtime'] = {
        'schema': 'self-evolution.native-runtime.v1', 'receipt_id': str(receipt_path),
        **{key: receipt.get(key) for key in ('candidate_id', 'model', 'session_id', 'status', 'admitted',
            'released', 'inputs_unchanged', 'model_binding_verified', 'prompt_wire_verified')},
        'artifact_sha256': candidate.get('sha256'),
        'candidate_modules': [{'id': plugin.get('id'), 'sha256': candidate.get('files', {}).get(plugin.get('entry'))}
                              for plugin in candidate.get('plugins', [])],
        'module_loads': [{key: load.get(key) for key in ('id', 'sha256', 'event')}
                         for load in receipt.get('module_loads', [])],
        'model_response_count': sum(row.get('http_status') == 200 and row.get('requested_model') == trial['model']
                                    and row.get('response_model') == trial['model']
                                    and row.get('candidate_instructions_present') is True for row in wire),
        'actor_stop_calls': sum(action.get('action') == 'STOP' for action in actions),
    }
    for section in ('model', 'action', 'memory', 'stop'):
        provenance = raw[section].get('provenance')
        raw[section] = clip_fields(raw[section], tuple(raw[section]))
        if provenance is not None: raw[section]['provenance'] = provenance
    okay = (receipt.get('admitted') and receipt.get('released') and receipt.get('inputs_unchanged')
            and receipt.get('model_binding_verified') and receipt.get('prompt_wire_verified')
            and receipt.get('status') not in {'infra_failure', 'integrity_failure', 'cancelled'})
    usage = []
    for index, row in enumerate(wire):
        counts = row.get('usage') or {}
        usage.append({'id': trial.get('trial_id', trial['unit_id']) + ':native:' + str(index), 'model': trial['model'],
                      'provider': receipt.get('provider', 'bailian-token-plan'),
                      'request_id': row.get('response_id'), 'started_at': row.get('at'), 'ended_at': row.get('completed_at'),
                      'http_status': row.get('http_status'), 'cancellation_reason': row.get('error'),
                      'session_id': receipt.get('session_id'), 'purpose': row.get('purpose', 'native_navigation'),
                      'input_tokens': counts.get('prompt_tokens'), 'output_tokens': counts.get('completion_tokens'),
                      'cached_input_tokens': counts.get('prompt_tokens_details', {}).get('cached_tokens',counts.get('prompt_cache_hit_tokens')),
                      'total_tokens': counts.get('total_tokens'), 'usage_known': bool(row.get('usage'))})
    # Memory provider receipts are retained separately and included in the same budget ledger.
    for index, row in enumerate(lines(target / 'provider_usage.jsonl')):
        counts = row.get('usage') or row
        usage.append({'id': trial.get('trial_id', trial['unit_id']) + ':memory:' + str(index), 'model': row.get('configured_model', row.get('model', trial['model'])),
                      'provider': row.get('provider', 'bailian-native' if 'embed' in str(row.get('configured_model', '')) else 'bailian-token-plan'),
                      'input_tokens': counts.get('prompt_tokens', counts.get('input_tokens')),
                      'output_tokens': counts.get('completion_tokens', counts.get('output_tokens')),
                      'cached_input_tokens': counts.get('prompt_tokens_details', {}).get('cached_tokens', counts.get('cached_input_tokens')),
                      'total_tokens': counts.get('total_tokens')})
    from tools.self_evolution.native_contract import startup_failure
    acquisition_issue = input_acquisition_failure(target, receipt, trace)
    if acquisition_issue:okay = False
    startup_issue = None if okay else startup_failure(target)
    renderer_issue = None if okay or acquisition_issue else renderer_failure(target)
    terminal = receipt.get('terminal_evidence') or {}
    terminal_issue = None
    if not okay and terminal.get('code'):
        terminal_issue = failure(terminal['code'], terminal.get('message') or
                                 f"Native execution ended: {terminal['code']}")
        terminal_issue['domain'] = terminal.get('domain')
    issue = startup_issue or renderer_issue or terminal_issue
    if (not okay and receipt.get('failure_phase') == 'body_status_poll'
            and receipt.get('error') == 'HABITAT_RPC_TIMEOUT_ACTION_MAY_HAVE_EXECUTED'
            and receipt.get('admitted') and not acquisition_issue and not renderer_issue
            and not terminal_issue):
        # Socket disconnect tracebacks follow a polling timeout; they are not
        # evidence of a launch failure. Keep the original log diagnostic below.
        issue = failure(receipt['error'], 'Native body status polling timed out; an action may have executed')
        issue.update(failure_domain='outer_runtime', stage='body_status_poll', retryable=False)
    if acquisition_issue:
        # Logs can repeat the same acquisition exception without its structured
        # stage/sequence. Enrich that case; retain an unrelated earlier cause.
        repeated = startup_issue and startup_issue.get('message') == acquisition_issue['message']
        wrapper_codes = {None, 'HABITAT_INCOMPLETE_RESPONSE', 'NATIVE_RECEIPT_INCOMPLETE', 'PRIVATE_SERVICE_START_FAILED'}
        if acquisition_issue['domain'] == 'cancellation':wrapper_codes.update({'AbortError', 'OUTER_STOP'})
        if ((not startup_issue or repeated) and not renderer_issue
                and (not terminal_issue or terminal_issue['code'] in wrapper_codes)
                and receipt.get('error') in wrapper_codes):
            issue = acquisition_issue
    if not okay and issue is None:
        issue = failure(receipt.get('error', 'NATIVE_RECEIPT_INCOMPLETE'), 'Native receipt lacks admitted model-bound unchanged released execution')
    primitive_actions = [a.get('action') for a in actions]
    turns = {'TURN_LEFT', 'TURN_RIGHT'}
    behavior = {'primitive_actions': len(actions), 'stop_calls': primitive_actions.count('STOP'),
        'adjacent_turn_reversals': sum(a in turns and b in turns and a != b for a,b in zip(primitive_actions, primitive_actions[1:])),
        'observation_frames': len(frame_refs), 'memory_queries': len(memory_results),
        'compaction_starts': sum(e.get('type') == 'compaction/start' for e in events),
        'compaction_ends': sum(e.get('type') == 'compaction/end' for e in events)}
    cancelled = acquisition_issue and acquisition_issue.get('domain') == 'cancellation' and issue == acquisition_issue
    return {'outcome': 'completed' if okay else 'cancelled' if cancelled else 'infra_error', 'binding': trial['binding'], 'evaluations': [],
            'failure': None if okay else issue,
            'first_error': issue,
            **({'native_log_failure': startup_issue} if startup_issue and startup_issue != issue else {}),
            **({'input_acquisition_failure': acquisition_issue['input_acquisition_failure']} if acquisition_issue else {}),
            'integration_evidence': raw, 'usage': usage,
            'release': {'body_released': bool(receipt.get('released'))},
            'artifacts': {'receipt': str(receipt_path), 'native_snapshot': str(snapshot_file),
                          'candidate_manifest': trial.get('candidate_manifest'),
                          'module_loads': receipt.get('module_loads', []),
                          'module_tool_calls': [c for c in calls if c.get('name') in {name for p in (trial.get('candidate_manifest') or {}).get('plugins', []) for name in p.get('tools', [])}],
                          'context_policy': trial.get('context_policy'),
                          'behavior_metrics': behavior,
                          'context_observations': {'requests': len(wire), 'max_request_bytes': max((w.get('request_bytes', 0) for w in wire), default=0),
                            'max_prompt_tokens': max(((w.get('usage') or {}).get('prompt_tokens', 0) or 0 for w in wire), default=0)}}}


def evaluate(trial_path, episode):
    trial, *_ = verify_trial(trial_path)
    path = Path(episode) / 'native-evidence/receipt.private.json'
    receipt = json.loads(path.read_text())
    if receipt.get('status') in {'infra_failure', 'integrity_failure', 'cancelled'}:
        row = {key: trial['binding'][key] for key in ['episode_id', 'model', 'split']}
        issue = {'code': (receipt.get('terminal_evidence') or {}).get('code', 'NATIVE_EXECUTION_INVALID'),
                 'message': 'Native provider/runtime ended abnormally; not a navigation failure', 'retryable': False}
        return {'outcome': 'infra_error', 'failure': issue,
                'evaluations': [{**row, 'valid': False, 'success': None, 'metrics': {}, 'failure': issue}],
                'artifacts': {'body_receipt': str(path)}, 'release': {'body_released': receipt.get('released') is True}}
    body = receipt.get('body_receipt', {})
    sys.path.insert(0, str(HABITAT))
    from evaluator import official_metrics
    if not body.get('admitted') or not body.get('released') or body.get('metrics') is None:
        raise ValueError('INDEPENDENT_BODY_METRICS_REQUIRED')
    metrics = official_metrics(trial['suite'], body['metrics'], subgoal_count=trial['subgoal_count'])
    if body.get('status') == 'timeout':
        metrics['success'] = 0.
        if 'spl' in metrics:metrics['spl'] = 0.
    success = bool(metrics.get('success', metrics.get('answer_accuracy')))
    row = {key: trial['binding'][key] for key in ['episode_id', 'model', 'split']}
    row.update(valid=True, success=success, metrics=metrics)
    return {'outcome': 'completed', 'evaluations': [] if trial['integration_smoke'] else [row],
            'integration_evidence': {'evaluation': {**row, 'status': 'measured', 'receipt_id': str(path),
                'description': 'Independent Habitat measurements after native body release; smoke score excluded'}},
            'artifacts': {'body_receipt': str(path)}, 'release': {'body_released': True}}


def main(argv):
    if argv[0] == '--verify':verify_trial(argv[1]); return 0
    if argv[0] not in {'run', 'evaluate'}:
        print(json.dumps(prepare_trial(argv[0], argv[1]))); return 0
    if argv[0] == 'evaluate':result = evaluate(argv[1], argv[2])
    else:
        _, public_path, trial_path, episode = argv
        trial, *_ = verify_trial(trial_path)
        public = json.loads(Path(public_path).read_text())
        if any(public.get(k) != v for k, v in trial['binding'].items()) or public['instruction'] != trial['public_instruction']:
            raise ValueError('PUBLIC_DISPATCH_BINDING_CHANGED')
        temporary = Path(tempfile.mkdtemp(prefix='v2h-'))
        live = temporary / 'trial'
        _atomic_json(Path(episode) / 'live-location.json', {'path': str(live)})
        env = dict(os.environ)
        env['NAVIGATION_JOB_DEADLINE'] = str(trial['deadline_epoch'])
        try:
            subprocess.run([env['PUBLIC_NODE'], str(Path(__file__).with_name('habitat_bridge.mjs')), trial_path, str(live)], env=env, check=False)
            result = collect_native(trial, live, episode)
        finally:
            # Exported receipts remain durable; actor runtime and caches are disposable.
            shutil.rmtree(temporary, ignore_errors=True)
    _atomic_json(Path(os.environ['SELF_EVOLUTION_RESULT_FILE']), result)
    return 0 if result['outcome'] in {'completed', 'external_blocked'} else 1


if __name__ == '__main__':
    raise SystemExit(main(sys.argv[1:]))
