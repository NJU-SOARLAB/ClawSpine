#!/usr/bin/env python3
"""Append verified historical prompt-development facts, never trials or usage.

The source documents have no hypothesis timestamp. We retain that absence and
date comparison/decision events from their explicit original `at` fields.
Prompt lengths come from sealed archives, not the mutable checkout.
"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import tarfile


PRODUCER = 'prompt-development-lineage-v1'
MODELS = ('qwen3.8-flash', 'deepseek-v4.1-flash')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'))


def artifact(root, relative):
    target = root / relative
    if target.is_symlink() or target.resolve() != target or not target.is_file():
        raise ValueError(f'Not a regular local artifact: {relative}')
    data = target.read_bytes()
    return {'path': relative, 'sha256': sha(data), 'bytes': len(data)}


def load(root, relative):
    info = artifact(root, relative)
    return json.loads((root / relative).read_text()), info


def load_comparison(root, name, arm):
    prefix = f'control/habitat/{name}'
    hypothesis, hyp_ref = load(root, prefix + '/hypothesis.json')
    comparison, cmp_ref = load(root, prefix + '/comparison.json')
    if comparison.get('scored') is not False or any(r.get('scored') is not False for r in comparison['rows']):
        raise ValueError('Historical authoring rows must remain unscored')
    inventory_name = 'source-manifest.json' if arm == 'P1' else 'source-files.json'
    inventory, inv_ref = load(root, prefix + '/' + inventory_name)
    release, release_ref = (inventory, inv_ref) if arm == 'P1' else load(root, prefix + '/release.json')
    archive = artifact(root, prefix + '/source.tgz')
    if archive['sha256'] != release['archive_sha256']:
        raise ValueError('Sealed source archive hash mismatch')
    if arm == 'P2' and inv_ref['sha256'] != release['source_inventory_sha256']:
        raise ValueError('Sealed source inventory hash mismatch')
    prompts = {}
    with tarfile.open(root / archive['path'], 'r:gz') as tar:
        for key, filename in [('B0', 'B0.md'), (arm, hypothesis['candidate'] + '.md')]:
            member_path = 'native-source/source/playground/benchmark/navigation/prompts/' + filename
            member = tar.getmember(member_path)
            if not member.isfile() or member.size > 128 * 1024:
                raise ValueError('Invalid archived prompt')
            data = tar.extractfile(member).read()
            expected = hypothesis.get('prompt_bindings', {}).get(key) or hypothesis['prompts'][key]['sha256']
            if sha(data) != expected or inventory['files'][member_path] != expected:
                raise ValueError('Hypothesis/archive prompt identity mismatch')
            prompts[key] = {'path': member_path, 'archive_path': archive['path'], 'sha256': expected,
                            'bytes': len(data), 'chars': len(data.decode('utf8')), 'tokens': None,
                            'length_source': 'verified_sealed_archive', 'verified': True}
    rows = []
    for row in comparison['rows']:
        prompt_hash = row.get('prompt_sha256', row.get('loaded_prompt_sha256'))
        if prompt_hash != prompts[row['arm']]['sha256'] or row['model'] not in MODELS:
            raise ValueError('Comparison prompt/model binding mismatch')
        raw_metrics = row.get('metrics', row.get('existing_development_metrics', {}))
        unknown = row.get('usage_unknown_requests', row.get('unknown_usage'))
        requests = row.get('requests')
        rows.append({
            'arm': row['arm'], 'model': row['model'], 'suite': row.get('suite', 'r2r_ce'),
            'trial_id': row.get('trial_id'), 'receipt_sha256': row['receipt_sha256'],
            'status': row['status'], 'body_status': row.get('body_status'), 'scored': False,
            'admitted': row.get('admitted'), 'released': row.get('released'),
            'started_at': row.get('started_at'), 'finished_at': row.get('finished_at'),
            'metrics': {k: raw_metrics.get(k) for k in ('success', 'spl', 'ndtw', 'distance_to_goal', 'path_length')},
            'primitive_steps': row.get('primitive_steps', row.get('steps')),
            'prompt_sha256': prompt_hash,
            'usage': {'requests': requests, 'known_tokens': row.get('known_tokens'),
                      'unknown_requests': unknown,
                      'coverage': (requests - unknown) / requests if requests and unknown is not None else None,
                      'cost_known_cny': None, 'cost_coverage': 0, 'scope': 'native_generation_only'},
            'evidence_ref': {**cmp_ref, 'row_receipt_sha256': row['receipt_sha256']},
        })
    refs = [hyp_ref, cmp_ref, inv_ref, archive]
    if release_ref not in refs:
        refs.append(release_ref)
    decision, decision_ref = (None, None)
    if arm == 'P1':
        decision, decision_ref = load(root, prefix + '/decision.json')
        refs.append(decision_ref)
    return {'arm': arm, 'hypothesis': hypothesis, 'comparison': comparison, 'decision': decision,
            'prompts': prompts, 'trials': rows, 'sources': refs,
            'source_archive': archive, 'source_inventory': inv_ref,
            'hypothesis_ref': hyp_ref, 'comparison_ref': cmp_ref, 'decision_ref': decision_ref}


def aggregate(rows):
    requests = sum(r['usage']['requests'] for r in rows)
    unknown = sum(r['usage']['unknown_requests'] for r in rows)
    return {'trials': len(rows), 'successes': sum(r['metrics']['success'] for r in rows),
            'mean_ndtw': sum(r['metrics']['ndtw'] for r in rows) / len(rows),
            'mean_spl': sum(r['metrics']['spl'] for r in rows) / len(rows),
            'known_tokens': sum(r['usage']['known_tokens'] for r in rows),
            'requests': requests, 'unknown_requests': unknown, 'coverage': (requests - unknown) / requests,
            'cost_known_cny': None, 'cost_coverage': 0}


def payload(item, root_node=False, decided=True):
    h, c, d, arm = item['hypothesis'], item['comparison'], item['decision'], item['arm']
    prompt = item['prompts']['B0' if root_node else arm]
    per_model = [{'model': model,
                  'baseline': aggregate([r for r in item['trials'] if r['model'] == model and r['arm'] == 'B0']),
                  'candidate': aggregate([r for r in item['trials'] if r['model'] == model and r['arm'] == arm])}
                 for model in MODELS]
    reasons = d['reason'] if d else [
        f"{x['model']}: equal-case mean nDTW {x['baseline']['mean_ndtw']:.6f} -> {x['candidate']['mean_ndtw']:.6f}; "
        f"success {x['baseline']['successes']}/{x['baseline']['trials']} -> {x['candidate']['successes']}/{x['candidate']['trials']}."
        for x in per_model]
    if not d:
        reasons.append('Both models fail the preregistered no-mean-nDTW-regression rule. Lower known token usage cannot override this rule; missing usage remains unknown.')
    decision = 'development_control' if root_node else (d['decision'] if d else c['decision']) if decided else 'evaluated_pending_decision'
    return {
        'label': 'B0 · common-prompt development root' if root_node else h['candidate'],
        'cohort': 'development_authoring', 'scored': False, 'formal_promotion': False,
        'parent_candidate_id': None if root_node else 'B0', 'hypothesis_author': 'codex',
        'decision_author': 'codex', 'artifact_author': 'codex',
        'hypothesis': 'Shared B0 prompt used by both models in unscored matched development comparisons.' if root_node else h.get('hypothesis', h.get('change')),
        'hypothesis_at': h.get('at'), 'hypothesis_time_status': 'not_recorded_in_source',
        'source_parent_label': h.get('parent'), 'decision': decision,
        'decision_at': None if root_node or not decided else (d or c)['at'],
        'adoption_reason': 'Development control only; no H/E promotion.' if root_node else ' '.join(reasons) if decided else 'Comparison recorded; decision follows in the original decision artifact.',
        'decision_reasons': [] if root_node or not decided else reasons,
        'acceptance_rule': h.get('acceptance', h.get('primary_exploratory_keep_rule')),
        'prompt': prompt, 'prompt_hash': prompt['sha256'], 'prompt_bytes': prompt['bytes'],
        'prompt_chars': prompt['chars'], 'prompt_tokens': None,
        'source_archive': item['source_archive'], 'source_inventory': item['source_inventory'],
        'evidence_ids': [x['path'] for x in item['sources']], 'artifact_provenance': item['sources'],
        'comparison_id': item['comparison_ref']['path'], 'comparison_at': c['at'],
        'comparison_candidate': h['candidate'], 'per_model': per_model,
        'trials': [r for r in item['trials'] if not root_node or r['arm'] == 'B0'],
        'limitations': c.get('limitations', []),
        'usage_scope': 'Native generation only. Memory/embedding excluded here; already recorded global usage is not added again. Currency cost unavailable.',
        'formal_baseline_unchanged': True,
    }


def build_events(root):
    root = Path(root).resolve()
    run = json.loads((root / 'run.json').read_text())
    a1, a2 = load_comparison(root, 'prompt-authoring-a1', 'P1'), load_comparison(root, 'prompt-authoring-a2', 'P2')
    specs = [
        ('b0-a1-comparison', 'B0', a1['comparison']['at'], payload(a1, root_node=True)),
        ('p1-comparison', 'P1-progress', a1['comparison']['at'], payload(a1, decided=False)),
        ('p1-decision', 'P1-progress', a1['decision']['at'], payload(a1)),
        ('b0-a2-comparison', 'B0', a2['comparison']['at'], payload(a2, root_node=True)),
        ('p2-decision', 'P2-route-recovery', a2['comparison']['at'], payload(a2)),
    ]
    return [{'event_id': PRODUCER + '-' + sha((run['run_id'] + ':' + key).encode())[:24],
             'source_id': PRODUCER, 'source_seq': i, 'run_id': run['run_id'], 'type': 'candidate',
             'occurred_at': at, 'candidate_id': candidate, 'generation': 0 if candidate == 'B0' else 1,
             'split': 'dev', 'payload': body} for i, (key, candidate, at, body) in enumerate(specs, 1)]


def ingest(root):
    root = Path(root).resolve()
    events = build_events(root)
    target = root / 'results/events' / (PRODUCER + '.jsonl')
    target.parent.mkdir(parents=True, exist_ok=True)
    with open(target.with_suffix('.lock'), 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        existing = [json.loads(line) for line in target.read_text().splitlines() if line.strip()] if target.exists() else []
        by_id = {e['event_id']: e for e in existing}
        if len(by_id) != len(existing):
            raise ValueError('Duplicate existing lineage event IDs')
        for event in events:
            if event['event_id'] in by_id and encoded(by_id[event['event_id']]) != encoded(event):
                raise ValueError('Historical source changed: existing lineage facts are immutable')
        pending = [e for e in events if e['event_id'] not in by_id]
        if pending:
            fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            with os.fdopen(fd, 'a') as output:
                for event in pending:
                    output.write(encoded(event) + '\n')
                output.flush()
                os.fsync(output.fileno())
    return {'producer': PRODUCER, 'events_added': len(pending), 'events_total': len(events),
            'candidate_ids': ['B0', 'P1-progress', 'P2-route-recovery'],
            'formal_trial_events_added': 0, 'usage_events_added': 0, 'output': str(target.relative_to(root))}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    args = parser.parse_args()
    print(json.dumps(ingest(args.root), indent=2))
