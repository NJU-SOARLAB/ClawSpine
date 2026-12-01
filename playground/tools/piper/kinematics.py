"""PiPER URDF forward/inverse kinematics and deterministic L1 safety envelope."""
import math
from pathlib import Path
import xml.etree.ElementTree as ET
import numpy as np

# Hardware joint limits (degrees) for AgileX PiPER 6-DoF arm.
LIMITS_DEG = [
    (-150.0, 150.0),
    (0.0, 180.0),
    (-170.0, 0.0),
    (-100.0, 100.0),
    (-70.0, 70.0),
    (-120.0, 120.0),
]

# Standard PiPER V2 joint chain (xyz in meters, rpy in radians, z-axis revolute).
DEFAULT_JOINTS = [
    ((0.0, 0.0, 0.123), (0.0, 0.0, 0.0)),
    ((0.0, 0.0, 0.0), (1.5708, -0.1359, -3.1416)),
    ((0.28503, 0.0, 0.0), (0.0, 0.0, -1.7939)),
    ((-0.021984, -0.25075, 0.0), (1.5708, 0.0, 0.0)),
    ((0.0, 0.0, 0.0), (-1.5708, 0.0, 0.0)),
    ((8.8259e-05, -0.091, 0.0), (1.5708, 0.0, 0.0)),
]
DEFAULT_TCP_OFFSET = (0.0, 0.0, 0.135)  # Link 6 flange to gripper fingertip midpoint.


def _rpy_matrix(r, p, y):
    cr, sr = math.cos(r), math.sin(r)
    cp, sp = math.cos(p), math.sin(p)
    cy, sy = math.cos(y), math.sin(y)
    return np.array([
        [cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr],
        [sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr],
        [-sp, cp * sr, cp * cr],
    ], dtype=float)


def _transform(xyz, rpy):
    T = np.eye(4, dtype=float)
    T[:3, :3] = _rpy_matrix(*rpy)
    T[:3, 3] = xyz
    return T


def _rot_z(theta):
    c, s = math.cos(theta), math.sin(theta)
    T = np.eye(4, dtype=float)
    T[0, 0], T[0, 1] = c, -s
    T[1, 0], T[1, 1] = s, c
    return T


def _parse_urdf_arm_mounts(urdf_path, arm_ids, spacing_m=0.63):
    """Extract per-arm base transforms and revolute joint specs from piper.urdf if present."""
    mounts = {}
    chains = {}
    if urdf_path and Path(urdf_path).is_file():
        root = ET.parse(urdf_path).getroot()
        joints = {j.attrib['name']: j for j in root.findall('joint')}
        for arm_id in arm_ids:
            chain = []
            for idx in range(1, 7):
                j = joints.get(f'{arm_id}_joint{idx}')
                if j is None:
                    break
                orig = j.find('origin')
                xyz = tuple(float(v) for v in orig.attrib.get('xyz', '0 0 0').split()) if orig is not None else (0, 0, 0)
                rpy = tuple(float(v) for v in orig.attrib.get('rpy', '0 0 0').split()) if orig is not None else (0, 0, 0)
                chain.append((xyz, rpy))
            if len(chain) == 6:
                chains[arm_id] = chain
            mount_j = joints.get(f'world_to_{arm_id}') or joints.get(f'{arm_id}_mount')
            if mount_j is not None:
                orig = mount_j.find('origin')
                if orig is not None:
                    xyz = tuple(float(v) for v in orig.attrib.get('xyz', '0 0 0').split())
                    rpy = tuple(float(v) for v in orig.attrib.get('rpy', '0 0 0').split())
                    mounts[arm_id] = _transform(xyz, rpy)

    # Fallback schematic layout matching estimatedBaseSpacingM when mounts are absent.
    for i, arm_id in enumerate(arm_ids):
        chains.setdefault(arm_id, list(DEFAULT_JOINTS))
        if arm_id not in mounts:
            if len(arm_ids) == 1:
                mounts[arm_id] = np.eye(4, dtype=float)
            else:
                # Left arm at y = +spacing/2, right arm at y = -spacing/2 along base_link Y.
                y_offset = (spacing_m / 2.0) if i == 0 else -(spacing_m / 2.0)
                mounts[arm_id] = _transform((0.0, y_offset, 0.0), (0.0, 0.0, 0.0))
    return mounts, chains


