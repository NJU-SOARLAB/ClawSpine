"""Publish the existing projection through the user-owned Feishu document."""
import argparse
import json
from pathlib import Path
import subprocess
import time
from .worker import _atomic_json

from .project import publish


def sync(store, config, doc, *, cli='lark-cli', interval_seconds=14400, runner=subprocess.run, content_file=None):
    snapshot = publish(store, config)
    previous = store.meta('feishu_sync', {})
    if previous.get('snapshot_id') == snapshot['snapshot_id']:
        return {'status': 'unchanged'}
    if time.time() < previous.get('at', 0) + interval_seconds:
        return {'status': 'not_due'}
    content = (Path(content_file) if content_file else store.root / 'reports/evolution.md').read_text()
    result = runner([cli, 'docs', '+update', '--doc', doc, '--command', 'append',
                     '--doc-format', 'markdown', '--content', '-', '--as', 'user', '--profile', 'soarlab'],
                    input=content, capture_output=True, text=True, timeout=90)
    if result.returncode:
        raise RuntimeError('Feishu user-identity publication failed; no bot fallback')
    response = json.loads(result.stdout)
    if not response.get('ok') or response.get('identity') != 'user' or response.get('data', {}).get('result') != 'success':
        raise RuntimeError('Feishu did not confirm a complete user-identity write')
    record = {'at': time.time(), 'snapshot_id': snapshot['snapshot_id'], 'document': doc,
              'revision_id': response['data'].get('document', {}).get('revision_id')}
    with store.transaction():store.set_meta('feishu_sync', record)
    from .store import utc
    document_url = doc if str(doc).startswith('https://') else 'https://example.feishu.cn/docx/' + doc
    _atomic_json(store.root / 'reports/feishu-sync.json', {'status': 'published', 'identity': 'user',
        'run_id': config['id'], 'snapshot_id': snapshot['snapshot_id'], 'synced_at': utc(record['at']),
        'document_url': document_url, 'revision_id': record['revision_id'],
        'phase_status': store.meta('status'), 'source_file': str(content_file or store.root / 'reports/evolution.md')})
    return {'status': 'published', **record}


def main():
    parser = argparse.ArgumentParser(description='Publish configured report facts as the user; no model or experiment scheduling')
    parser.add_argument('--root', required=True)
    args = parser.parse_args()
    from .store import Store
    root = Path(args.root).resolve()
    settings = json.loads((root / 'reporting.json').read_text())
    config = json.loads((root / 'evolution.json').read_text())
    if settings.get('run_id') != config['id']:
        raise ValueError('Reporting configuration belongs to a different run')
    store = Store(root)
    try:
        receipt_path = root / 'reports/feishu-sync.json'
        receipt = json.loads(receipt_path.read_text()) if receipt_path.exists() else {}
        terminal = store.meta('status') in {'finished', 'stopped'}
        interval = 0 if terminal and receipt.get('phase_status') not in {'finished', 'stopped'} else settings.get('interval_seconds', 14400)
        content = None
        campaign = config.get('experiment_phase', {}).get('campaign')
        if campaign and (interval == 0 or time.time() >= store.meta('feishu_sync', {}).get('at', 0) + interval):
            from .campaign_report import summarize
            summarize(campaign)
            content = Path(campaign) / 'reports/campaign-summary.md'
        try:
            result = sync(store, config, settings['document_url'], cli=settings.get('cli', 'lark-cli'), interval_seconds=interval, content_file=content)
        except Exception as error:
            from .store import utc
            _atomic_json(receipt_path, {'status': 'failed', 'run_id': config['id'],
                'document_url': settings['document_url'], 'attempted_at': utc(),
                'error': '用户身份飞书发布未完成：' + type(error).__name__,
                'last_success': receipt if receipt.get('status') == 'published' else receipt.get('last_success')})
            raise
        print(json.dumps(result))
    finally:
        store.close()


if __name__ == '__main__':
    main()
