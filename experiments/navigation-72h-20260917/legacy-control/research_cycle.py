"""Durable, bounded research review and implementation inside the existing supervisor.

No model/network/job calls. Evidence adapters are configured by the experiment;
the queue, budgets, decisions and finding lifecycle are domain independent.
"""
import fcntl
import hashlib
import json
import math
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path


STRATEGY_PATH = 'src/ClawSpine/docs/self-evolution/research-strategy.md'
KNOWLEDGE_PATH = 'control/research-knowledge.json'


def excerpt(value, limit=350):
    text = str(value or '')
    return text if len(text) <= limit else text[:limit - 1] + '…'


def packet_characters(value):
    # Match supervisor.save(), including indentation and its trailing newline.
    return len(json.dumps(value, ensure_ascii=False, indent=2)) + 1


def finding_context(finding):
    """Keep dispositions and next implications, including rejected hypotheses."""
    return {**{k: excerpt(finding[k]) for k in
               ('id', 'cycle_id', 'status', 'problem', 'resolution', 'next_validation') if k in finding},
            'evidence_paths': finding.get('evidence_paths', [])[:3]}


def research_knowledge(root, state):
    """Migrate closed cycle receipts once; no transcript census or new decisions.

    Callers persist under the existing cycle lock. Packet preview is read-only.
    The index survives the rolling state.history and finding ID reuse.
    """
    index = read(root / KNOWLEDGE_PATH, {'version': 1, 'cycles': {}})
    for cycle in [*state.get('history', []), state.get('current')]:
        if not cycle or cycle.get('status') != 'closed' or cycle['id'] in index['cycles']:
            continue
        sources, documents, unavailable = {}, {}, []
        for key in ('decision_path', 'implementation_receipt'):
            value = cycle.get(key)
            if not value:
                continue
            try:
                path = source_path(root, value)
            except ValueError:
                unavailable.append(value)
                continue
            documents[key] = read(path, {})
            sources[key] = {'path': value, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}
        decision = documents.get('decision_path', {})
        receipt = documents.get('implementation_receipt', {})
        findings = {f['id']: f for f in decision.get('findings', [])}
        for f in state.get('findings', []):
            if f.get('cycle_id') == cycle['id']:
                findings[f['id']] = f
        for update in receipt.get('finding_updates', []):
            old = findings.get(update['id'], {'id': update['id']})
            findings[update['id']] = {**old, **update, 'resolution': update.get('explanation')}
        index['cycles'][cycle['id']] = {
            'cycle_id': cycle['id'], 'closed_at': cycle.get('implementation_completed_at'),
            'mechanism': excerpt(cycle.get('selected_mechanism')),
            'affected_scope': excerpt(decision.get('implementation_scope') or 'Not recorded; inspect sources'),
            'outcome': cycle.get('outcome'),
            'summary': excerpt(receipt.get('summary'), 600),
            'measured_change': excerpt(receipt.get('measured_change'), 600),
            'actual_use': excerpt(receipt.get('actual_use')),
            'sources': sources, 'unavailable_sources': unavailable,
            'artifact_paths': receipt.get('artifact_paths', [])[:6],
            'validation_paths': receipt.get('validation_paths', [])[:6],
            'implementation_attempts': cycle.get('implementation_attempts', []),
            'findings': [finding_context(f) for f in findings.values()],
        }
    return index


def read(path, default=None):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return default


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + '.research.tmp')
    temp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')
    temp.replace(path)


def utc(value=None):
    return datetime.fromtimestamp(time.time() if value is None else value, timezone.utc).isoformat()


def stamp(value):
    try:
        return datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()
    except (ValueError, TypeError, AttributeError):
        return 0


