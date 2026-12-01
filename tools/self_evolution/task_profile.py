"""Frozen outer experiment objectives from small task TOMLs; no runtime injection."""
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import re

try:
    import tomllib
except ImportError:
    import tomli as tomllib


SCHEMA = 'self-evolution.task.v1'


def _text(value, field):
    if not isinstance(value, str) or not value.strip():
        raise ValueError('Task profile requires nonempty ' + field)
    return value


def _path(value, field):
    _text(value, field)
    if not Path(value).is_absolute():raise ValueError('Task profile ' + field + ' must be an absolute path')
    return Path(value).resolve()


def _sha(value, field):
    if not isinstance(value, str) or not re.fullmatch(r'[0-9a-fA-F]{64}', value):
        raise ValueError('Task profile ' + field + ' must be a SHA-256 hex digest')
    return value.lower()


def _file_bytes(path, field):
    try:return path.read_bytes()
    except OSError as error:raise ValueError(f'Cannot read task profile {field} {path}: {error.strerror or error}') from error


def _dataset(value, benchmark, scopes):
    if not isinstance(value, dict):raise ValueError('Task profile benchmark ' + benchmark + ' requires dataset bindings')
    data = {k: _text(value.get(k), 'dataset.' + k) for k in ('definition', 'version')}
    for field in ('runtime_index', 'input_manifest'):
        data[field] = str(_path(value.get(field), 'dataset.' + field))
    for field in ('runtime_index_sha256', 'condition_sha256'):
        data[field] = _sha(value.get(field), 'dataset.' + field)
    raw = _file_bytes(Path(data['runtime_index']), 'runtime_index')
    if hashlib.sha256(raw).hexdigest() != data['runtime_index_sha256']:
        raise ValueError('Task profile runtime_index_sha256 does not match actual index bytes: ' + benchmark)
    try:index = json.loads(raw)
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise ValueError('Task profile runtime index is not valid JSON: ' + benchmark) from error
    if not isinstance(index, dict) or not isinstance(index.get('units'), dict):
        raise ValueError('Task profile runtime index requires a units map: ' + benchmark)
    cohorts = value.get('cohorts')
    if not isinstance(cohorts, dict):raise ValueError('Task profile dataset requires DEV and selection cohorts')
    data['cohorts'] = {}
    for split in ('dev', 'selection'):
        cohort = cohorts.get(split, {})
        count = cohort.get('count') if isinstance(cohort, dict) else None
        sources = cohort.get('source_splits') if isinstance(cohort, dict) else None
        if type(count) is not int or count < 0 or not isinstance(sources, list):
            raise ValueError('Task profile dataset cohort needs nonnegative count and source_splits: ' + split)
        if len(set(_text(s, 'source_splits') for s in sources)) != len(sources) or count > 0 and not sources:
            raise ValueError('Task profile dataset source_splits must be distinct and cover a nonempty cohort')
        data['cohorts'][split] = {'count': count, 'source_splits': list(sources)}
    if not Path(data['input_manifest']).is_file():raise ValueError('Task profile input_manifest file is missing: ' + data['input_manifest'])
    for field in ('input_manifest', 'public_inventory'):
        if field == 'public_inventory' and field in value:data[field] = str(_path(value[field], 'dataset.' + field))
        checksum = field + '_sha256'
        if checksum in value:
            if field not in data:raise ValueError('Task profile ' + checksum + ' requires ' + field)
            data[checksum] = _sha(value[checksum], 'dataset.' + checksum)
            if hashlib.sha256(_file_bytes(Path(data[field]), field)).hexdigest() != data[checksum]:
                raise ValueError('Task profile ' + checksum + ' does not match actual file bytes: ' + benchmark)
    for scope, settings in scopes:
        configured = settings.get('executor', {}).get('batch', {}).get('config', {})
        provenance = settings.get('cohort_provenance', {});metadata = provenance.get('metadata', {})
        if data['runtime_index'] != str(_path(configured.get('runtime_index'), scope + '.runtime_index')):
            raise ValueError('Task profile runtime index path differs from configured scope: ' + scope)
        if data['runtime_index_sha256'] != _sha(settings.get('adapter', {}).get('runtime_index_sha256'), scope + '.runtime_index_sha256'):
            raise ValueError('Task profile runtime index binding differs from configured scope: ' + scope)
        if data['condition_sha256'] != _sha(metadata.get('condition_sha256'), scope + '.condition_sha256'):
            raise ValueError('Task profile condition hash differs from configured scope: ' + scope)
        if data['input_manifest'] != str(_path(metadata.get('input_manifest'), scope + '.input_manifest')):
            raise ValueError('Task profile input manifest differs from configured scope: ' + scope)
        if 'public_inventory' in data:
            if data['public_inventory'] != str(_path(provenance.get('public_inventory'), scope + '.public_inventory')):
                raise ValueError('Task profile public inventory differs from configured scope: ' + scope)
            if 'public_inventory_sha256' in data and data['public_inventory_sha256'] != _sha(provenance.get('public_inventory_sha256'), scope + '.public_inventory_sha256'):
                raise ValueError('Task profile public inventory hash differs from configured scope: ' + scope)
        for split, cohort in data['cohorts'].items():
            units = (settings if split == 'dev' else settings.get(split, {})).get('episodes', [])
            if cohort['count'] != len(units):raise ValueError('Task profile cohort count differs from configured ' + scope + '/' + split)
            # Only index membership is read. Never open its environment/goal files.
            required = {u.get('source_episode_id', u.get('episode_id')) for u in units}
            if None in required or not required.issubset(index['units']):
                raise ValueError('Task profile runtime index lacks configured episode IDs: ' + scope + '/' + split)
            counts = metadata.get('source_split_counts')
            if isinstance(counts, dict):
                prefix = benchmark + '/' + split + '/'
                configured_sources = {k[len(prefix):] for k, n in counts.items() if k.startswith(prefix) and isinstance(n, int) and n > 0}
                if set(cohort['source_splits']) != configured_sources:
                    raise ValueError('Task profile source_splits differ from configured provenance: ' + scope + '/' + split)
    return data


