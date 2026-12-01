"""Pure, benchmark-stratified tree suggestions. No dispatch or score promotion."""
import math
import random


TERMINAL = {'done', 'failed', 'unavailable', 'cancelled', 'materialized', 'rejected', 'blocked', 'deferred'}


def summarize(candidates, evaluations, scopes):
    """First valid, comparable DEV observation wins; reference edges never count."""
    nodes = {row['id']: row for row in candidates}
    ancestors = {}
    for cid in nodes:
        chain, seen, cursor = [], set(), cid
        while cursor in nodes:
            if cursor in seen:raise ValueError('Candidate lineage cycle: ' + cursor)
            seen.add(cursor);chain.append(cursor);cursor = nodes[cursor].get('parent_id')
        ancestors[cid] = chain
    empty = lambda: {scope: {'success': 0, 'failure': 0} for scope in scopes}
    own = {cid: empty() for cid in nodes};clade = {cid: empty() for cid in nodes}
    seen = set();ignored = duplicates = 0
    for row in evaluations:
        cid, scope = row.get('candidate_id'), row.get('scope')
        settings = scopes.get(scope, {})
        allowed = {u['episode_id'] for u in settings.get('episodes', [])}
        if (cid not in nodes or scope not in scopes or row.get('split') != 'dev'
                or row.get('valid') is not True or type(row.get('success')) is not bool
                or row.get('model') != settings.get('model') or row.get('episode_id') not in allowed
                or row.get('comparable') is False):
            ignored += 1;continue
        key = (cid, scope, row['model'], row['episode_id'], row.get('seed', 0), row.get('repeat_id', 0), row.get('condition_id'))
        if key in seen:duplicates += 1;continue
        seen.add(key);outcome = 'success' if row['success'] else 'failure'
        own[cid][scope][outcome] += 1
        for parent in ancestors[cid]:clade[parent][scope][outcome] += 1
    return {'own': own, 'clade': clade, 'valid_evaluations': len(seen),
            'ignored_evaluations': ignored, 'duplicate_evaluations': duplicates,
            'descendant_count': {cid: sum(cid in chain for chain in ancestors.values()) for cid in nodes}}


def choose(candidates, evaluations, scopes, proposals, *, seed, pending=(), options=None):
    """Recommend one action; proposals, rather than parents, own expansion slots.

    Candidate measurement fields (remaining, initial_complete, target_count,
    waiting_since) are prepared from fixed cohorts by the caller. A sampled
    utility is a scheduling heuristic, never a calibrated improvement claim.
    """
    options = options or {};alpha = float(options.get('alpha', .5))
    if not math.isfinite(alpha) or not 0 <= alpha <= 1:raise ValueError('alpha must be between zero and one')
    weights = options.get('benchmark_weights') or {scope: 1 / len(scopes) for scope in scopes}
    if set(weights) != set(scopes) or any(type(v) not in (int, float) or not math.isfinite(v) or v <= 0 for v in weights.values()):
        raise ValueError('benchmark_weights must give every configured benchmark a positive finite weight')
    total_weight = sum(weights.values());weights = {k: v / total_weight for k, v in weights.items()}
    stats = summarize(candidates, evaluations, scopes);nodes = {r['id']: r for r in candidates}
    measuring = {r.get('candidate_id') for r in pending if r.get('action') == 'evaluate'}
    expanding = {r.get('proposal_id') for r in pending if r.get('action') == 'expand'}
    live = [r for r in candidates if r.get('status', 'active') == 'active' and r.get('tree_state', 'active') not in {'dormant', 'closed'}]
    measurable = [r for r in live if r.get('remaining') and r['id'] not in measuring and not r.get('measurement_blocked')]
    expandable = [p for p in proposals if p.get('state') in {'proposed', 'accepted'} and p.get('id') not in expanding
                  and p.get('parent_candidate_id') in nodes
                  and (options.get('allow_partial_parents') or nodes[p['parent_candidate_id']].get('initial_complete'))]
    # Sleeping parents remain legitimate research origins. Explicitly closed
    # versions need an owner disposition before accepting another proposal.
    expandable = [p for p in expandable if nodes[p['parent_candidate_id']].get('status', 'active') == 'active']
    cold = [r for r in measurable if not r.get('initial_complete')]
    size = len(nodes) + len(expanding)
    threshold = max(1, math.ceil(stats['valid_evaluations'] ** alpha))
    measurement_exhausted = not any(r.get('remaining') and not r.get('measurement_blocked') for r in live)
    if cold:
        action, pool, reason = 'evaluate', cold, 'balanced_initial_measurement'
    elif expandable and (size < threshold or measurement_exhausted):
        action, pool = 'expand', expandable
        reason = 'measurement_exhausted' if measurement_exhausted else 'clade_progressive_widening'
    elif measurable:
        action, pool, reason = 'evaluate', measurable, 'own_performance_thompson'
    else:return None
    rng = random.Random(seed)
    def utility(cid, family):
        counts = stats[family][cid]
        return sum(weights[s] * rng.betavariate(1 + counts[s]['success'], 1 + counts[s]['failure']) for s in sorted(scopes))
    if action == 'expand':
        pool = sorted(pool, key=lambda p: p['id'])
        every = options.get('diverse_expansion_every', 4)
        if type(every) is not int or every < 1:raise ValueError('diverse_expansion_every must be positive')
        if (options.get('expansion_index', 0) + 1) % every == 0:
            child_counts = {cid: sum(n.get('parent_id') == cid for n in nodes.values()) for cid in nodes}
            minimum = min(child_counts[p['parent_candidate_id']] for p in pool)
            pool = [p for p in pool if child_counts[p['parent_candidate_id']] == minimum]
            reason = 'less_explored_parent_opportunity'
        samples = {p['id']: utility(p['parent_candidate_id'], 'clade') for p in pool}
        selected = max(pool, key=lambda p: samples[p['id']])
        result = {'action': action, 'proposal_id': selected['id'], 'candidate_id': selected['parent_candidate_id']}
    else:
        pool = sorted(pool, key=lambda n: n['id'])
        overdue = [r for r in pool if r.get('starved')]
        if overdue:pool = overdue;reason = 'waiting_branch_opportunity'
        samples = {r['id']: utility(r['id'], 'own') for r in pool}
        selected = max(pool, key=lambda n: samples[n['id']])
        result = {'action': action, 'candidate_id': selected['id'], 'target_count': selected.get('target_count'), 'split': 'dev'}
    return {**result, 'reason': reason, 'statistics': {'valid_evaluations': stats['valid_evaluations'],
        'candidate_count': len(nodes), 'pending_expansions': len(expanding), 'widening_threshold': threshold,
        'own': stats['own'][result['candidate_id']], 'clade': stats['clade'][result['candidate_id']],
        'sample': samples[selected['id']], 'weights': weights}}