@contextmanager
def locked(root):
    (root / 'control').mkdir(parents=True, exist_ok=True)
    with (root / 'control/research-cycle.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def config(root):
    return read(root / 'control/research-cycle-config.json', {})


def source_path(root, value):
    if not isinstance(value, str) or not value or Path(value).is_absolute():
        raise ValueError('Evidence must use a run-relative path')
    if 'private' in Path(value.lower()).parts or 'holdout' in value.lower():
        raise ValueError('Research packet does not ingest private/holdout artifacts')
    try:
        path = (root / value).resolve(strict=True)
        relative = path.relative_to(root.resolve())
    except (OSError, RuntimeError, ValueError) as exc:
        raise ValueError('Evidence must resolve to an existing run-relative file') from exc
    # Public-looking aliases must obey the same policy as their resolved target.
    if 'private' in Path(str(relative).lower()).parts or 'holdout' in str(relative).lower():
        raise ValueError('Research packet does not ingest private/holdout artifacts')
    if not path.is_file():
        raise ValueError('Evidence file missing: ' + value)
    return path


def evidence_refs(root, values):
    result = []
    for value in values:
        path = source_path(root, value)
        result.append({'path': value, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()})
    if not result:
        raise ValueError('Named evidence is required')
    return result


def decisions(root, cfg):
    """Bounded decision receipts only, never historical transcripts or task answers."""
    grouped = {}
    for pattern in cfg.get('decision_globs', []) + cfg.get('outcome_globs', []):
        if Path(pattern).is_absolute() or '..' in Path(pattern).parts:
            raise ValueError('Decision patterns must be run-relative')
        for path in root.glob(pattern):
            source_path(root, str(path.relative_to(root)))
            if path.stat().st_size > 512000:
                continue
            value = read(path, {})
            if not isinstance(value, dict):
                continue
            rows = value.get('rows', [])
            if not isinstance(rows, list):
                rows = []
            qualified = value.get('qualified_pair')
            if qualified is None and rows and all('qualified' in row for row in rows):
                qualified = all(row['qualified'] is True for row in rows)
            if qualified is None and value.get('matched_pairs'):
                qualified = value.get('planned') == value.get('valid_outcomes')
            at = value.get('at') or utc(path.stat().st_mtime)
            item = {
                'id': str(path.parent.relative_to(root)), 'path': str(path.relative_to(root)),
                'sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'at': at,
                'qualified_comparison': qualified,
                'gain_established': value.get('gain_claim') is True or value.get('promotion') is True,
                'decision': value.get('decision') or value.get('status'),
                'summary': str(value.get('summary', ''))[:1200] if isinstance(value.get('summary'), str) else '',
                'source_kind': 'implementation_outcome' if path.name == 'implementation-outcome.json' else 'comparison_outcome' if path.name == 'comparison-outcome.json' else 'decision',
                'reported_outcome': value.get('outcome'),
                # These are reported scoped results, never inferred default promotion.
                'utility': {k: value.get('utility', {})[k] for k in ('scope', 'scores',
                    'absolute_correct_gain', 'lost_pose_correct_gain', 'navigation_gain',
                    'qwen_transfer', 'spontaneous_recall', 'statistical_generalization')
                    if isinstance(value.get('utility'), dict) and k in value['utility']},
                'coverage': {k: value[k] for k in ('planned', 'executed', 'unrun', 'qualified_rows') if k in value},
                'rows': [{k: row[k] for k in ('row', 'condition', 'native_status', 'qualified', 'success',
                         'spl', 'oracle_success', 'physical_steps', 'max_turn_streak', 'forward_translated') if k in row}
                         for row in rows[:16]],
            }
            old = grouped.get(item['id'])
            # A copied proposal is not the result of its implementation. Prefer
            # explicit outcome receipts even if the proposal file is touched later.
            rank = {'decision': 0, 'comparison_outcome': 1, 'implementation_outcome': 2}
            if old is None or (rank[item['source_kind']], stamp(item['at'])) > (rank[old['source_kind']], stamp(old['at'])):
                grouped[item['id']] = item
    return sorted(grouped.values(), key=lambda row: stamp(row['at']))[-cfg.get('max_decisions', 12):]


def completed_outcome(root, cfg, state, knowledge):
    """A completed experiment is new research evidence, even without a win.

    Consumed once by a *new* cycle. This never reopens a failed attempt, refunds
    reservations, or turns experimental capability evidence into a default.
    """
    cycle = state.get('current')
    if not cfg.get('continue_from_completed_outcomes') or not cycle or cycle.get('status') != 'closed':
        return None, None
    if not any(f.get('status') in {'open', 'selected', 'deferred'} for f in state.get('findings', [])):
        return None, 'No unresolved research finding'
    recorded = knowledge.get('cycles', {}).get(cycle['id'], {}).get('sources', {}).get('implementation_receipt')
    if not recorded or not cycle.get('implementation_receipt'):
        return None, 'Completed cycle lacks a recorded implementation receipt'
    try:
        actual = evidence_refs(root, [cycle['implementation_receipt']])[0]
        if actual != recorded:
            raise ValueError('Closed implementation receipt changed after indexing')
        value = read(root / actual['path'])
        if (value.get('cycle_id') != cycle['id'] or value.get('status') != 'completed'
                or not value.get('actual_use') or not value.get('validation_paths')
                or not value.get('artifact_paths')):
            raise ValueError('Completed actual-use artifact and validation evidence required')
    except (ValueError, TypeError, KeyError) as error:
        return None, str(error)
    key = cycle['id'] + ':' + actual['sha256']
    if key in state.get('consumed_cycle_outcomes', []):
        return None, 'Outcome already selected for a subsequent cycle'
    return {'key': key, 'cycle_id': cycle['id'], 'receipt': actual,
            'completed_at': cycle.get('implementation_completed_at'),
            'reported_outcome': value.get('outcome'),
            'summary': excerpt(value.get('summary'), 600),
            'scope': 'Completed actual-use evidence; review its scoped result, counterevidence and open findings. No promotion or unchanged retry.'}, None


def recovery_stop(root, deadline, current=None):
    run = read(root / 'run.json', {})
    if deadline != run.get('deadline') or stamp(deadline) <= (time.time() if current is None else current):
        raise ValueError('Recovery original deadline changed or elapsed')
    supervisor = read(root / 'control/supervisor.json', {})
    if supervisor.get('mode') != 'autonomous' or supervisor.get('pause_current'):
        raise ValueError('Recovery stopped by operator/supervisor mode')


def validate_recovery(root, cycle, request, current=None):
    """Coordinator-attested bootstrap repair, with immutable evidence and reservations.

    This is admission only, not a retry agent or a scientific-success evaluator.
    Unknown actual use is covered by full reservations, never treated as zero.
    """
    recovery_stop(root, request['original_deadline'], current)
    if (cycle is None or cycle['status'] != 'needs_attention'
            or request['cycle_id'] != cycle['id']
            or request['parent_review_id'] != cycle.get('last_review_id')
            or stamp(request['created_at']) <= stamp(cycle.get('failed_at'))
            or stamp(request['created_at']) > (time.time() if current is None else current)):
        raise ValueError('Recovery requires a fresh incomplete parent implementation')
    if (not request.get('scope') or request['failure']['kind'] != 'bootstrap'
            or request.get('software_check_result') != 'passed'):
        raise ValueError('Only diagnosed bootstrap recovery is admitted; no semantic no_gain retry')
    history = cycle.get('recoveries', [])
    if any(r['request']['event_id'] == request['event_id'] or
           r['request']['failure']['cause_id'] == request['failure']['cause_id'] for r in history):
        raise ValueError('Duplicate recovery or repeated same-cause failure')
    if not request['failure']['cause_id']:
        raise ValueError('Diagnosed failure cause required')
    # All bindings are supplied by the coordinator and checked again before claim.
    for refs in (request['failure']['evidence'], request['software_checks'],
                 request['accounting_evidence'], [request['previous_artifact'], request['repair_artifact']]):
        if evidence_refs(root, [r['path'] for r in refs]) != refs:
            raise ValueError('Recovery evidence changed or hash binding missing')
    if request['previous_artifact']['sha256'] == request['repair_artifact']['sha256']:
        raise ValueError('Unchanged blind rerun is forbidden')
    if any(r['request']['repair_artifact']['sha256'] == request['repair_artifact']['sha256'] for r in history):
        raise ValueError('Repaired version already attempted; unchanged rerun forbidden')
    decision = evidence_refs(root, [cycle['decision_path']])[0]
    if decision['sha256'] != cycle.get('decision_sha256') or decision['sha256'] != request['decision_sha256']:
        raise ValueError('Recovery selected decision changed')
    receipt = (read(root / cycle['implementation_receipt'], {}) if cycle.get('implementation_receipt')
               else read(root / 'control/reviews' / request['parent_review_id'] / 'result.json', {}).get('implementation_result', {}))
    if receipt.get('outcome') == 'no_gain':
        raise ValueError('Semantic no_gain is not a bootstrap recovery')
    prior, remaining, allowance = (request[k] for k in ('prior_resources', 'remaining_budget', 'allowance'))
    for values in (remaining, allowance):
        if any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in values.values()):
            raise ValueError('Finite numeric recovery bounds required')
    for key in ('gpu_hours', 'native_attempts', 'outer_cli_turns', 'completed_trials', 'scored_trials'):
        value = prior[key]
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
            raise ValueError('Explicit finite prior resource accounting required')
        if key != 'gpu_hours' and (not isinstance(value, int)):
            raise ValueError('Attempt and trial counts must be integers')
    if (prior['outer_cli_turns'] != cycle['launches'] or prior['gpu_hours'] <= 0
            or prior['native_attempts'] <= 0
            or not 0 <= prior['scored_trials'] <= prior['completed_trials'] <= prior['native_attempts']):
        raise ValueError('Prior failed attempts/cost must be conservatively reserved')
    floor = cycle.get('resource_reservations', {})
    # Existing execution/outcome receipts may already establish stronger lower
    # bounds than the coordinator's reservation. Preserve those facts too.
    for ref in request['accounting_evidence']:
        document = read(root / ref['path']) if ref['path'].endswith('.json') else {}
        job = document.get('job', {})
        seconds = document.get('maximum_gpu_seconds', job.get('maximum_gpu_seconds'))
        if seconds is not None and prior['gpu_hours'] < seconds / 3600:
            raise ValueError('Prior reservation is below recorded full job cap')
        if len(document.get('trials', [])) > prior['native_attempts']:
            raise ValueError('Prior native attempts omitted')
    if any(prior[k] < v for k, v in floor.items()):
        raise ValueError('Cumulative reservations cannot be refreshed or reduced')
    budget = cycle['budget']
    selected = read(root / cycle['decision_path'])
    # The accepted decision's smaller validation slice belonged to the failed
    # implementation. The explicit prospective request may allocate another
    # slice of that size, always inside the unchanged original cycle envelope.
    caps = {'gpu_hours': budget['gpu_hours'], 'native_attempts': budget['max_trials']}
    slice_caps = {'gpu_hours': min(1, selected['implementation_budget_gpu_hours']),
                  'native_attempts': min(2, selected['implementation_budget_trials'])}
    for key, cap in caps.items():
        if not math.isclose(remaining[key], cap - prior[key], abs_tol=1e-9):
            raise ValueError('Remaining budget must subtract cumulative reservations')
        if not 0 < allowance[key] <= min(remaining[key], slice_caps[key]):
            raise ValueError('Recovery exhausted or exceeds bounded allowance')
    if (type(allowance['native_attempts']) is not int
            or not 0 < allowance['implementation_seconds'] <= min(2100, budget['implementation_seconds'])
            or type(allowance['max_concurrent_gpus']) is not int
            or not 0 < allowance['max_concurrent_gpus'] <= min(2, budget.get('max_concurrent_gpus', 2))):
        raise ValueError('Recovery wall/concurrency allowance exceeds original limits')
    return request