def snapshot(config):
    """Read once and freeze actual text/bytes against configured benchmark IDs."""
    if 'task_profile_file' not in config:return None
    filename = config['task_profile_file']
    if not isinstance(filename, str) or not filename.strip() or not Path(filename).is_absolute():
        raise ValueError('task_profile_file must be an absolute TOML file path')
    path = Path(filename).resolve()
    try:raw = path.read_bytes()
    except OSError as error:
        raise ValueError(f'Cannot read task profile {path}: {error.strerror or error}') from error
    try:profile = tomllib.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, tomllib.TOMLDecodeError) as error:
        raise ValueError(f'Invalid task profile TOML {path}: {error}') from error
    if profile.get('schema') != SCHEMA:
        raise ValueError('Task profile schema must be ' + SCHEMA)
    fields = {key: _text(profile.get(key), key) for key in ('id', 'title', 'meta_instruction')}
    rows = profile.get('benchmarks')
    if not isinstance(rows, list) or not rows:
        raise ValueError('Task profile benchmarks must be a nonempty list of id/purpose tables')
    benchmarks = []
    for row in rows:
        if not isinstance(row, dict):raise ValueError('Task profile benchmark must contain id and purpose')
        benchmarks.append({key: _text(row.get(key), 'benchmark.' + key) for key in ('id', 'purpose')})
    declared = [row['id'] for row in benchmarks]
    if len(set(declared)) != len(declared):raise ValueError('Task profile benchmark IDs must be unique')
    scopes = config.get('search', {}).get('scopes')
    if not isinstance(scopes, dict) or not scopes:
        raise ValueError('Task profile requires configured search.scopes benchmarks')
    expected = set();matching = {}
    for scope, settings in scopes.items():
        if not isinstance(scope, str) or not isinstance(settings, dict):
            raise ValueError('Task profile requires valid configured search.scopes')
        identifier = settings.get('benchmark', scope.split('/', 1)[0])
        expected.add(_text(identifier, 'search.scopes benchmark'))
        matching.setdefault(identifier, []).append((scope, settings))
    if set(declared) != expected:
        raise ValueError('Task profile benchmarks do not match configured benchmarks: missing=' +
                         repr(sorted(expected - set(declared))) + ', unexpected=' + repr(sorted(set(declared) - expected)))
    for row, original in zip(benchmarks, rows):
        row['dataset'] = _dataset(original.get('dataset'), row['id'], matching[row['id']])
    objectives = profile.get('objectives')
    if not isinstance(objectives, list) or not objectives:raise ValueError('Task profile requires optimization objectives')
    goals = []
    for objective in objectives:
        if not isinstance(objective, dict):raise ValueError('Task profile objective must be a table')
        goal = {k: _text(objective.get(k), 'objective.' + k) for k in ('metric', 'direction', 'priority', 'description')}
        if goal['direction'] not in {'maximize', 'minimize'}:raise ValueError('Task profile objective direction must be maximize or minimize')
        goals.append(goal)
    if len({o['metric'] for o in goals}) != len(goals):raise ValueError('Task profile objective metrics must be unique')
    return {'schema': SCHEMA, **fields, 'benchmarks': benchmarks,
            'objectives': goals,
            **({'execution_template': str(_path(profile['execution_template'], 'execution_template'))} if 'execution_template' in profile else {}),
            'source_file': str(path), 'sha256': hashlib.sha256(raw).hexdigest()}


