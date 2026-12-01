"""Small HGM-inspired policy: propose work, never dispatch or promote it.

Only comparable, valid DEV episodes are bandit observations. Infrastructure
failures, selection and holdout results remain facts outside this policy.
"""

from __future__ import annotations

import math
import random
from collections import Counter
from typing import Any


def choose(
    candidates: list[dict],
    evaluations: list[dict],
    *,
    scope: str,
    rng: random.Random,
    pending: list[dict] | None = None,
    config: dict | None = None,
) -> dict[str, Any] | None:
    """Choose one ``expand`` or ``evaluate`` action, or None when none is ready.

    Candidate fields: id, parent_id, scope, artifact, status (active/retired).
    Evaluation fields: candidate_id, scope, valid (bool), success (bool),
    episode_id, model, split. Repeated (candidate, episode, model) observations
    count once: the first valid record wins. Caller supplies append order.
    Pending fields: candidate_id, action, scope; only unfinished work belongs
    here. Terminal statuses, if present, are ignored.

    scope binds model, evaluation conditions and task population at the caller.
    A parent outside scope supplies lineage, never statistical evidence.
    config: alpha=.5, min_evaluations=1, max_candidates=None,
    max_evaluations_per_candidate=None, model=None (additional exact filter).
    The controller must reserve the returned action atomically before calling
    again. This function has no persistence, I/O, model or resource calls.
    """
    options = dict(config or {})
    alpha = float(options.get("alpha", 0.5))
    if not math.isfinite(alpha) or not 0 <= alpha <= 1:
        raise ValueError("alpha must be finite and between 0 and 1")
    minimum = _positive_limit(options.get("min_evaluations", 1), "min_evaluations")
    maximum = _positive_limit(options.get("max_candidates"), "max_candidates")
    eval_limit = _positive_limit(
        options.get("max_evaluations_per_candidate"),
        "max_evaluations_per_candidate",
    )
    if minimum is None:
        raise ValueError("min_evaluations must be a positive integer")
    model = options.get("model")

    nodes = {}
    for node in candidates:
        if node.get("scope") != scope:
            continue
        node_id = node["id"]
        if node_id in nodes:
            raise ValueError(f"duplicate candidate id in scope: {node_id}")
        nodes[node_id] = node
    if not nodes:
        return None

    # Iterative ancestry traversal avoids recursion depth limits for long runs.
    ancestors = {}
    for node_id in nodes:
        chain, seen = [], set()
        cursor = node_id
        while cursor in nodes:
            if cursor in seen:
                raise ValueError(f"candidate lineage contains a cycle at {cursor}")
            seen.add(cursor)
            chain.append(cursor)
            cursor = nodes[cursor].get("parent_id")
        ancestors[node_id] = chain

    own = {node_id: Counter(success=0, failure=0) for node_id in nodes}
    clade = {node_id: Counter(success=0, failure=0) for node_id in nodes}
    seen_episodes = set()
    ignored, duplicates = 0, 0
    for result in evaluations:
        node_id = result.get("candidate_id")
        if (
            node_id not in nodes
            or result.get("scope") != scope
            or result.get("split") != "dev"
            or result.get("valid") is not True
            or not isinstance(result.get("success"), bool)
            or not result.get("episode_id")
            or not result.get("model")
            or (model is not None and result.get("model") != model)
        ):
            ignored += 1
            continue
        key = (node_id, result["episode_id"], result["model"])
        if key in seen_episodes:
            duplicates += 1
            continue
        seen_episodes.add(key)
        outcome = "success" if result["success"] else "failure"
        own[node_id][outcome] += 1
        for ancestor in ancestors[node_id]:
            clade[ancestor][outcome] += 1

    terminal = {"done", "succeeded", "failed", "cancelled", "skipped", "unavailable"}
    occupied = set()
    expanding = set()
    for task in pending or []:
        node_id = task.get("candidate_id")
        if (
            node_id in nodes
            and task.get("scope", scope) == scope
            and task.get("status") not in terminal
            and task.get("action") in {"expand", "evaluate"}
        ):
            occupied.add(node_id)
            if task["action"] == "expand":
                expanding.add(node_id)

    available = sorted(
        node_id
        for node_id, node in nodes.items()
        if node.get("status", "active") == "active"
        and node.get("artifact")
        and node_id not in occupied
    )
    evaluable = [
        node_id for node_id in available
        if eval_limit is None or sum(own[node_id].values()) < eval_limit
    ]
    expandable = [
        node_id for node_id in available
        if sum(own[node_id].values()) >= minimum
    ]
    size = len(nodes) + len(expanding)
    if maximum is not None and size >= maximum:
        expandable = []
    total = len(seen_episodes)
    threshold = total ** alpha if total else 0.0

    # At least one real sample before expanding a fresh artifact, including the
    # seed. No positive-score threshold: a zero-score lineage can still evolve.
    cold = [node_id for node_id in evaluable if sum(own[node_id].values()) < minimum]
    if cold:
        action, pool, counts = "evaluate", cold, own
        reason = "cold_start_dev_evaluation"
    elif expandable and threshold >= size:
        action, pool, counts = "expand", expandable, clade
        reason = "progressive_widening_clade_thompson"
    elif evaluable:
        action, pool, counts = "evaluate", evaluable, own
        reason = "own_performance_thompson"
    elif expandable:
        action, pool, counts = "expand", expandable, clade
        reason = "evaluation_exhausted_clade_thompson"
    else:
        return None

    samples = {
        node_id: rng.betavariate(1 + counts[node_id]["success"], 1 + counts[node_id]["failure"])
        for node_id in pool
    }
    selected = max(pool, key=lambda node_id: samples[node_id])
    return {
        "action": action,
        "candidate_id": selected,
        "reason": reason,
        "statistics": {
            "scope": scope,
            "valid_evaluations": total,
            "ignored_evaluations": ignored,
            "duplicate_evaluations": duplicates,
            "candidate_count": len(nodes),
            "pending_expansions": len(expanding),
            "widening_threshold": threshold,
            "eligible_candidates": len(pool),
            "own": dict(own[selected]),
            "clade": dict(clade[selected]),
            "sample": samples[selected],
        },
    }


def _positive_limit(value: Any, name: str) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError(f"{name} must be a positive integer or None")
    return value