def project(root, current=None):
    cfg = config(root)
    if not cfg.get('enabled'):
        return None
    current = time.time() if current is None else current
    receipts = decisions(root, cfg)
    with locked(root):
        path = root / 'control/research-cycle-state.json'
        state = read(path, {'version': 1, 'current': None, 'history': [], 'findings': [], 'seen_decisions': []})
        # Capture legacy closed cycles before current changes or rolling history expires.
        knowledge = research_knowledge(root, state)
        if knowledge != read(root / KNOWLEDGE_PATH):
            save(root / KNOWLEDGE_PATH, knowledge)
        cycle = state.get('current')
        active = read(root / 'control/active-review.json', {})
        # A crash never silently retries an expensive review. Its durable claim remains visible.
        if cycle and cycle['status'] in {'reviewing', 'implementing'}:
            if active.get('review_id') == cycle.get('review_id') and active.get('status') in {'failed', 'completed'}:
                cycle.update(status='needs_attention', failure='Interrupted or unconsumed claimed review; inspect retained result before an explicit continuation')
        request = read(root / 'control/research-cycle-request.json', {})
        fresh_request = request.get('event_id') and request['event_id'] != state.get('consumed_request')
        # Only consumed recovery requests may coexist with ordinary new-evidence triggers.
        fresh_recovery = request.get('kind') == 'implementation_recovery' and (not request.get('event_id') or fresh_request)
        if request.get('kind') == 'implementation_recovery':
            if fresh_request:
                try:
                    if not all(c.isalnum() or c in '-_' for c in request['event_id']):
                        raise ValueError('Invalid recovery ID')
                    validate_recovery(root, cycle, request, current)
                    target = root / 'control/reviews' / ('recovery-' + request['event_id']) / 'request.json'
                    if target.exists():
                        raise ValueError('Recovery request already recorded')
                    save(target, request)
                    parent = {k: v for k, v in cycle.items() if k != 'recoveries'}
                    cycle.setdefault('recoveries', []).append({'request': request,
                        'request_path': str(target.relative_to(root)), 'parent': parent,
                        'status': 'pending', 'accepted_at': utc(current)})
                    cycle['status'] = 'pending_implementation'
                    state['consumed_request'] = request['event_id']
                    state.pop('recovery_rejection', None)
                except (ValueError, KeyError, TypeError) as error:
                    state['recovery_rejection'] = {'event_id': request.get('event_id'), 'reason': str(error)}
            # A malformed or stale recovery must never become a fresh full cycle.
            fresh_request = False
        science_handoff = (active.get('status') == 'completed'
                           and active.get('result', {}).get('next_task_kind') == 'science'
                           and not active.get('research_cycle_id')
                           and stamp(active.get('ended_at')) >= stamp(cfg.get('enabled_at'))
                           and active.get('review_id') != state.get('consumed_science_handoff'))
        fresh = [r for r in receipts if r['id'] not in state.get('seen_decisions', [])]
        valid = [r for r in fresh if r['qualified_comparison'] is True]
        repeated = len(valid) >= cfg.get('no_gain_cohorts', 3) and not any(r['gain_established'] for r in valid)
        elapsed = current - stamp(state.get('last_closed_at') or cfg.get('enabled_at'))
        outcome, outcome_issue = completed_outcome(root, cfg, state, knowledge)
        interval = cfg.get('review_interval_seconds', 7200)
        due = bool(valid or outcome) and elapsed >= interval
        from benchmark_cycle import research_barrier
        benchmark_wait = research_barrier(root, current)
        if not benchmark_wait and not fresh_recovery and (cycle is None or cycle['status'] == 'closed') and (fresh_request or science_handoff or repeated or due):
            if cycle:
                state['history'] = (state.get('history', []) + [cycle])[-20:]
            trigger_identity = {'receipts': [r['id'] + ':' + r['sha256'] for r in fresh],
                                'completed_outcome': outcome['key'] if outcome else None}
            cycle_id = request['event_id'] if fresh_request else 'research-' + hashlib.sha256(json.dumps(trigger_identity, sort_keys=True).encode()).hexdigest()[:16]
            if not all(c.isalnum() or c in '-_' for c in cycle_id):
                raise ValueError('Invalid research cycle ID')
            cycle = {
                'id': cycle_id, 'status': 'pending_review', 'created_at': utc(current),
                'reason': request.get('reason') if fresh_request else
                    'Continue the user-authorized evolution run from completed actual-use evidence: ' + outcome['cycle_id'] + '. Review scoped gains, negative results and unresolved findings, select a distinct next question and execute its bounded experiment; do not reopen or retry the previous attempt.' if outcome else
                    'Cross-round evidence changed without established gain; reconsider the research direction',
                'launches': 0, 'max_launches': cfg.get('max_launches_per_cycle', 2),
                'budget': cfg.get('budget', {}), 'basis_ids': [r['id'] for r in receipts],
                **({'parent_outcome': outcome} if outcome else {}),
            }
            state['current'] = cycle
            if fresh_request:
                state['consumed_request'] = request['event_id']
            if science_handoff:
                state['consumed_science_handoff'] = active['review_id']
            if outcome:
                state['consumed_cycle_outcomes'] = list(dict.fromkeys(state.get('consumed_cycle_outcomes', []) + [outcome['key']]))[-200:]
        save(path, state)
        report = {'at': utc(current), 'current': cycle,
                  'unresolved_findings': [f for f in state['findings'] if f['status'] not in {'resolved', 'rejected'}],
                  'new_qualified_cohorts': len(valid), 'research_stagnation': repeated,
                  'completed_outcome_available': bool(outcome),
                  'completed_outcome_issue': outcome_issue,
                  'next_research_due_at': utc(stamp(state.get('last_closed_at') or cfg.get('enabled_at')) + interval) if outcome else None,
                  'trigger_semantics': 'Qualified cohorts without established gain; not a statistical proof of zero effect. Mere job activity does not clear this condition.',
                  'automatic_calls_without_new_evidence': False,
                  'benchmark_obligation': benchmark_wait, 'completion_scope': 'DEV implementation only; benchmark checkpoint is separate'}
        save(root / 'reports/research-cycle.json', report)
        return report