def render(profile):
    """Render the outer task, leaving each caller's role and robot tasks separate."""
    if profile is None:return ''
    lines = []
    for row in profile['benchmarks']:
        data = row['dataset']
        lines.extend(['- ' + row['id'] + ': ' + row['purpose'].strip(),
            '  Dataset: ' + data['definition'].strip() + ' Version: ' + data['version'],
            '  Runtime index: ' + data['runtime_index'] + ' (SHA-256 ' + data['runtime_index_sha256'] + ')',
            '  Input manifest: ' + data['input_manifest'] + '; condition SHA-256: ' + data['condition_sha256'],
            '  Cohorts: ' + '; '.join(split + '=' + str(cohort['count']) + ' from ' + ', '.join(cohort['source_splits'])
                                     for split, cohort in data['cohorts'].items())])
        if 'public_inventory' in data:lines.append('  Public inventory: ' + data['public_inventory'])
    return ('Outer experiment task: ' + profile['title'] + ' (' + profile['id'] + ')\n\n'
            'Frozen task profile: ' + profile['source_file'] + '\nSHA-256: ' + profile['sha256'] + '\n\n'
            'Task meta-instruction:\n' + profile['meta_instruction'].strip() + '\n\n'
            'Benchmark purposes and frozen datasets:\n' + '\n'.join(lines) + '\n\n'
            'Optimization objectives (research priorities; existing evaluator and cohort definitions remain authoritative):\n' +
            '\n'.join('- ' + o['priority'] + ': ' + o['direction'] + ' ' + o['metric'] + '. ' + o['description'].strip()
                      for o in profile['objectives']))


def bind(spec, config):
    """Return a copied spec with one rendered objective and its immutable snapshot."""
    bound = deepcopy(spec)
    profile = snapshot(config)
    if profile is None:return bound
    if 'task_profile' in bound and bound['task_profile'] != profile:
        raise ValueError('Frozen task profile differs from the configured profile; create a new task specification')
    prompt = bound.get('prompt', '')
    if not isinstance(prompt, str):raise ValueError('Task profile binding requires a text prompt')
    text = render(profile)
    if text not in prompt:bound['prompt'] = text + ('\n\n' + prompt if prompt else '')
    bound['task_profile'] = profile
    return bound