def segment_distance(p1, p2, q1, q2):
    """Exact minimum Euclidean distance between 3D line segments [p1, p2] and [q1, q2]."""
    u = p2 - p1
    v = q2 - q1
    w = p1 - q1
    a = float(np.dot(u, u))
    b = float(np.dot(u, v))
    c = float(np.dot(v, v))
    d = float(np.dot(u, w))
    e = float(np.dot(v, w))
    D = a * c - b * b
    eps = 1e-12

    if D < eps:
        sN, sD = 0.0, 1.0
        tN, tD = e, c
    else:
        sN = b * e - c * d
        tN = a * e - b * d
        sD = tD = D
        if sN < 0.0:
            sN = 0.0
            tN = e
            tD = c
        elif sN > sD:
            sN = sD
            tN = e + b
            tD = c

    if tN < 0.0:
        tN = 0.0
        if -d < 0.0:
            sN = 0.0
        elif -d > a:
            sN = sD
        else:
            sN = -d
            sD = a
    elif tN > tD:
        tN = tD
        if (-d + b) < 0.0:
            sN = 0.0
        elif (-d + b) > a:
            sN = sD
        else:
            sN = -d + b
            sD = a

    sc = 0.0 if abs(sN) < eps else sN / sD
    tc = 0.0 if abs(tN) < eps else tN / tD
    diff = w + sc * u - tc * v
    return float(np.linalg.norm(diff))


class PiperKinematics:
    """Fast URDF-backed FK/IK + capsule geometry for single or dual PiPER arms."""

    def __init__(self, arm_ids=('arm1', 'arm2'), urdf_path=None, spacing_m=0.63, tcp_offset=DEFAULT_TCP_OFFSET):
        self.arm_ids = tuple(arm_ids)
        self.spacing_m = float(spacing_m)
        self.tcp_offset = np.array(tcp_offset, dtype=float)
        self.mounts, self.chains = _parse_urdf_arm_mounts(urdf_path, self.arm_ids, self.spacing_m)
        self._tcp_T = _transform(self.tcp_offset, (0.0, 0.0, 0.0))

    def forward(self, arm_id, joints_deg):
        """Return (ee_pos[3], ee_rot[3,3], link_points[N,3]) in shared world/base frame."""
        T = self.mounts[arm_id].copy()
        points = [T[:3, 3].copy()]
        for (xyz, rpy), deg in zip(self.chains[arm_id], joints_deg):
            T = T @ _transform(xyz, rpy) @ _rot_z(math.radians(deg))
            points.append(T[:3, 3].copy())
        T_tcp = T @ self._tcp_T
        points.append(T_tcp[:3, 3].copy())
        return T_tcp[:3, 3].copy(), T_tcp[:3, :3].copy(), points

    def capsules(self, arm_id, joints_deg):
        """Return 3 representative arm link capsules [(p_start, p_end, radius_m), ...]."""
        _, _, pts = self.forward(arm_id, joints_deg)
        # pts: [0]=base, [1]=J1, [2]=J2(shoulder), [3]=J3(elbow), [4]=J4(forearm), [5]=J5(wrist), [6]=J6, [7]=TCP
        return [
            (pts[2], pts[3], 0.038),  # upper arm
            (pts[3], pts[5], 0.032),  # forearm
            (pts[5], pts[7], 0.030),  # wrist + gripper
        ]

    def dual_arm_clearance(self, q_by_arm):
        """Minimum surface-to-surface capsule distance (meters) between any two arms."""
        ids = [a for a in self.arm_ids if a in q_by_arm]
        if len(ids) < 2:
            return float('inf')
        min_clear = float('inf')
        caps = {a: self.capsules(a, q_by_arm[a]) for a in ids}
        for i in range(len(ids)):
            for j in range(i + 1, len(ids)):
                for p1, p2, r1 in caps[ids[i]]:
                    for q1, q2, r2 in caps[ids[j]]:
                        dist = segment_distance(p1, p2, q1, q2) - (r1 + r2)
                        if dist < min_clear:
                            min_clear = dist
        return min_clear

    def min_table_z(self, arm_id, joints_deg):
        """Minimum height above the mounting plane across elbow, wrist, and TCP."""
        _, _, pts = self.forward(arm_id, joints_deg)
        return float(min(pts[3][2], pts[5][2], pts[6][2], pts[7][2]))

    def solve_ik(self, arm_id, target_xyz, q_init_deg, target_rpy=None, max_iter=80, pos_tol=0.003):
        """Damped-least-squares numerical IK with joint-limit projection.

        Returns (q_deg_list, pos_error_m, converged).
        """
        q = np.array(q_init_deg, dtype=float).copy()
        target_p = np.asarray(target_xyz, dtype=float)
        target_R = _rpy_matrix(*target_rpy) if target_rpy is not None else None
        lo = np.array([b[0] for b in LIMITS_DEG], dtype=float)
        hi = np.array([b[1] for b in LIMITS_DEG], dtype=float)
        q = np.clip(q, lo, hi)

        eps_rad = 1e-3
        eps_deg = math.degrees(eps_rad)
        damping = 0.04
        for _ in range(max_iter):
            p, R, _ = self.forward(arm_id, q)
            err_p = target_p - p
            if target_R is not None:
                R_err = target_R @ R.T
                err_r = 0.5 * np.array([
                    R_err[2, 1] - R_err[1, 2],
                    R_err[0, 2] - R_err[2, 0],
                    R_err[1, 0] - R_err[0, 1],
                ])
                err = np.concatenate([err_p, 0.25 * err_r])
                if np.linalg.norm(err_p) <= pos_tol and np.linalg.norm(err_r) <= 0.08:
                    return [round(float(v), 3) for v in q], float(np.linalg.norm(err_p)), True
            else:
                err = err_p
                if np.linalg.norm(err_p) <= pos_tol:
                    return [round(float(v), 3) for v in q], float(np.linalg.norm(err_p)), True

            # Compute Jacobian in meters / radian so damping is well-conditioned.
            J = np.zeros((len(err), 6), dtype=float)
            for k in range(6):
                q_pert = q.copy()
                q_pert[k] += eps_deg
                p2, R2, _ = self.forward(arm_id, q_pert)
                J[:3, k] = (p2 - p) / eps_rad
                if target_R is not None:
                    dR = R2 @ R.T
                    dr = 0.5 * np.array([dR[2, 1] - dR[1, 2], dR[0, 2] - dR[2, 0], dR[1, 0] - dR[0, 1]])
                    J[3:, k] = (0.25 * dr) / eps_rad

            A = J @ J.T + (damping ** 2) * np.eye(len(err))
            dq_rad = J.T @ np.linalg.solve(A, err)
            dq_deg = np.degrees(dq_rad)
            max_step = float(np.max(np.abs(dq_deg)))
            if max_step > 10.0:
                dq_deg *= 10.0 / max_step
            q = np.clip(q + dq_deg, lo, hi)

        p_final, _, _ = self.forward(arm_id, q)
        err_m = float(np.linalg.norm(target_p - p_final))
        return [round(float(v), 3) for v in q], err_m, err_m <= pos_tol * 2.5


