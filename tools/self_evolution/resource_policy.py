"""User-owned site GPU ceiling; scheduling policy is deliberately elsewhere.

Reads never mutate the run. Dashboard writes use an explicit compare-and-swap
command; controller admission reads this same TOML before reserving resources.
"""
import argparse
from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import tempfile
import time

try:
    import tomllib
except ImportError:
    import tomli as tomllib


class PolicyError(ValueError):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def _integer(value):
    if type(value) is not int or value < 0:
        raise PolicyError('GPU 上限必须为非负整数')
    return value


def _config(root, config=None):
    return config if config is not None else json.loads((Path(root) / 'evolution.json').read_text())


def config_path(root, config=None):
    config = _config(root, config)
    value = config.get('system_config_file') or os.environ.get('CLAWSPINE_SYSTEM_CONFIG')
    return Path(value).expanduser().resolve() if value else None


def _revision(raw):
    return hashlib.sha256(raw).hexdigest()


def _applied(root):
    try:
        return json.loads((Path(root) / 'reports/resource-policy-applied.json').read_text())
    except (OSError, ValueError):
        return {}


def snapshot(root, config=None):
    """Public read-only snapshot; malformed updates retain last applied ceiling.

    The scheduler must not admit work if max_gpus is None. `applied_revision`
    means record_applied was called by admission, never just that a user saved.
    """
    root = Path(root)
    config = _config(root, config)
    path = config_path(root, config)
    applied = _applied(root)
    result = {'schema': 'clawspine.resource-policy.v1', 'max_gpus': None,
              'revision': None, 'applied_revision': applied.get('revision'),
              'applied_max_gpus': applied.get('max_gpus'),
              'applied_at': applied.get('applied_at'), 'editable': bool(path),
              'source': str(path) if path else 'evolution.json:limits.max_gpus',
              'field': 'evolution.resources.max_gpus', 'status': 'pending', 'error': None}
    try:
        raw = path.read_bytes() if path else None
        document = tomllib.loads(raw.decode()) if raw is not None else {}
        value = document.get('evolution', {}).get('resources', {}).get('max_gpus')
        fallback = value is None
        value = _integer(config.get('limits', {}).get('max_gpus', 0) if fallback else value)
        result.update(max_gpus=value,
                      revision=_revision(raw if raw is not None else json.dumps({'max_gpus': value}, sort_keys=True).encode()),
                      configured_at=path.stat().st_mtime if path else None,
                      legacy_fallback=fallback)
        result['status'] = 'applied' if applied.get('revision') == result['revision'] else 'pending'
    except (OSError, ValueError, TypeError, AttributeError) as error:
        result.update(max_gpus=applied.get('max_gpus'), revision=applied.get('revision'),
                      status='invalid', error='无法读取 GPU 上限；保留最后已应用值：' + str(error))
    return result


def record_applied(root, policy):
    """Called by the controller only after adopting the policy for admission."""
    if policy.get('status') == 'invalid' or policy.get('max_gpus') is None:
        raise PolicyError('Cannot apply an invalid GPU policy')
    previous = _applied(root)
    if previous.get('revision') == policy['revision']:
        return previous
    receipt = {'revision': policy['revision'], 'max_gpus': _integer(policy['max_gpus']),
               'applied_at': time.time(), 'source': policy['source']}
    _atomic(Path(root) / 'reports/resource-policy-applied.json', (json.dumps(receipt) + '\n').encode())
    return receipt


