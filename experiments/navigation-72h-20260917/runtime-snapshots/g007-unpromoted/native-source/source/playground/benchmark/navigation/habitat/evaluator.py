"""Private score projection from official Habitat measures, preserving all units.

Never load this module in the actor. No score is inferred from a tool or scheduler
status. Official suite plugins own their metrics; unknown keys fail closed.
"""
import math


def navigation_metrics(positions, goal_distances, *, stopped, success_distance,
                       reference_path=None, dtw_function=None):
    """Private trajectory checker matching pinned Habitat/VLN-CE measures.

    goal_distances must come from the privileged scene's geodesic query using
    POINT or all official VIEW_POINTS as specified by its frozen protocol.
    nDTW requires the pinned official fastdtw callable (radius=1 default); this
    module never silently substitutes exact DTW or sparse reference waypoints.
    Host tests use only synthetic geometry; real traces run on md-ak workers.
    """
    if not positions or len(positions) != len(goal_distances):
        raise ValueError('INVALID_TRACE_LENGTH')
    if any(len(p) != 3 or any(not math.isfinite(x) for x in p) for p in positions):
        raise ValueError('INVALID_TRACE_POSITION')
    if not math.isfinite(success_distance) or success_distance <= 0 or any(not math.isfinite(d) or d < 0 for d in goal_distances):
        raise ValueError('INVALID_GEODESIC_DISTANCE')
    path_length = sum(math.dist(a, b) for a, b in zip(positions, positions[1:]))
    success = float(bool(stopped) and goal_distances[-1] < success_distance)
    denominator = max(goal_distances[0], path_length)
    # Upstream SPL divides by zero for this degenerate source episode. Preserve
    # the integrity failure, do not invent 0 or 1 or quietly discard the unit.
    if denominator == 0:
        raise ValueError('OFFICIAL_SPL_ZERO_DENOMINATOR')
    metrics = dict(success=success, spl=success * goal_distances[0] / denominator,
                   distance_to_goal=float(goal_distances[-1]), path_length=path_length,
                   oracle_success=float(min(goal_distances) < success_distance),
                   steps_taken=len(positions) - 1)
    if reference_path is not None:
        if not reference_path or dtw_function is None:
            raise ValueError('OFFICIAL_DENSE_GT_AND_DTW_REQUIRED')
        if any(len(p) != 3 or any(not math.isfinite(x) for x in p) for p in reference_path):
            raise ValueError('INVALID_DENSE_GT')
        locations = [positions[0]]
        for position in positions[1:]:
            if list(position) != list(locations[-1]):
                locations.append(position)
        distance = float(dtw_function(locations, reference_path, dist=math.dist)[0])
        if not math.isfinite(distance) or distance < 0:
            raise ValueError('INVALID_DTW_DISTANCE')
        metrics['ndtw'] = math.exp(-distance / (len(reference_path) * success_distance))
    return metrics

METRICS = {
    'r2r_ce': ('success', 'spl', 'distance_to_goal', 'ndtw', 'path_length'),
    'rxr_ce': ('success', 'spl', 'distance_to_goal', 'ndtw', 'path_length'),
    'hm3d_objectnav': ('success', 'spl', 'distance_to_goal'),
    'hm3d_ovon': ('success', 'spl', 'distance_to_goal'),
}


