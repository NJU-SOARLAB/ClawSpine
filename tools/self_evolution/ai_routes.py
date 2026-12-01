"""Private model routes and ordered API keys. No requests or automatic retries.

``priority`` controls normal selection, independently for each model. Recorded
``active_key_id`` is descriptive. Only an explicit ``override_key_id`` (written
by set-active) or a per-call key_id overrides priority; it never changes the list.
Unavailable records remain unavailable until explicitly edited; no clock, probe
or guessed quota reset changes them. Frozen jobs keep their materialized key file.
"""
import argparse
from copy import deepcopy
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import stat
import tempfile
from urllib.parse import urlsplit

SCHEMA = 'clawspine.ai-routes.v1'
ROUTE_FIELDS = ('provider', 'model', 'profile', 'reasoning_effort')


def toml_text(config):
    """Serialize this small private configuration without optional dependencies."""
    def value(item):
        if isinstance(item, dict):
            return '{' + ', '.join(json.dumps(k, ensure_ascii=False)+' = '+value(v)
                                  for k, v in item.items() if v is not None) + '}'
        if isinstance(item, list):return '['+', '.join(value(v) for v in item)+']'
        if isinstance(item, (str, bool, int)):return json.dumps(item, ensure_ascii=False)
        if isinstance(item, float) and math.isfinite(item):return repr(item)
        raise ValueError('Unsupported private TOML value')
    lines = []
    def table(data, path=()):
        if path:lines.extend(['', '['+'.'.join(json.dumps(k, ensure_ascii=False) for k in path)+']'])
        for key, item in data.items():
            if item is not None and not isinstance(item, dict):
                lines.append(json.dumps(key, ensure_ascii=False)+' = '+value(item))
        for key, item in data.items():
            if isinstance(item, dict):table(item, (*path, key))
    table(config)
    return '\n'.join(lines)+'\n'


def save_private(path, config, *, replace=False):
    validate(config)
    content = toml_text(config) if Path(path).suffix == '.toml' else json.dumps(config, ensure_ascii=False, indent=2)+'\n'
    return _write_private(Path(path).expanduser().absolute(), content, replace=replace)


def effective_config(config):
    """Resolve current outer AI roles; never copy keys or change frozen actors."""
    if not config.get('ai_routes_file'):return config
    pool = load_private(config['ai_routes_file'])
    updated = deepcopy(config)
    if 'controller_heartbeat' in pool:
        from .heartbeat import settings
        value=pool['controller_heartbeat']
        if not isinstance(value,dict) or type(value.get('enabled',False)) is not bool:
            raise ValueError('Invalid controller heartbeat settings')
        updated['controller_heartbeat']={key:value[key] for key in ('enabled','interval_seconds') if key in value}
        settings(updated)
    if isinstance(pool.get('billing'),dict):
        keys=('version','usd_cny','gpt_channel_multiplier','bailian_multiplier','astra_channel_markup')
        billing={key:pool['billing'][key] for key in keys if key in pool['billing']}
        for key,value in billing.items():
            if key!='version' and (type(value) not in (int,float) or not 0<=value<100):
                raise ValueError('Invalid billing factor')
        updated['billing_config']=billing
    for name in ('controller', 'recovery', 'research', 'implementation'):
        route = pool.get('routes', {}).get(name)
        if name == 'implementation' and route is None:route = pool.get('routes', {}).get('controller')
        if name == 'research' and route is None:continue
        if not isinstance(route, dict):raise ValueError('Unified AI configuration lacks a required outer role')
        if not all(_name(route.get(k)) for k in ROUTE_FIELDS):
            raise ValueError('Outer AI route needs provider, model, profile and reasoning effort')
        if route['reasoning_effort'] not in {'low', 'medium', 'high', 'xhigh', 'max', 'ultra'}:
            raise ValueError('Unsupported outer AI reasoning effort')
        target = (updated.setdefault('agent_native', {}) if name == 'controller' else
                  updated.setdefault('recovery_agent', {}).setdefault('diagnostic', {}) if name == 'recovery' else
                  updated.setdefault('research_agent', {}).setdefault('execution', {}) if name == 'research' else
                  updated.setdefault('tree_search', {}).setdefault('implementation', {}))
        target.update({key:route[key] for key in ROUTE_FIELDS})
    if 'integrity_monitor' in pool:
        value=pool['integrity_monitor']
        if not isinstance(value,dict) or type(value.get('enabled',False)) is not bool:raise ValueError('Invalid integrity monitor settings')
        updated['integrity_monitor']={key:value[key] for key in ('enabled','interval_seconds','timeout_seconds','node','require_activity','accepted_models','min_match_probability') if key in value}
    return updated


def _name(value):
    return isinstance(value, str) and bool(value.strip()) and not any(c in value for c in '\r\n\x00')