def _atomic(path, raw):
    path.parent.mkdir(parents=True, exist_ok=True)
    mode = path.stat().st_mode & 0o777 if path.exists() else 0o600
    fd, name = tempfile.mkstemp(prefix='.' + path.name, dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as stream:
            os.fchmod(stream.fileno(), mode)
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


@contextmanager
def locked(root, config=None):
    """Share this lock with admission when serializing site reservations."""
    path = config_path(root, config)
    if not path:
        path = Path(root) / 'resource-policy'
    with Path(str(path) + '.lock').open('a') as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        yield


def _replace_ceiling(text, value):
    header = re.compile(r'^\s*\[evolution\.resources\]\s*(?:#.*)?$')
    table = re.compile(r'^\s*\[')
    key = re.compile(r'^(\s*max_gpus\s*=\s*)([^#\r\n]*)(.*)$')
    lines = text.splitlines(keepends=True)
    start = next((i for i, line in enumerate(lines) if header.match(line.rstrip('\r\n'))), None)
    if start is None:
        result = text + ('\n' if text and not text.endswith('\n') else '') + '\n[evolution.resources]\nmax_gpus = ' + str(value) + '\n'
    else:
        end = next((i for i in range(start + 1, len(lines)) if table.match(lines[i])), len(lines))
        index = next((i for i in range(start + 1, end) if key.match(lines[i])), None)
        if index is None:
            lines.insert(start + 1, 'max_gpus = ' + str(value) + '\n')
        else:
            line = lines[index]
            newline = '\r\n' if line.endswith('\r\n') else '\n' if line.endswith('\n') else ''
            match = key.match(line.rstrip('\r\n'))
            trailing = re.search(r'\s*$', match[2]).group()
            lines[index] = match[1] + str(value) + trailing + match[3] + newline
        result = ''.join(lines)
    # Unusual dotted/inline table forms are rejected instead of losing content.
    document = tomllib.loads(result)
    if document['evolution']['resources']['max_gpus'] != value:
        raise PolicyError('GPU 配置字段写回核验失败')
    return result


def set_max_gpus(root, value, expected_revision, *, source='dashboard_user', config=None):
    value = _integer(value)
    root = Path(root)
    config = _config(root, config)
    path = config_path(root, config)
    if not path:
        raise PolicyError('本运行尚未绑定 system_config_file，无法保存站点 GPU 上限', 409)
    with locked(root, config):
        before = snapshot(root, config)
        if before['status'] == 'invalid':
            raise PolicyError(before['error'], 409)
        if not expected_revision or expected_revision != before['revision']:
            raise PolicyError('GPU 配置已被其他操作更新，请刷新后重试', 409)
        original = path.read_bytes()
        updated = _replace_ceiling(original.decode(), value).encode()
        # Recheck immediately before replacement, including direct editor changes.
        if _revision(path.read_bytes()) != expected_revision:
            raise PolicyError('GPU 配置已更新，请刷新后重试', 409)
        _atomic(path, updated)
        after = snapshot(root, config)
        if after['max_gpus'] != value or after['revision'] != _revision(updated):
            raise PolicyError('GPU 配置写回后未通过核验', 503)
        receipt = {'old_value': before['max_gpus'], 'new_value': value, 'at': time.time(),
                   'source': source, 'revision': after['revision'], 'previous_revision': before['revision']}
        log = root / 'reports/resource-policy-changes.jsonl'
        log.parent.mkdir(parents=True, exist_ok=True)
        with log.open('a') as stream:
            stream.write(json.dumps(receipt, ensure_ascii=False) + '\n')
        return {**after, 'change': receipt}


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--root', required=True)
    sub = parser.add_subparsers(dest='action', required=True)
    sub.add_parser('show')
    edit = sub.add_parser('set')
    edit.add_argument('--max-gpus', required=True, type=int)
    edit.add_argument('--expected-revision', required=True)
    edit.add_argument('--source', choices=['dashboard_user', 'user_cli'], default='user_cli')
    args = parser.parse_args(argv)
    try:
        value = snapshot(args.root) if args.action == 'show' else set_max_gpus(args.root, args.max_gpus, args.expected_revision, source=args.source)
        print(json.dumps(value, ensure_ascii=False))
        return 0
    except (PolicyError, OSError, ValueError) as error:
        print(json.dumps({'error': str(error), 'status': getattr(error, 'status', 400)}, ensure_ascii=False))
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