class SafetyEnvelope:
    """Deterministic L1 safety filter placed immediately before hardware actuators."""

    def __init__(
        self,
        kinematics: PiperKinematics,
        max_joint_deg_per_sec=45.0,
        min_arm_clearance_m=0.04,
        table_z_min_m=0.015,
        max_gripper_effort_nm=1.0,
        safe_rest_j2_max_deg=10.0,
    ):
        self.kin = kinematics
        self.max_joint_deg_per_sec = float(max_joint_deg_per_sec)
        self.min_arm_clearance_m = float(min_arm_clearance_m)
        self.table_z_min_m = float(table_z_min_m)
        self.max_gripper_effort_nm = float(max_gripper_effort_nm)
        self.safe_rest_j2_max_deg = float(safe_rest_j2_max_deg)

    def facts(self):
        return {
            'limitsDeg': LIMITS_DEG,
            'maxJointDegPerSec': self.max_joint_deg_per_sec,
            'minArmClearanceM': self.min_arm_clearance_m,
            'tableZMinM': self.table_z_min_m,
            'maxGripperEffortNm': self.max_gripper_effort_nm,
            'safeState': 'hold_pose_and_grip',
        }

    def clamp_joints(self, joints_deg):
        clamped = []
        reasons = []
        for idx, (val, (lo, hi)) in enumerate(zip(joints_deg, LIMITS_DEG)):
            if not math.isfinite(val):
                raise ValueError(f'non-finite angle on J{idx + 1}')
            c = min(hi, max(lo, float(val)))
            if abs(c - val) > 1e-6:
                reasons.append(f'J{idx + 1} clamped to [{lo}, {hi}]')
            clamped.append(c)
        return clamped, reasons

    def filter_step(self, current_by_arm, proposed_by_arm, dt_s, allow_low_z=False):
        """Final unavoidable filter before CAN transmission.

        Clamps joint limits + velocity limits; if proposed step breaches dual-arm
        capsule clearance or table plane, holds affected arm at its safe current pose.
        Returns (safe_by_arm, notes, held_arms).
        """
        dt = max(0.005, min(0.25, float(dt_s)))
        max_delta = self.max_joint_deg_per_sec * dt
        candidate = {}
        notes = []
        held = set()

        for arm_id, cur in current_by_arm.items():
            raw = proposed_by_arm.get(arm_id, cur)
            clamped, c_notes = self.clamp_joints(raw)
            notes.extend(f'{arm_id}: {n}' for n in c_notes)
            step = []
            vel_clamped = False
            for c_val, t_val in zip(cur, clamped):
                diff = t_val - c_val
                if abs(diff) > max_delta:
                    diff = math.copysign(max_delta, diff)
                    vel_clamped = True
                step.append(c_val + diff)
            if vel_clamped:
                notes.append(f'{arm_id}: velocity clamped to {self.max_joint_deg_per_sec} deg/s')
            candidate[arm_id] = step

        # Table-plane guard
        if not allow_low_z:
            for arm_id in list(candidate.keys()):
                z_cand = self.kin.min_table_z(arm_id, candidate[arm_id])
                z_cur = self.kin.min_table_z(arm_id, current_by_arm[arm_id])
                if z_cand < self.table_z_min_m and z_cand < z_cur:
                    candidate[arm_id] = list(current_by_arm[arm_id])
                    held.add(arm_id)
                    notes.append(f'{arm_id}: table_z_min_m ({self.table_z_min_m:.3f}m) guard held pose')

        # Dual-arm capsule collision guard
        if len(candidate) >= 2:
            clear_cand = self.kin.dual_arm_clearance(candidate)
            clear_cur = self.kin.dual_arm_clearance(current_by_arm)
            if clear_cand < self.min_arm_clearance_m and clear_cand < clear_cur + 1e-4:
                for arm_id in candidate:
                    candidate[arm_id] = list(current_by_arm[arm_id])
                    held.add(arm_id)
                notes.append(
                    f'dual-arm capsule clearance {clear_cand:.3f}m < {self.min_arm_clearance_m:.3f}m; soft-held both arms'
                )

        return candidate, notes, sorted(held)

    def check_waypoints(self, start_by_arm, steps_by_arm, speed_pct=10):
        """Dry-run validation for check(plan): reachability, clearances, violations, ETA."""
        violations = []
        min_clear = float('inf')
        min_z = float('inf')
        total_deg = 0.0
        prev = dict(start_by_arm)
        for idx, step in enumerate(steps_by_arm):
            merged = dict(prev)
            for arm_id, pose in step.items():
                if len(pose) != 6 or any(not math.isfinite(v) for v in pose):
                    violations.append(f'step {idx + 1} {arm_id}: invalid 6-angle vector')
                    continue
                for j, (v, (lo, hi)) in enumerate(zip(pose, LIMITS_DEG)):
                    if not lo <= v <= hi:
                        violations.append(f'step {idx + 1} {arm_id} J{j + 1}={v:.1f} outside [{lo}, {hi}]')
                merged[arm_id] = list(pose)
                total_deg += max(abs(a - b) for a, b in zip(pose, prev[arm_id]))
                z_val = self.kin.min_table_z(arm_id, pose)
                min_z = min(min_z, z_val)
                if z_val < self.table_z_min_m:
                    violations.append(f'step {idx + 1} {arm_id}: height {z_val:.3f}m below tableZMinM {self.table_z_min_m:.3f}m')
            if len(merged) >= 2:
                c = self.kin.dual_arm_clearance(merged)
                min_clear = min(min_clear, c)
                if c < self.min_arm_clearance_m:
                    violations.append(f'step {idx + 1}: dual-arm clearance {c:.3f}m < {self.min_arm_clearance_m:.3f}m')
            prev = merged

        eff_vel = max(5.0, self.max_joint_deg_per_sec * (max(1, min(100, speed_pct)) / 30.0))
        eta_s = round(total_deg / eff_vel, 2)
        return {
            'reachable': len(violations) == 0,
            'minClearanceM': None if math.isinf(min_clear) else round(min_clear, 4),
            'tableClearanceM': None if math.isinf(min_z) else round(min_z, 4),
            'estimatedDurationS': eta_s,
            'violations': violations[:20],
        }

    def in_safe_rest_pose(self, state_by_arm):
        """Safety predicate required before clearing armStatus=1 via CAN reset (which briefly disables drives)."""
        for arm_id, st in state_by_arm.items():
            if st.get('fault', 0) != 0:
                return False, f'{arm_id} reports hardware fault code {st.get("fault")}'
            joints = st.get('jointsDeg') or []
            if len(joints) != 6:
                return False, f'{arm_id} missing valid 6-joint feedback'
            if joints[1] > self.safe_rest_j2_max_deg:
                return False, f'{arm_id} J2={joints[1]:.1f} deg exceeds safe low rest threshold ({self.safe_rest_j2_max_deg} deg)'
        return True, 'all arms fault-free and in safe low resting pose'