def validate(config):
    """Validate structure without including user values or credentials in errors."""
    if not isinstance(config, dict) or config.get('schema') != SCHEMA:
        raise ValueError('Invalid AI routes schema')
    providers = config.get('providers')
    if not isinstance(providers, dict) or not providers:
        raise ValueError('AI routes need providers')
    for provider, entry in providers.items():
        if not _name(provider) or not isinstance(entry, dict):
            raise ValueError('Invalid provider entry')
        try:
            endpoint = urlsplit(entry.get('base_url', ''))
            valid_url = (endpoint.scheme in {'http', 'https'} and endpoint.hostname and
                         not endpoint.username and not endpoint.password and not endpoint.query and not endpoint.fragment)
        except (TypeError, ValueError):
            valid_url = False
        if not valid_url:raise ValueError('Provider needs a credential-free HTTP endpoint')
        keys = entry.get('keys')
        if not isinstance(keys, list) or not keys:raise ValueError('Provider needs a nonempty key list')
        ids = []
        for key in keys:
            if (not isinstance(key, dict) or not _name(key.get('id')) or not _name(key.get('api_key')) or
                    key['api_key'] != key['api_key'].strip() or
                    ('source' in key and not isinstance(key['source'], str))):
                raise ValueError('Invalid provider key entry')
            ids.append(key['id'])
        if len(ids) != len(set(ids)):raise ValueError('Duplicate provider key ID')
        priority = entry.get('priority', ids)
        if (not isinstance(priority, list) or not all(_name(item) for item in priority) or
                len(priority) != len(ids) or set(priority) != set(ids)):
            raise ValueError('Provider priority must list every key ID exactly once')
    routes = config.get('routes', {})
    if not isinstance(routes, dict):raise ValueError('Invalid model routes')
    for name, route in routes.items():
        if (not _name(name) or not isinstance(route, dict) or not _name(route.get('provider')) or
                not _name(route.get('model'))):raise ValueError('Invalid model route')
        # A route may name an existing native profile provider without storing its
        # credentials here (for example the unchanged main controller).
    selections = config.get('selection', {})
    if not isinstance(selections, dict):raise ValueError('Invalid key selection state')
    for provider, models in selections.items():
        if provider not in providers or not isinstance(models, dict):raise ValueError('Unknown selection provider')
        ids = {key['id'] for key in providers[provider]['keys']}
        for model, entry in models.items():
            if not _name(model) or not isinstance(entry, dict):raise ValueError('Invalid model selection state')
            for field in ('active_key_id', 'override_key_id'):
                if entry.get(field) is not None and (not isinstance(entry[field], str) or entry[field] not in ids):
                    raise ValueError('Unknown selected key ID')
            unavailable = entry.get('unavailable', {})
            if not isinstance(unavailable, dict):raise ValueError('Invalid unavailable key state')
            for key_id, fact in unavailable.items():
                if key_id not in ids or not isinstance(fact, dict) or not _name(fact.get('reason')):
                    raise ValueError('Invalid unavailable key record')
    return config


def load_private(path):
    """Read an owned, regular mode-0600 file without following a final symlink."""
    path = Path(path).expanduser()
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        raise ValueError('Private AI routes file cannot be opened') from None
    with os.fdopen(fd, 'r') as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or info.st_uid != os.getuid():
            raise ValueError('AI routes file must be owned by this user with mode 0600')
        if info.st_size > 2 * 1024 * 1024:raise ValueError('AI routes file exceeds the supported size')
        try:
            if path.suffix == '.toml':
                try:import tomllib
                except ImportError:import tomli as tomllib
                config = tomllib.loads(stream.read())
            else:config = json.load(stream)  # Compatibility for the previous private format.
        except (ValueError, UnicodeError):raise ValueError('Invalid private AI routes configuration') from None
    return validate(config)


def select_key(config, provider, model, skip_ids=(), *, key_id=None):
    """Return a private binding; callers must not print or persist it publicly."""
    validate(config)
    if provider not in config['providers']:raise ValueError('Unknown key provider')
    if not _name(model):raise ValueError('A model ID is required for key selection')
    entry = config['providers'][provider]
    keys = {key['id']: key for key in entry['keys']}
    if isinstance(skip_ids, str):raise ValueError('Skipped key IDs must be a list or set')
    try:skipped = set(skip_ids)
    except TypeError:raise ValueError('Invalid skipped key IDs') from None
    if not skipped.issubset(keys):raise ValueError('Unknown skipped key ID')
    selection = config.get('selection', {}).get(provider, {}).get(model, {})
    unavailable = set(selection.get('unavailable', {})) | skipped
    explicit = key_id if key_id is not None else selection.get('override_key_id')
    if explicit is not None:
        if not isinstance(explicit, str) or explicit not in keys:raise ValueError('Unknown explicit key ID')
        if explicit in unavailable:raise ValueError('Explicit key is unavailable for this model')
        chosen, reason = explicit, 'per_call_override' if key_id is not None else 'operator_override'
    else:
        chosen = next((name for name in entry.get('priority', list(keys)) if name not in unavailable), None)
        if chosen is None:raise ValueError('No available key for this provider and model')
        reason = 'priority'
    key = keys[chosen]
    return {'provider':provider, 'model':model, 'base_url':entry['base_url'], 'key_id':chosen,
            'api_key':key['api_key'], 'source':key.get('source'), 'selection_reason':reason}