def dispatch(root):
    from benchmark_cycle import research_barrier
    barrier = research_barrier(root)
    if barrier:
        return {'blocked': True, 'status': barrier}
    state = read(root / 'control/research-cycle-state.json', {})
    cycle = state.get('current')
    if not cycle or cycle['status'] == 'closed':
        return None
    if cycle['status'] not in {'pending_review', 'pending_implementation'}:
        return {'blocked': True, 'cycle_id': cycle['id'], 'status': cycle['status']}
    recovery = next((r for r in cycle.get('recoveries', []) if r['status'] == 'pending'), None)
    if recovery:
        try:
            if read(root / recovery['request_path']) != recovery['request']:
                raise ValueError('Accepted recovery request changed')
            validate_recovery(root, recovery['parent'], recovery['request'])
        except (ValueError, KeyError, TypeError) as error:
            return {'blocked': True, 'cycle_id': cycle['id'], 'status': str(error)}
    if not recovery and cycle['launches'] >= cycle['max_launches']:
        return {'blocked': True, 'cycle_id': cycle['id'], 'status': 'budget_exhausted'}
    phase = 'review' if cycle['status'] == 'pending_review' else 'implementation'
    return {'cycle_id': cycle['id'], 'phase': phase,
            'task_kind': 'science' if phase == 'review' else 'development',
            'research_effort': 'xhigh' if phase == 'review' else None,
            **({'recovery_event_id': recovery['request']['event_id']} if recovery else {}),
            'wall_seconds': recovery['request']['allowance']['implementation_seconds'] if recovery else cycle['budget'].get('review_seconds' if phase == 'review' else 'implementation_seconds', 1200 if phase == 'review' else 2100),
            'reason': 'Systematic self-evolution ' + phase + ': ' + str(cycle['reason'])[:350]}