def official_metrics(suite, raw, *, subgoal_count=None):
    if suite == 'goat_bench':
        success, spl = raw.get('success', {}), raw.get('spl', {})
        goals, efficiencies = success.get('subtask_success'), spl.get('spl_by_subtask')
        if (type(subgoal_count) is not int or subgoal_count < 1 or
                not isinstance(goals, list) or len(goals) != subgoal_count or
                not isinstance(efficiencies, list) or len(efficiencies) != subgoal_count):
            raise ValueError('GOAT_SUBGOAL_DENOMINATOR_MISMATCH')
        if any(x not in (0, 1) for x in goals) or any(not isinstance(x, (int, float)) or not math.isfinite(x) or not 0 <= x <= 1 for x in efficiencies):
            raise ValueError('INVALID_GOAT_METRIC')
        partial, composite = sum(goals) / subgoal_count, sum(efficiencies) / subgoal_count
        if (success.get('task_success') not in (0, 1) or
                success.get('composite_success') not in (0, 1) or
                bool(success['composite_success']) != (partial == 1) or
                (success.get('task_success') and partial != 1) or
                any(efficiency > goal for goal, efficiency in zip(goals, efficiencies)) or
                not math.isclose(success.get('partial_success', -1), partial) or
                not math.isclose(spl.get('composite_spl', -1), composite)):
            raise ValueError('INCONSISTENT_GOAT_METRIC')
        # Preserve the historical generic alias. Pinned upstream normally ends
        # on the final SUBTASK_STOP without is_stop_called; task_success may be
        # false while all subgoals succeeded. Named fields keep this distinction
        # explicit. This projection is prospective; frozen receipts stay intact.
        return dict(success=float(success['task_success']),
                    upstream_task_success=float(success['task_success']),
                    composite_success=float(success['composite_success']), spl=composite,
                    subtask_success=list(goals), subtask_spl=list(efficiencies),
                    partial_success=partial)
    if suite == 'mp3d_eqa':
        accuracy = raw.get('answer_accuracy')
        distance = raw.get('distance_to_goal')
        if accuracy not in (0, 1) or not isinstance(distance, (int, float)) or not math.isfinite(distance) or distance < 0:
            raise ValueError('INVALID_EQA_METRIC')
        return dict(answer_accuracy=float(accuracy), distance_to_goal=float(distance))
    if suite not in METRICS:
        raise ValueError('SUITE_METRIC_MAPPING_NOT_ADMITTED')
    out = {}
    for key in METRICS[suite]:
        value = raw.get(key)
        if not isinstance(value, (float, int)) or (isinstance(value, bool) and key != 'success') or not math.isfinite(value):
            raise ValueError('MISSING_OR_NONFINITE_OFFICIAL_METRIC:' + key)
        out[key] = float(value)
    if out['success'] not in (0., 1.) or any(not 0 <= out[k] <= 1 for k in ('spl', 'ndtw') if k in out):
        raise ValueError('INVALID_OFFICIAL_METRIC_RANGE')
    if any(out[k] < 0 for k in ('distance_to_goal', 'path_length') if k in out):
        raise ValueError('INVALID_OFFICIAL_DISTANCE')
    for key in ('oracle_success', 'steps_taken'):
        if key in raw:
            value = raw[key]
            if not isinstance(value, (float, int)) or not math.isfinite(value) or value < 0 or (key == 'oracle_success' and value not in (0, 1)) or (key == 'steps_taken' and int(value) != value):
                raise ValueError('INVALID_OFFICIAL_METRIC:' + key)
            out[key] = float(value)
    return out


def aggregate(planned, receipts):
    """One selected attempt per unit; duplicate receipts require explicit resolution."""
    units = {u['unit_id']: u for u in planned}
    if len(units) != len(planned):
        raise ValueError('DUPLICATE_PLANNED_UNIT')
    by_id = {}
    for receipt in receipts:
        uid = receipt['unit_id']
        if uid not in units or uid in by_id:
            raise ValueError('UNKNOWN_OR_DUPLICATE_RECEIPT')
        if receipt['suite'] != units[uid]['suite']:
            raise ValueError('SUITE_MISMATCH')
        by_id[uid] = receipt
    rows = []
    for uid, unit in units.items():
        r = by_id.get(uid)
        success, metrics, raw_metrics = None, None, None
        if r and r.get('admitted'):
            # Missing metrics are a recorded integrity failure, never a measured zero.
            if r.get('metrics') is not None:
                raw_metrics = official_metrics(unit['suite'], r['metrics'], subgoal_count=unit.get('subgoal_count', 1))
                metrics = dict(raw_metrics)
                budget_failed = r['status'] not in {'stopped', 'answered', 'environment_terminal'}
                if budget_failed:
                    if unit['suite'] == 'mp3d_eqa':
                        metrics['answer_accuracy'] = 0.
                    else:
                        metrics['success'] = 0.
                        if unit['suite'] != 'goat_bench':
                            metrics['spl'] = 0.
                success = bool(metrics.get('success', metrics.get('answer_accuracy')))
        rows.append({'unit_id': uid, 'suite': unit['suite'], 'status': r['status'] if r else 'not-run',
                     'admitted': bool(r and r.get('admitted')), 'goalSuccess': success,
                     'metrics': metrics, 'official_metrics_before_wall_gate': raw_metrics, 'subgoal_count': unit.get('subgoal_count', 1)})
    measured = [r for r in rows if r['goalSuccess'] is not None]
    successes = sum(r['goalSuccess'] is True for r in rows)
    subgoals = sum(r['subgoal_count'] for r in rows)
    subgoal_successes = sum(sum(r['metrics']['subtask_success']) if r['metrics'] and 'subtask_success' in r['metrics'] else int(r['goalSuccess'] is True) for r in rows)
    return {'planned': len(rows), 'admitted': sum(r['admitted'] for r in rows), 'measured': len(measured),
            'verified_successes': successes, 'verified_successes_over_planned': successes / len(rows) if rows else None,
            'measured_success_rate': successes / len(measured) if measured else None,
            'subgoals_planned': subgoals, 'verified_subgoal_successes': subgoal_successes,
            'verified_subgoal_successes_over_planned': subgoal_successes / subgoals if subgoals else None,
            'rows': rows}