def describe(config):
    """Allowlisted metadata only; no key value, key source text or fingerprint."""
    validate(config)
    providers = {name:{'base_url':entry['base_url'], 'key_ids':[key['id'] for key in entry['keys']],
                       'priority':entry.get('priority', [key['id'] for key in entry['keys']])}
                 for name, entry in config['providers'].items()}
    fields = ('provider', 'model', 'profile', 'reasoning_effort', 'enable_thinking')
    routes = {name:{key:entry[key] for key in fields if key in entry} for name, entry in config.get('routes', {}).items()}
    selection = {provider:{model:{'active_key_id':entry.get('active_key_id'),
                                 'override_key_id':entry.get('override_key_id'),
                                 'unavailable_key_ids':list(entry.get('unavailable', {}))}
                           for model, entry in models.items()}
                 for provider, models in config.get('selection', {}).items()}
    return {'schema':SCHEMA, 'providers':providers, 'routes':routes, 'selection':selection}


def _write_private(path, content, *, replace=False):
    path = Path(path).expanduser()
    if not path.is_absolute():raise ValueError('Private output path must be absolute')
    if path.is_symlink():raise ValueError('Private output must not be a symlink')
    if replace and path.exists():
        info = path.stat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid():raise ValueError('Private output is not an owned regular file')
    fd, temporary = tempfile.mkstemp(prefix='.'+path.name+'.', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(content)
            stream.flush();os.fsync(stream.fileno())
        if replace:os.replace(temporary, path)
        else:os.link(temporary, path)  # Atomic, no replacement, including a raced symlink.
    finally:
        Path(temporary).unlink(missing_ok=True)
    return str(path)


def materialize(config, provider, model, output, *, key_id=None, replace=False):
    """Write only the selected key to a private file; never alter a frozen job."""
    binding = select_key(config, provider, model, key_id=key_id)
    target = _write_private(output, binding['api_key']+'\n', replace=replace)
    return {'provider':provider, 'model':model, 'key_id':binding['key_id'],
            'selection_reason':binding['selection_reason'], 'output':target}


def set_active(path, provider, model, key_id, reason):
    """Explicit persistent override for future requests; no priority or retry change."""
    if not _name(reason):raise ValueError('An explicit selection reason is required')
    config = load_private(path)
    binding = select_key(config, provider, model, key_id=key_id)
    updated = deepcopy(config)
    entry = updated.setdefault('selection', {}).setdefault(provider, {}).setdefault(model, {})
    entry.update(active_key_id=key_id, override_key_id=key_id, override_reason=reason,
                 selected_at=datetime.now(timezone.utc).isoformat())
    save_private(path, updated, replace=True)
    return {'provider':provider, 'model':model, 'key_id':binding['key_id'], 'selection_reason':'operator_override'}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', required=True)
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('describe')
    for name in ('materialize', 'set-active'):
        command = sub.add_parser(name)
        command.add_argument('--provider', required=True);command.add_argument('--model', required=True)
        command.add_argument('--key-id', required=name=='set-active')
        if name == 'materialize':
            command.add_argument('--output', required=True);command.add_argument('--replace', action='store_true')
        else:command.add_argument('--reason', required=True)
    args = parser.parse_args(argv)
    try:
        if args.command == 'set-active':result = set_active(args.config, args.provider, args.model, args.key_id, args.reason)
        else:
            config = load_private(args.config)
            if args.command == 'describe':result = describe(config)
            else:
                if Path(args.output).expanduser().resolve() == Path(args.config).expanduser().resolve():
                    raise ValueError('Materialized key must not replace the route configuration')
                result = materialize(config, args.provider, args.model, args.output, key_id=args.key_id, replace=args.replace)
        print(json.dumps(result, ensure_ascii=False));return 0
    except (ValueError, OSError):
        # A malformed private input must not put credential-bearing source into a
        # traceback or argparse error. Library calls retain bounded generic errors.
        print(json.dumps({'error':'AI_ROUTE_OPERATION_FAILED'}));return 1


if __name__ == '__main__':raise SystemExit(main())