def claim(root, request, review_id):
    with locked(root):
        state = read(root / 'control/research-cycle-state.json')
        cycle = state['current']
        expected = 'pending_review' if request['phase'] == 'review' else 'pending_implementation'
        recovery = next((r for r in cycle.get('recoveries', []) if r['status'] == 'pending'), None)
        if cycle['id'] != request['cycle_id'] or cycle['status'] != expected or (not recovery and cycle['launches'] >= cycle['max_launches']):
            raise ValueError('Research work already claimed, stale or over budget')
        if recovery:
            if request.get('recovery_event_id') != recovery['request']['event_id'] or request['phase'] != 'implementation':
                raise ValueError('Stale recovery dispatch')
            if read(root / recovery['request_path']) != recovery['request']:
                raise ValueError('Accepted recovery request changed')
            value = validate_recovery(root, recovery['parent'], recovery['request'])
            cycle['resource_reservations'] = {**value['prior_resources'],
                **{k: value['prior_resources'][k] + value['allowance'][k] for k in ('gpu_hours', 'native_attempts')},
                'outer_cli_turns': cycle['launches'] + 1}
            recovery.update(status='claimed', review_id=review_id, claimed_at=utc())
        cycle.update(status='reviewing' if request['phase'] == 'review' else 'implementing', review_id=review_id,
                     launches=cycle['launches'] + 1, claimed_at=utc())
        save(root / 'control/research-cycle-state.json', state)


