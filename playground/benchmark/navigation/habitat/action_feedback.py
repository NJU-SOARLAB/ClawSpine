"""M1: facts derived only from public estimated poses and controller-owned scales.

No simulator, true pose, goal, metric, motion policy or observation acquisition.
"""
import math

VERSION = 'estimated-net-v1'
POSE_SOURCE = 'estimated_rgbd_orb_pnp_v1'


def validate_motion_scales(scales, actions=None):
    required = {'forward_step_m', 'turn_degrees'}
    if actions is None or any(action.startswith('LOOK_') for action in actions):
        required.add('look_degrees')
    if not isinstance(scales, dict) or any(type(scales.get(k)) not in (int, float) or
            not math.isfinite(scales[k]) or scales[k] <= 0 for k in
            required):
        raise ValueError('ACTION_FEEDBACK_MOTION_SCALES_REQUIRED')


def pose_matrix(pose, *, initial=False):
    if not isinstance(pose, dict) or pose.get('source') != POSE_SOURCE:
        return None
    allowed = {'tracked', 'initialized'} if initial else {'tracked'}
    if pose.get('tracking_status') not in allowed:
        return None
    m = pose.get('camera_to_world')
    if (not isinstance(m, list) or len(m) != 4 or any(not isinstance(r, list) or len(r) != 4 for r in m)
            or any(type(v) not in (int, float) or not math.isfinite(v) for r in m for v in r)
            or any(abs(m[3][i] - (1 if i == 3 else 0)) > 1e-6 for i in range(4))):
        return None
    # A malformed/reflected/scaled transform is not a meaningful orientation.
    if any(abs(sum(m[k][i] * m[k][j] for k in range(3)) - (i == j)) > 1e-3
           for i in range(3) for j in range(3)):
        return None
    det = (m[0][0]*(m[1][1]*m[2][2]-m[1][2]*m[2][1])
           -m[0][1]*(m[1][0]*m[2][2]-m[1][2]*m[2][0])
           +m[0][2]*(m[1][0]*m[2][1]-m[1][1]*m[2][0]))
    return m if abs(det - 1) <= 1e-3 else None


def summarize(action, requested, executed, scales, before, after_each,
              pre_sequence, post_sequence):
    validate_motion_scales(scales, [action])
    if type(executed) is not int or not 0 <= executed <= requested or len(after_each) != executed:
        raise ValueError('ACTION_FEEDBACK_EXECUTION_COUNT_MISMATCH')
    nominal_translation = scales['forward_step_m'] * executed if action == 'MOVE_FORWARD' else 0.
    nominal_rotation = (scales['turn_degrees'] if action.startswith('TURN_') else
                        scales['look_degrees'] if action.startswith('LOOK_') else 0.) * executed
    out = {'version': VERSION, 'action': action, 'requested_primitives': requested,
           'executed_primitives': executed, 'pre_observation_sequence': pre_sequence,
           'post_observation_sequence': post_sequence,
           'nominal_executed_translation_m': nominal_translation,
           'nominal_executed_rotation_degrees': nominal_rotation,
           'estimated_net_translation_m': None, 'estimated_net_rotation_degrees': None,
           'status': 'unknown', 'reason': None,
           'semantics': 'translation is net displacement, not path length; rotation is shortest net angle [0,180], not accumulated turning'}
    first = pose_matrix(before, initial=True)
    if first is None:
        out['reason'] = 'pre_action_estimated_pose_unavailable'; return out
    if post_sequence - pre_sequence != executed:
        out['reason'] = 'observation_sequence_discontinuity'; return out
    matrices = [pose_matrix(p) for p in after_each]
    if any(m is None for m in matrices):
        out['reason'] = 'tracking_unavailable_during_action'; return out
    last = matrices[-1] if matrices else first
    distance = math.dist([first[i][3] for i in range(3)], [last[i][3] for i in range(3)])
    # trace(R_before^T R_after), invariant to yaw wrap and repeated full turns.
    trace = sum(first[k][i] * last[k][i] for k in range(3) for i in range(3))
    angle = math.degrees(math.acos(max(-1., min(1., (trace - 1.) / 2.))))
    out.update(estimated_net_translation_m=distance, estimated_net_rotation_degrees=angle,
               status='estimated', reason=None)
    return out