def packet(root, request):
    cfg = config(root)
    state = read(root / 'control/research-cycle-state.json')
    cycle = state['current']
    strategy_path = source_path(root, STRATEGY_PATH)
    strategy = strategy_path.read_text()
    if not strategy.strip() or len(strategy) > 3500:
        raise ValueError('Maintained research strategy must contain 1..3500 characters')
    knowledge = research_knowledge(root, state)
    past = list(knowledge['cycles'].values())
    # Full finding snapshots live in the index; packets carry the causal conclusion
    # and next implication without repeating every historical problem statement.
    recent_knowledge = [{**{k: v for k, v in item.items() if k not in {'findings', 'actual_use'}},
                         'findings': [{k: v for k, v in f.items() if k not in {'problem', 'cycle_id'}}
                                      for f in item['findings'][:6]]} for item in past[-3:]]
    all_decisions = decisions(root, {**cfg, 'max_decisions': 100})
    historical = [r for r in all_decisions if r not in all_decisions[-cfg.get('max_decisions', 12):]]
    cycle_context = {k: cycle[k] for k in ('id', 'status', 'reason', 'budget', 'launches',
                     'max_launches', 'selected_mechanism', 'decision_path', 'parent_outcome') if k in cycle}
    result = {'objective': cfg.get('objective'), 'cycle': cycle_context,
              'cross_round_decisions': all_decisions[-cfg.get('max_decisions', 12):],
              'earlier_decision_index': [{k: r[k] for k in ('id', 'path', 'qualified_comparison', 'gain_established', 'decision')} for r in historical[-12:]] if request['phase'] == 'review' else [],
              'research_strategy': {'path': STRATEGY_PATH,
                  'sha256': hashlib.sha256(strategy_path.read_bytes()).hexdigest(), 'text': strategy},
              'research_knowledge': {'index_path': KNOWLEDGE_PATH, 'total_closed_cycles': len(past),
                  'recent_cycles': recent_knowledge,
                  'reading': 'Compact projection; sources remain authoritative. Search the durable index by scope/mechanism for older cycles or omitted findings; inspect named receipts/tools, never rescan transcripts. Outcome improved can mean pipeline engineering only; measured_change and scope govern utility claims.'},
              'unresolved_findings': [finding_context(f) for f in state.get('findings', [])
                                      if f.get('status') not in {'resolved', 'rejected'}][-6:],
              'findings_source': 'control/research-cycle-state.json',
              'context_contract': 'This packet is a bounded index, not complete evidence or an instruction to agree with prior analysis. Inspect only decisive source excerpts; preserve unknowns.',
              'project_entry_paths': cfg.get('entry_paths', [])}
    if request.get('recovery_event_id'):
        recovery = next(r for r in cycle['recoveries'] if r['request']['event_id'] == request['recovery_event_id'])
        value = recovery['request']
        result['implementation_recovery'] = {'path': recovery['request_path'],
            'sha256': evidence_refs(root, [recovery['request_path']])[0]['sha256'],
            **{k: value[k] for k in ('parent_review_id', 'repair_artifact',
                                    'prior_resources', 'remaining_budget', 'allowance', 'original_deadline')},
            'cause_id': value['failure']['cause_id'],
            'scope': 'Read the complete hash-bound recovery request once. Its prospective scope overrides only internal zero-retry wording for this repaired bootstrap validation.'}
        result['cycle']['reason'] = excerpt(cycle.get('reason'))
        result['cycle'].pop('selected_mechanism', None)  # Already in selected_decision.
        # The historical cycle/decision budgets remain immutable in state. The
        # executable packet advertises only this turn's reserved slice.
        result['cycle']['budget'] = {**value['allowance'], 'max_trials': value['allowance']['native_attempts']}
    if cycle.get('decision_path'):
        path = root / cycle['decision_path']
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        if cycle.get('decision_sha256') and cycle['decision_sha256'] != digest:
            raise ValueError('Accepted research decision changed after selection')
        decision = read(path)
        result['selected_decision'] = {
            'path': cycle['decision_path'], 'sha256': digest,
            **{k: decision[k] for k in ('selected_mechanism', 'stop_rule',
               'implementation_budget_gpu_hours', 'implementation_budget_trials') if k in decision}}
        result['decision_reading'] = 'Read the complete hash-bound decision once before implementation; alternatives and findings are not duplicated in this packet.'
        # The accepted selection is already present, with its binding, below.
        # Keep one copy rather than spending the packet budget on repetition.
        result['cycle'].pop('selected_mechanism', None)
    # Prefer strategy and latest closed-cycle learning to bulk receipt rows. Full
    # findings/older cycles remain discoverable through the named durable sources.
    limit = min(cfg.get('max_packet_characters', 18000), 18000)
    for items, minimum in ((result['research_knowledge']['recent_cycles'], 1),
                           (result['cross_round_decisions'], 3),
                           (result['earlier_decision_index'], 0),
                           (result['unresolved_findings'], 0),
                           (result['cross_round_decisions'], 0)):
        while packet_characters(result) > limit and len(items) > minimum:
            items.pop(0)
    if packet_characters(result) > limit:
        # Closed-cycle execution detail remains in the named durable knowledge
        # index and source receipts. Preserve causal findings and counterevidence
        # while omitting duplicate inventories from this bounded packet only.
        for prior in result['research_knowledge']['recent_cycles']:
            for key in ('artifact_paths', 'validation_paths', 'implementation_attempts'):
                prior.pop(key, None)
    if packet_characters(result) > limit:
        raise ValueError('Research packet exceeds budget; reduce explicit inputs before launching')
    return result


def prompt(root, request):
    cycle = read(root / 'control/research-cycle-state.json')['current']
    common = f'''User-authorized SYSTEMATIC SELF-EVOLUTION work, cycle {cycle['id']}.
The research objective is to improve how the pipeline discovers, selects, implements and retains useful capabilities. Navigation is the current testbed, not the limit of the research question.
Read research-packet.json in this review directory FIRST. Reconsider prior next_actions rather than automatically executing them. The existing main SID/model/provider stays unchanged; no ultra or subagents. Keep source evidence, private task answers, frozen trials, control authority and user stop intact. Respect the original deadline and resource limits.
Apply the inline research_strategy and research_knowledge, including rejected candidates and prior closed cycles, to this choice. They guide inquiry; you may reject their preferred hypotheses with evidence. Debug GT is outer-only: never put hidden answers, oracle routes or privileged state into actor inputs.
Use at most {request['wall_seconds']} seconds this turn. No historical log census, duplicate audit framework, dashboard cosmetics or unlimited retries. Read compact evidence and only the few raw observations needed to distinguish explanations. The packet is a bounded index, not a complete account. Findings should survive handoff as decisions, not just prose.
Return the supplied JSON schema; cycle_id must be {cycle['id']}. The supervisor persists the decision and dispatches its bounded implementation; do not edit the scheduler/state/request files yourself.
'''
    if cycle.get('parent_outcome'):
        common += '''This is a NEW research cycle in the ongoing user-authorized run, selected from a completed actual-use receipt and unresolved findings. The previous cycle remains closed with all failures, consumed reservations and retention limits intact. Its no-extra-retry rule does not end the overall evolution program. Consume the parent outcome once, select a distinct next research question, and use only this new bounded cycle inside the original global deadline/resources. Do not replay the failed attempt, treat remaining reservations as refunded, or manufacture another review without a new outcome. Promising experimental capabilities may inform the next test but are not default or cross-model promotions. Prefer an actual discriminating capability/module experiment to another bookkeeping change when the existing pipeline already supports it.
'''
    if request['phase'] == 'review':
        return common + '''Your role is research lead with Astra xhigh. Deliver one evidence-grounded direction decision, with ZERO new GPU/native/model experiments in this analysis turn.
Audit the evolution mechanism itself: (1) proposal/search diversity and whether current restrictions are necessary, (2) feedback/observations and effective use rather than mere delivery, (3) retained state/skills and candidate inheritance, (4) selection and counterevidence, (5) useful information gained per token/time. Distinguish established facts, hypotheses and missing evidence.
Compare at least THREE materially different mechanisms. Coherent executable modules/algorithms and integrated capability candidates are welcome; no proposal is required to be a wording, counter or governance change. You may disagree with any previous analyst. Do not optimize for agreement with the foreground assistant, a predetermined navigation module or an attractive metric.
In systemic_diagnosis identify the earliest consequential failure and the observation/state actually available there (or explicitly unknown), with a source/failure window. In alternatives give a plausible competing causal explanation. In validation_plan specify the cheapest discriminating test and predicted contrasting outcomes. Prefer existing traces, replay, reusable diagnostics or a small DEV capability check when informative before an expensive full comparison; explain if these cannot discriminate. No needless GPU run to satisfy a ritual. New paid checks belong only to bounded implementation, never this review.
Select ONE implementable improvement package. Explain its general self-evolution value, the earliest failure it addresses, alternatives rejected, decisive evidence, validation criteria, what would falsify it, and a stop/rollback rule. Integrated module changes are permitted; reserve single-factor ablation for when it will be informative. Define a bounded actual-use check and a matched comparator where appropriate; no metric/goal relaxation. Existing components can be reused without rebuilding their historical provenance.
Keep a short durable list of high-impact unresolved findings with a disposition and validation plan. Only this selected improvement is authorized next, within the cycle budget. Return a decision, not implementation or another open-ended research program.
Use implementation_scope for affected components/models/tasks and limits; findings.next_validation for the next implication, and evidence_paths for reusable diagnostics as well as result sources. Distinguish retaining a research branch with counterevidence from default promotion. A failed bundle cannot become a routine parent; preserve existing artifact-specific retention and preparation controls, with no cross-model promotion.
'''
    if request.get('recovery_event_id'):
        common += '''This is implementation-only bootstrap recovery on the same selected decision and primary SID. Read the hash-bound implementation_recovery request. Its prospective scope overrides only the internal zero-retry/separate-approval wording in historical decision/HANDOFF/incident records: the user already authorized repaired-version validation within the original remaining envelope. Do not repeat scientific review. Preserve the original failed attempt, create distinct new attempt/version/result paths with the parent review/attempt link, and use ONLY this recovery allowance, not the historical full decision budget. Prior reservations include failed attempts and unknown actual costs. Stop immediately on repeated same-cause failure, unchanged repair, operator stop or deadline. Keep actor models/providers, embedding, questions/context and evaluator unchanged. Infrastructure recovery grants no default promotion and semantic no_gain is not a bootstrap defect to retry away.
'''
    return common + '''Implement the selected_decision from research-packet.json and perform its specified actual-use validation. Do not substitute a convenient counter/prompt edit or expand scope without evidence; if the decision cannot execute, return needs_more_work with the exact dependency and completed artifacts.
Complete one concrete improvement, not just documentation or a proposed test. Record changed source versions, actual load/use, matched or replay evidence, costs and a go/no-go conclusion. A reusable pipeline improvement may be validated on retained traces and one real new workflow application; navigation gain requires a valid new comparison. Do not equate passing fixtures with navigation success. Any GPU/native trials stay within the packet's budget, normal md-ak entry and original experiment constraints; preserve failed trials.
For each durable finding state whether it is addressed, disproved or still unresolved with evidence. Do not mark a finding resolved solely because code exists. Return implementation_result with actual artifact/check paths and the measured outcome. No additional automatic paid retry is authorized after the cycle cap. Follow-up proposals remain pending evidence, not an instruction to resume blind iteration.
In summary and measured_change separate pipeline engineering from actual task utility, including negative results, affected model/task/component scope and counterevidence. In finding_updates.explanation record what failed and the next implication; keep reusable diagnostic code/artifact paths in artifact_paths, validation_paths or finding evidence_paths even when the candidate is rejected. Retain promising scoped research branches only as experimental; never auto-promote, cross-model promote or make a failed bundle the routine parent. Existing artifact-specific retention/preparation remains authoritative.
'''


def finish(root, request, completion, work):
    """Validate handoff artifacts and persist finite next work; never self-promote."""
    with locked(root):
        state = read(root / 'control/research-cycle-state.json')
        cycle = state['current']
        if cycle['id'] != request['cycle_id'] or cycle.get('review_id') != completion.get('review_id'):
            raise ValueError('Stale research completion')
        result = completion.get('result', {})
        try:
            if completion.get('status') != 'completed':
                raise ValueError('Research CLI failed; retained for explicit recovery, no automatic retry')
            if request['phase'] == 'review':
                value = result['research_decision']
                if value['cycle_id'] != cycle['id'] or len(value['alternatives']) < 3:
                    raise ValueError('Decision identity or alternative mechanisms missing')
                evidence_refs(root, value['evidence_paths'])
                if value['implementation_budget_gpu_hours'] > cycle['budget'].get('gpu_hours', 0):
                    raise ValueError('Decision exceeds authorized GPU budget')
                if value['implementation_budget_trials'] > cycle['budget'].get('max_trials', 0):
                    raise ValueError('Decision exceeds authorized trial budget')
                target = work / 'accepted-research-decision.json'
                save(target, value)
                cycle.update(status='pending_implementation', decision_path=str(target.relative_to(root)),
                             decision_sha256=hashlib.sha256(target.read_bytes()).hexdigest(),
                             selected_mechanism=value['selected_mechanism'], review_completed_at=utc())
                old = {f['id']: f for f in state.get('findings', [])}
                for finding in value['findings']:
                    evidence_refs(root, finding['evidence_paths'])
                    if finding['status'] in {'resolved', 'rejected'}:
                        raise ValueError('Analysis cannot resolve a new finding without implementation evidence')
                    old[finding['id']] = {**finding, 'cycle_id': cycle['id']}
                state['findings'] = list(old.values())
            else:
                value = result['implementation_result']
                if value['cycle_id'] != cycle['id']:
                    raise ValueError('Implementation identity mismatch')
                evidence = evidence_refs(root, value['artifact_paths'] + value['validation_paths'])
                if not value['artifact_paths'] or not value['validation_paths']:
                    raise ValueError('Implementation and actual-use evidence are required')
                for update in value['finding_updates']:
                    evidence_refs(root, update['evidence_paths'])
                save(work / 'implementation-receipt.json', {**value, 'evidence': evidence,
                     'verification_scope': 'Files and source binding verified; scientific claims remain explicit, not automatically promoted'})
                receipt_path = str((work / 'implementation-receipt.json').relative_to(root))
                cycle['implementation_receipt'] = receipt_path
                cycle.setdefault('implementation_attempts', []).append({
                    'review_id': completion['review_id'], 'status': value['status'],
                    'outcome': value['outcome'], 'receipt_path': receipt_path,
                    'recovery_event_id': request.get('recovery_event_id')})
                for update in value['finding_updates']:
                    for finding in state['findings']:
                        if finding['id'] == update['id']:
                            finding.update(status=update['status'], resolution=update['explanation'], evidence_paths=update['evidence_paths'])
                if value['status'] != 'completed':
                    raise ValueError('Implementation unfinished: ' + value['summary'][:400])
                cycle.update(status='closed', outcome=value['outcome'], implementation_completed_at=utc(),
                             completion_scope='DEV implementation and actual-use only', benchmark_evaluation_complete=False)
                state['seen_decisions'] = list(dict.fromkeys(state.get('seen_decisions', []) + cycle['basis_ids']))[-200:]
                state['last_closed_at'] = utc()
        except (ValueError, KeyError, TypeError) as error:
            cycle.update(status='needs_attention', failure=str(error)[:600], failed_at=utc())
        cycle['last_review_id'] = completion.get('review_id')
        for recovery in cycle.get('recoveries', []):
            if recovery.get('review_id') == completion.get('review_id'):
                recovery.update(status=cycle['status'], completed_at=utc(),
                                receipt_path=cycle.get('implementation_receipt'))
        save(root / 'control/research-cycle-state.json', state)
        knowledge = research_knowledge(root, state)
        if knowledge != read(root / KNOWLEDGE_PATH):
            save(root / KNOWLEDGE_PATH, knowledge)
        return cycle
