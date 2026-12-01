"""Persistent ClawSpine v2 Body Daemon for PiPER dual-arm + RealSense D435.

Runs a single long-lived process holding CAN connections open at 100 Hz, enforcing the
deterministic L1 safety envelope immediately before hardware commands, scheduling goals
by atomic resource sets, evaluating local watches/reflexes (<10 ms), and speaking the
ClawSpine v2 Body Protocol over an NDJSON Unix Domain Socket.
"""
import argparse
import ast
import base64
import json
import math
import os
from pathlib import Path
import signal
import socket
import sys
import threading
import time
import uuid

_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from host_platform.host import capture_uvc_frame, default_can_interface
from kinematics import LIMITS_DEG, PiperKinematics, SafetyEnvelope

CORE_IDS = {0x2A1, 0x2A5, 0x2A6, 0x2A7}
MOTOR_IDS = set(range(0x261, 0x267))
GRIPPER_ID = 0x2A8
ALL_IDS = CORE_IDS | MOTOR_IDS | {GRIPPER_ID}


# ── Safe AST evaluator for declarative Watch expressions ──────────────────────

_BIN_OPS = {
    ast.Add: lambda a, b: a + b,
    ast.Sub: lambda a, b: a - b,
    ast.Mult: lambda a, b: a * b,
    ast.Div: lambda a, b: a / b,
}
_CMP_OPS = {
    ast.Lt: lambda a, b: a < b,
    ast.LtE: lambda a, b: a <= b,
    ast.Gt: lambda a, b: a > b,
    ast.GtE: lambda a, b: a >= b,
    ast.Eq: lambda a, b: a == b,
    ast.NotEq: lambda a, b: a != b,
}


def eval_watch_expr(expr: str, env: dict) -> bool:
    """Evaluate a restricted signal predicate safely (no arbitrary code execution)."""
    tree = ast.parse(expr, mode='eval')

    def _eval(node):
        if isinstance(node, ast.Expression):
            return _eval(node.body)
        if isinstance(node, ast.Constant):
            return node.value
        if isinstance(node, ast.Name):
            if node.id in ('abs', 'min', 'max'):
                return {'abs': abs, 'min': min, 'max': max}[node.id]
            return env[node.id]
        if isinstance(node, ast.Attribute):
            obj = _eval(node.value)
            return obj[node.attr] if isinstance(obj, dict) else getattr(obj, node.attr)
        if isinstance(node, ast.Subscript):
            obj = _eval(node.value)
            idx = _eval(node.slice)
            return obj[idx]
        if isinstance(node, ast.UnaryOp):
            val = _eval(node.operand)
            if isinstance(node.op, ast.USub):
                return -val
            if isinstance(node.op, ast.Not):
                return not val
            raise ValueError('unsupported unary op')
        if isinstance(node, ast.BinOp) and type(node.op) in _BIN_OPS:
            return _BIN_OPS[type(node.op)](_eval(node.left), _eval(node.right))
        if isinstance(node, ast.BoolOp):
            if isinstance(node.op, ast.And):
                return all(_eval(v) for v in node.values)
            if isinstance(node.op, ast.Or):
                return any(_eval(v) for v in node.values)
        if isinstance(node, ast.Compare):
            left = _eval(node.left)
            for op, right_node in zip(node.ops, node.comparators):
                right = _eval(right_node)
                if type(op) not in _CMP_OPS or not _CMP_OPS[type(op)](left, right):
                    return False
                left = right
            return True
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in ('abs', 'min', 'max'):
            fn = {'abs': abs, 'min': min, 'max': max}[node.func.id]
            return fn(*(_eval(a) for a in node.args))
        raise ValueError(f'unsupported watch syntax: {ast.dump(node)}')

    return bool(_eval(tree))


# ── Hardware & Mock Arm Backends ──────────────────────────────────────────────

class MockArmBackend:
    """Deterministic in-memory PiPER arm backend for offline & fault-injection tests."""

    def __init__(self, arm_id, initial_joints=None):
        self.arm_id = arm_id
        self.joints = list(initial_joints or [0.0, 2.0, -2.0, 0.0, 20.0, 0.0])
        self.enabled = [True] * 6
        self.control_mode = 1
        self.fault = 0
        self.arm_status = 0
        self.at_target = True
        self.gripper_width_mm = 30.0
        self.gripper_effort_nm = 0.0
        self.gripper_enabled = True
        self.gripper_fault = 0
        self.last_rx_t = time.monotonic()
        self.simulated_contact_width_mm = None  # optional obstacle width for grasp contact tests
        self.command_history = []
        self.estop_calls = 0
        self.connected = True
        self.connect_error = None

    def connect(self):
        self.last_rx_t = time.monotonic()

    def close(self):
        pass

    def poll(self):
        self.last_rx_t = time.monotonic()
        return self.read_state()

    def read_state(self):
        return {
            'jointsDeg': [round(v, 3) for v in self.joints],
            'enabled': list(self.enabled),
            'controlMode': self.control_mode,
            'atTarget': self.at_target,
            'fault': self.fault,
            'armStatus': self.arm_status,
            'gripper': {
                'widthMm': round(self.gripper_width_mm, 2),
                'effortNm': round(self.gripper_effort_nm, 3),
                'enabled': self.gripper_enabled,
                'faultBits': self.gripper_fault,
            },
        }

    def ensure_enabled(self):
        if self.fault != 0 or self.arm_status != 0:
            return False
        self.enabled = [True] * 6
        self.control_mode = 1
        return True

    def send_joints(self, target_deg, speed_pct):
        self.command_history.append(('joints', list(target_deg), speed_pct))
        if not all(self.enabled) or self.control_mode != 1 or self.arm_status != 0 or self.fault != 0:
            return
        # Move smoothly toward commanded setpoint
        self.joints = list(target_deg)
        self.at_target = True

    def send_gripper(self, width_mm, effort_nm, enable=True):
        self.command_history.append(('gripper', width_mm, effort_nm, enable))
        self.gripper_enabled = bool(enable)
        if not enable:
            self.gripper_effort_nm = 0.0
            return
        if self.simulated_contact_width_mm is not None and width_mm < self.simulated_contact_width_mm:
            self.gripper_width_mm = self.simulated_contact_width_mm
            self.gripper_effort_nm = effort_nm * 0.9
        else:
            self.gripper_width_mm = width_mm
            self.gripper_effort_nm = 0.02

    def clear_estop_and_standby(self):
        self.arm_status = 0
        self.enabled = [False] * 6
        self.control_mode = 0

    def hard_estop(self):
        self.estop_calls += 1
        self.arm_status = 1
        self.control_mode = 0


class RealCanArmBackend:
    """Persistent PiPER CAN arm connection (single open, continuous RX drain, 200ms silence check)."""

    def __init__(self, arm_id, interface, channel):
        self.arm_id = arm_id
        self.interface = interface
        self.channel = channel
        self._sdk = None
        self._bus = None
        self.connected = False
        self.connect_error = None
        self.last_rx_t = 0.0
        self._last_retry_t = 0.0
        self._state = {
            'jointsDeg': [0.0] * 6,
            'enabled': [False] * 6,
            'controlMode': 0,
            'atTarget': True,
            'fault': 0,
            'armStatus': 0,
            'connected': False,
            'gripper': {'widthMm': 0.0, 'effortNm': 0.0, 'enabled': False, 'faultBits': 0},
        }

    def connect(self):
        try:
            from piper_sdk import C_PiperInterface_V2
            arm = C_PiperInterface_V2(self.channel, can_auto_init=False)
            arm.CreateCanBus(self.channel, self.interface, 1000000, self.interface == 'socketcan')
            port = arm.GetCanBus()
            if port.recv_bus is None or port.send_bus is None:
                raise ConnectionError(f'Unable to open {self.interface} {self.channel} at 1 Mbit/s')
            self._sdk = arm
            self._bus = port
            self.connected = True
            self.connect_error = None
            self._state['connected'] = True
            # Initial warm-up read up to 2.0s to populate core + motor + gripper frames.
            seen = set()
            deadline = time.monotonic() + 2.0
            while not (CORE_IDS | MOTOR_IDS) <= seen and time.monotonic() < deadline:
                msg = port.recv_bus.recv(0.02)
                if self._ingest(msg):
                    seen.add(msg.arbitration_id)
            self._refresh_snapshot()
            return True
        except Exception as exc:
            self.close()
            self.connect_error = str(exc) or type(exc).__name__
            self._last_retry_t = time.monotonic()
            return False

    def close(self):
        self.connected = False
        self._state['connected'] = False
        if self._bus is not None:
            try:
                self._bus.Close()
            except Exception:
                pass
            self._bus = None
            self._sdk = None

    def _ingest(self, msg):
        if (msg is None or not msg.is_rx or msg.is_extended_id or msg.is_error_frame
                or msg.is_remote_frame or msg.dlc != 8 or msg.arbitration_id not in ALL_IDS):
            return False
        self.last_rx_t = time.monotonic()
        if msg.arbitration_id == GRIPPER_ID:
            status = msg.data[6]
            self._state['gripper'] = {
                'widthMm': round(int.from_bytes(msg.data[:4], 'big', signed=True) / 1000.0, 2),
                'effortNm': round(int.from_bytes(msg.data[4:6], 'big', signed=True) / 1000.0, 3),
                'enabled': bool(status & 0x40),
                'faultBits': status & 0x3F,
            }
        else:
            self._sdk.ParseCANFrame(msg)
        return True

    def _refresh_snapshot(self):
        j = self._sdk.GetArmJointMsgs().joint_state
        st = self._sdk.GetArmStatus().arm_status
        self._state.update(
            jointsDeg=[round(getattr(j, f'joint_{i}') / 1000.0, 3) for i in range(1, 7)],
            enabled=list(self._sdk.GetArmEnableStatus()),
            controlMode=st.ctrl_mode.value,
            atTarget=st.motion_status.value == 0,
            fault=st.err_code,
            armStatus=st.arm_status.value,
        )

    def poll(self):
        if self._bus is None:
            now = time.monotonic()
            if now - self._last_retry_t >= 1.5:
                self._last_retry_t = now
                self.connect()
            return self.read_state()
        try:
            for _ in range(512):
                msg = self._bus.recv(0.0)
                if msg is None:
                    break
                self._ingest(msg)
            self._refresh_snapshot()
        except Exception as exc:
            self.close()
            self.connect_error = str(exc) or type(exc).__name__
            self._last_retry_t = time.monotonic()
        return self.read_state()

    def read_state(self):
        return json.loads(json.dumps(self._state))

    def ensure_enabled(self):
        st = self.poll()
        if st['fault'] != 0 or st['armStatus'] != 0:
            return False
        if all(st['enabled']) and st['controlMode'] == 1:
            return True
        origin = tuple(round(v * 1000) for v in st['jointsDeg'])
        deadline = time.monotonic() + 3.0
        while time.monotonic() < deadline:
            self._sdk.MotionCtrl_2(1, 1, 5)
            self._sdk.JointCtrl(*origin)
            self._sdk.EnableArm(7)
            time.sleep(0.03)
            cur = self.poll()
            if all(cur['enabled']) and cur['controlMode'] == 1:
                return True
        return False

    def send_joints(self, target_deg, speed_pct):
        if self._sdk is None:
            return
        self._sdk.MotionCtrl_2(1, 1, max(1, min(100, int(speed_pct))))
        self._sdk.JointCtrl(*(round(v * 1000) for v in target_deg))

    def send_gripper(self, width_mm, effort_nm, enable=True):
        if self._sdk is None:
            return
        effort_raw = max(50, min(1000, round(effort_nm * 1000)))
        self._sdk.GripperCtrl(round(width_mm * 1000), effort_raw if enable else 0, 1 if enable else 0, 0)

    def clear_estop_and_standby(self):
        if self._sdk is None:
            return
        deadline = time.monotonic() + 4.0
        while time.monotonic() < deadline:
            self._sdk.MotionCtrl_1(2, 0, 0)
            self._sdk.DisableArm(7)
            self._sdk.MotionCtrl_2(0, 0, 0)
            time.sleep(0.04)
            cur = self.poll()
            if cur['armStatus'] == 0 and not any(cur['enabled']) and cur['controlMode'] == 0:
                return

    def hard_estop(self):
        if self._sdk is None:
            return
        self._sdk.MotionCtrl_1(1, 0, 0)


# ── Body Daemon Core (100 Hz control, atomic resource sets, L1 Envelope, Watches) ──

class PiperBodyDaemon:
    """ClawSpine v2 Body Protocol server for single or dual PiPER arms."""

    def __init__(
        self,
        robot_id,
        arms_backends,
        kinematics: PiperKinematics,
        envelope: SafetyEnvelope,
        serial=None,
        workspace=None,
        supervision='attended',
        tick_hz=100.0,
        silence_timeout_s=0.200,
    ):
        self.robot_id = robot_id
        self.arms = dict(arms_backends)
        self.arm_ids = list(self.arms.keys())
        self.kin = kinematics
        self.envelope = envelope
        self.serial = serial
        self.workspace = Path(workspace) if workspace else Path.home() / '.local/share/clawspine/piper/workspace'
        self.supervision = supervision
        self.tick_dt = 1.0 / float(tick_hz)
        self.silence_timeout_s = float(silence_timeout_s)

        self._lock = threading.RLock()
        self._running = False
        self._thread = None
        self._mode = 'READY'  # READY | HOLD | PAUSED | FAULT
        self._fault = None
        self._hold_reason = None

        self._epoch = 0
        self._seq = 0
        self._goals = {}           # goal_id -> dict
        self._resource_owner = {}  # resource -> goal_id
        self._hold_setpoints = {}  # arm_id -> 6-deg list (unowned-resource safe-state invariant!)
        self._hold_gripper = {}    # arm_id -> (widthMm, effortNm, enabled)
        self._watches = {}         # watch_id -> dict
        self._subscribers = []     # list of callbacks(event_dict)
        self._prev_arm_status = {} # for edge-triggered fault_cleared / fault events
        self._goal_conds = {}      # goal_id -> threading.Condition

    def start(self):
        for arm_id, backend in self.arms.items():
            backend.connect()
            st = backend.poll()
            self._hold_setpoints[arm_id] = list(st['jointsDeg'])
            g = st['gripper']
            self._hold_gripper[arm_id] = (g['widthMm'], max(0.15, g['effortNm']), g['enabled'])
            self._prev_arm_status[arm_id] = (st['armStatus'], st['fault'])
        self._sync_hardware_mode()
        self._running = True
        self._thread = threading.Thread(target=self._control_loop, name='piper-body-100hz', daemon=True)
        self._thread.start()

    def close(self):
        self._running = False
        if self._thread is not None:
            self._thread.join(timeout=2.0)
        for backend in self.arms.values():
            backend.close()

    def subscribe(self, cb):
        with self._lock:
            self._subscribers.append(cb)
        return lambda: self._unsubscribe(cb)

    def _unsubscribe(self, cb):
        with self._lock:
            if cb in self._subscribers:
                self._subscribers.remove(cb)

    def _emit(self, event_type, level, superseded_by, facts, goal_id=None, epoch=None, coalesce_key=None):
        with self._lock:
            self._seq += 1
            ev = {
                'type': event_type,
                'epoch': self._epoch if epoch is None else epoch,
                'seq': self._seq,
                't': int(time.time() * 1000),
                'level': level,
                'supersededBy': superseded_by,
                'facts': facts,
                'state': self.get_state(),
            }
            if goal_id is not None:
                ev['goalId'] = goal_id
            if coalesce_key is not None:
                ev['coalesceKey'] = coalesce_key
            subs = list(self._subscribers)
        for cb in subs:
            try:
                cb(ev)
            except Exception:
                pass

    def _arm_resource(self, arm_id):
        return f'{arm_id}_arm'

    def _gripper_resource(self, arm_id):
        return f'{arm_id}_gripper'

    def manifest(self):
        arm_enum = list(self.arm_ids)
        resources = []
        signals = []
        for a in arm_enum:
            resources.extend([self._arm_resource(a), self._gripper_resource(a)])
            signals.extend([
                {'name': f'{a}.gripper.widthMm', 'unit': 'mm', 'hz': 50},
                {'name': f'{a}.gripper.effortNm', 'unit': 'Nm', 'hz': 50},
                {'name': f'{a}.fault', 'unit': 'code', 'hz': 100},
                {'name': f'{a}.armStatus', 'unit': 'code', 'hz': 100},
            ])
        skills = [
            {
                'name': 'move_to',
                'description': 'Move one arm end-effector to a Cartesian target [x,y,z] (meters in base frame) or relative delta [dx,dy,dz] using built-in URDF IK and L1 collision envelope.',
                'params': {
                    'type': 'object',
                    'properties': {
                        'arm': {'type': 'string', 'enum': arm_enum},
                        'xyz': {'type': 'array', 'items': {'type': 'number'}, 'minItems': 3, 'maxItems': 3},
                        'relative': {'type': 'array', 'items': {'type': 'number'}, 'minItems': 3, 'maxItems': 3},
                        'rpy': {'type': 'array', 'items': {'type': 'number'}, 'minItems': 3, 'maxItems': 3},
                        'speed': {'type': 'integer', 'minimum': 1, 'maximum': 60},
                    },
                    'required': ['arm'],
                    'additionalProperties': False,
                },
                'resources': [self._arm_resource(a) for a in arm_enum],
                'defaultWaitMs': 15000,
                'onAttention': 'slow',
                'preemptible': 'anytime',
                'stage': 'stable',
            },
            {
                'name': 'grasp',
                'description': 'Close gripper toward targetWidthMm (0-70 mm) at bounded effort (0.05-1.0 Nm) with local <100ms contact detection.',
                'params': {
                    'type': 'object',
                    'properties': {
                        'arm': {'type': 'string', 'enum': arm_enum},
                        'targetWidthMm': {'type': 'number', 'minimum': 0, 'maximum': 70},
                        'effortNm': {'type': 'number', 'minimum': 0.05, 'maximum': 1.0},
                    },
                    'required': ['arm'],
                    'additionalProperties': False,
                },
                'resources': [self._gripper_resource(a) for a in arm_enum],
                'defaultWaitMs': 6000,
                'onAttention': 'continue',
                'preemptible': 'anytime',
                'stage': 'stable',
            },
            {
                'name': 'release',
                'description': 'Open gripper cleanly to widthMm (default 68 mm).',
                'params': {
                    'type': 'object',
                    'properties': {
                        'arm': {'type': 'string', 'enum': arm_enum},
                        'widthMm': {'type': 'number', 'minimum': 0, 'maximum': 70},
                        'effortNm': {'type': 'number', 'minimum': 0.05, 'maximum': 0.5},
                    },
                    'required': ['arm'],
                    'additionalProperties': False,
                },
                'resources': [self._gripper_resource(a) for a in arm_enum],
                'defaultWaitMs': 5000,
                'onAttention': 'continue',
                'preemptible': 'anytime',
                'stage': 'stable',
            },
            {
                'name': 'move_until_contact',
                'description': 'Guarded Cartesian linear move along direction [dx,dy,dz] up to maxDistanceM, stopping locally on resistance or envelope guard.',
                'params': {
                    'type': 'object',
                    'properties': {
                        'arm': {'type': 'string', 'enum': arm_enum},
                        'direction': {'type': 'array', 'items': {'type': 'number'}, 'minItems': 3, 'maxItems': 3},
                        'maxDistanceM': {'type': 'number', 'minimum': 0.005, 'maximum': 0.25},
                        'speed': {'type': 'integer', 'minimum': 1, 'maximum': 20},
                    },
                    'required': ['arm', 'direction', 'maxDistanceM'],
                    'additionalProperties': False,
                },
                'resources': [self._arm_resource(a) for a in arm_enum],
                'defaultWaitMs': 12000,
                'onAttention': 'slow',
                'preemptible': 'anytime',
                'stage': 'stable',
            },
            {
                'name': 'move_joints',
                'description': 'Low-level escape hatch: move one arm to six absolute joint angles (degrees), filtered by L1 envelope.',
                'params': {
                    'type': 'object',
                    'properties': {
                        'arm': {'type': 'string', 'enum': arm_enum},
                        'positions': {'type': 'array', 'items': {'type': 'number'}, 'minItems': 6, 'maxItems': 6},
                        'speed': {'type': 'integer', 'minimum': 1, 'maximum': 60},
                    },
                    'required': ['arm', 'positions'],
                    'additionalProperties': False,
                },
                'resources': [self._arm_resource(a) for a in arm_enum],
                'defaultWaitMs': 15000,
                'onAttention': 'slow',
                'preemptible': 'anytime',
                'stage': 'stable',
            },
        ]
        if len(arm_enum) >= 2:
            skills.append({
                'name': 'bimanual_trajectory',
                'description': 'Execute a synchronized dual-arm trajectory from a workspace JSON ({start, steps, speed}) or inline steps over the 100 Hz persistent CAN loop.',
                'params': {
                    'type': 'object',
                    'properties': {
                        'path': {'type': 'string'},
                        'steps': {'type': 'array', 'items': {'type': 'array'}},
                        'speed': {'type': 'integer', 'minimum': 1, 'maximum': 60},
                    },
                    'additionalProperties': False,
                },
                'resources': [self._arm_resource(arm_enum[0]), self._arm_resource(arm_enum[1])],
                'defaultWaitMs': 20000,
                'onAttention': 'slow',
                'preemptible': 'at_safe_point',
                'stage': 'stable',
            })
        return {
            'robotId': self.robot_id,
            'embodiment': 'piper-dual-arm' if len(arm_enum) >= 2 else 'piper-single-arm',
            'frames': ['world', 'base_link', 'camera_optical'],
            'cameras': ['rgb', 'depth', 'main'] if self.serial else [],
            'signals': signals,
            'resources': resources,
            'skills': skills,
            'envelope': self.envelope.facts(),
            'supervision': self.supervision,
        }

    def _sync_hardware_mode(self):
        states = {a: b.read_state() for a, b in self.arms.items()}
        offline = [a for a, b in self.arms.items() if getattr(b, 'connected', True) is False]
        if offline:
            was_offline = bool(self._fault and self._fault.get('offline'))
            reasons = ', '.join(f'{a}: {getattr(self.arms[a], "connect_error", None) or "disconnected"}' for a in offline)
            self._mode = 'FAULT'
            self._fault = {
                'clearable': False,
                'offline': True,
                'reason': f'Hardware offline ({reasons})',
                'needs': 'Connect USB-CAN and power on PiPER; daemon auto-reconnects every 1.5s.',
            }
            if not was_offline:
                self._emit('hardware.offline', 'interrupt', 'never', {'arms': offline})
            return
        if self._fault and self._fault.get('offline'):
            self._fault = None
            self._mode = 'READY'
            for a, st in states.items():
                self._hold_setpoints[a] = list(st['jointsDeg'])
                g = st['gripper']
                self._hold_gripper[a] = (g['widthMm'], max(0.15, g['effortNm']), g['enabled'])
            self._emit('hardware.connected', 'wake', 'never', {'arms': list(self.arm_ids)})

        for a, st in states.items():
            prev_status, prev_fault = self._prev_arm_status.get(a, (0, 0))
            cur_status, cur_fault = st['armStatus'], st['fault']
            if cur_fault != 0 and prev_fault == 0:
                self._mode = 'FAULT'
                self._fault = {'clearable': False, 'reason': f'{a} hardware fault code {cur_fault}', 'needs': 'Inspect physical controller and clear hardware fault.'}
                self._emit('hardware.fault', 'interrupt', 'never', {'arm': a, 'fault': cur_fault})
            elif cur_status == 1 and prev_status != 1:
                self._mode = 'FAULT'
                self._fault = {'clearable': True, 'reason': f'{a} reports armStatus=1 (controller E-stop)', 'needs': 'Confirm arms at safe low rest pose, then call resume().'}
                self._emit('hardware.estop', 'interrupt', 'never', {'arm': a, 'armStatus': 1})
            elif (prev_status == 1 and cur_status == 0 and cur_fault == 0) or (prev_fault != 0 and cur_fault == 0 and cur_status == 0):
                if all(s['fault'] == 0 and s['armStatus'] == 0 for s in states.values()):
                    self._mode = 'READY'
                    self._fault = None
                    self._emit('hardware.fault_cleared', 'wake', 'never', {'arm': a})
            self._prev_arm_status[a] = (cur_status, cur_fault)

        # Initial boot status check
        if any(s['fault'] != 0 for s in states.values()):
            bad = next((a for a, s in states.items() if s['fault'] != 0))
            self._mode = 'FAULT'
            self._fault = {'clearable': False, 'reason': f'{bad} hardware fault {states[bad]["fault"]}'}
        elif any(s['armStatus'] == 1 for s in states.values()):
            self._mode = 'FAULT'
            self._fault = {'clearable': True, 'reason': 'Controller armStatus=1 (clearable in safe low rest pose)'}

    def get_state(self):
        with self._lock:
            arms_digest = {}
            for a, b in self.arms.items():
                st = b.read_state()
                ee_pos, _, _ = self.kin.forward(a, st['jointsDeg'])
                arms_digest[a] = {
                    'connected': bool(getattr(b, 'connected', True)),
                    'jointsDeg': st['jointsDeg'],
                    'eeXyzM': [round(float(v), 4) for v in ee_pos],
                    'enabled': all(st['enabled']),
                    'controlMode': st['controlMode'],
                    'fault': st['fault'],
                    'armStatus': st['armStatus'],
                    'gripper': st['gripper'],
                }
            active = [
                {'id': g['id'], 'skill': g['skill'], 'resources': g['resources'], 'epoch': g['epoch'], 'status': g['status']}
                for g in self._goals.values() if g['status'] in ('accepted', 'running')
            ]
            out = {
                'mode': self._mode,
                'activeGoals': active,
                'digest': {
                    'arms': arms_digest,
                    **({'holdReason': self._hold_reason} if self._mode == 'HOLD' and self._hold_reason else {}),
                },
            }
            if self._fault:
                out['fault'] = dict(self._fault)
            return out

    def look(self, camera='main', find=None):
        images = []
        if self.serial:
            frames_path = Path.home() / '.local/share/clawspine/piper/realsense' / self.serial / 'frames.json'
            if frames_path.is_file():
                try:
                    pair = json.loads(frames_path.read_text(encoding='utf-8'))
                    if pair.get('serial') == self.serial and (time.time() * 1000 - pair.get('capturedAtMs', 0)) < 5000:
                        views = pair.get('views', {})
                        selected = [camera] if camera in views else (['rgb'] if 'rgb' in views else list(views.keys())[:1])
                        for stream in selected:
                            v = views[stream]
                            images.append({
                                'camera': stream,
                                'mediaType': v['mediaType'],
                                'dataBase64': v['data'],
                                'width': 640,
                                'height': 480,
                                'capturedAtMs': pair.get('capturedAtMs'),
                            })
                except Exception:
                    pass
            if not images and camera in ('main', 'ir'):
                try:
                    raw = capture_uvc_frame(self.serial)
                    images.append({
                        'camera': 'ir',
                        'mediaType': 'image/jpeg',
                        'dataBase64': base64.b64encode(raw).decode('ascii'),
                        'width': 640,
                        'height': 480,
                        'capturedAtMs': int(time.time() * 1000),
                    })
                except Exception:
                    pass
        return {'state': self.get_state(), 'images': images, 'details': {'findRequested': find} if find else {}}

    def check(self, plan):
        skill = plan.get('skill')
        params = plan.get('params') or {}
        with self._lock:
            cur_by_arm = {a: list(b.read_state()['jointsDeg']) for a, b in self.arms.items()}
        if skill == 'move_joints':
            arm = params.get('arm')
            pos = params.get('positions') or []
            if arm not in cur_by_arm:
                return {'reachable': False, 'violations': [f'unknown arm {arm}']}
            return self.envelope.check_waypoints(cur_by_arm, [{arm: pos}], params.get('speed', 15))
        if skill == 'move_to':
            arm = params.get('arm')
            if arm not in cur_by_arm:
                return {'reachable': False, 'violations': [f'unknown arm {arm}']}
            ee_cur, _, _ = self.kin.forward(arm, cur_by_arm[arm])
            if 'xyz' in params:
                target_xyz = params['xyz']
            elif 'relative' in params:
                target_xyz = [float(ee_cur[i]) + float(params['relative'][i]) for i in range(3)]
            else:
                return {'reachable': False, 'violations': ['move_to requires xyz or relative']}
            q_sol, err_m, ok = self.kin.solve_ik(arm, target_xyz, cur_by_arm[arm], params.get('rpy'))
            res = self.envelope.check_waypoints(cur_by_arm, [{arm: q_sol}], params.get('speed', 15))
            if not ok:
                res['reachable'] = False
                res['violations'].append(f'IK residual {err_m:.4f}m exceeds tolerance')
            res['details'] = {'ikSolutionDeg': q_sol, 'ikErrorM': round(err_m, 4)}
            return res
        if skill == 'bimanual_trajectory':
            steps, speed = self._load_bimanual_steps(params)
            if not steps:
                return {'reachable': False, 'violations': ['empty trajectory steps']}
            mapped = [{self.arm_ids[0]: pair[0], self.arm_ids[1]: pair[1]} for pair in steps]
            return self.envelope.check_waypoints(cur_by_arm, mapped, speed)
        return {'reachable': True, 'violations': [], 'estimatedDurationS': 2.0}

    def _load_bimanual_steps(self, params):
        if 'path' in params and params['path']:
            p = (self.workspace / params['path']).resolve()
            data = json.loads(p.read_text(encoding='utf-8'))
            return data.get('steps') or [], int(params.get('speed') or data.get('speed') or 10)
        return params.get('steps') or [], int(params.get('speed') or 10)

    def _goal_resources(self, skill, params):
        if skill == 'bimanual_trajectory':
            return [self._arm_resource(self.arm_ids[0]), self._arm_resource(self.arm_ids[1])]
        arm = params.get('arm') or self.arm_ids[0]
        if skill in ('grasp', 'release'):
            return [self._gripper_resource(arm)]
        return [self._arm_resource(arm)]

    def start_goal(self, skill, params, deadline_ms=None):
        with self._lock:
            if self._mode == 'PAUSED':
                raise RuntimeError('Body is PAUSED by human; wait for human resume.')
            if self._mode == 'FAULT':
                raise RuntimeError(f'Body is in FAULT: {(self._fault or {}).get("reason", "unknown")}')
            # Auto-clear HOLD on new healthy motion command (User Decision #1).
            if self._mode == 'HOLD':
                self._mode = 'READY'
                self._hold_reason = None

            resources = self._goal_resources(skill, params)
            # Ensure required arms are enabled before running arm goals.
            for res in resources:
                if res.endswith('_arm'):
                    arm_id = res[:-4]
                    if not self.arms[arm_id].ensure_enabled():
                        raise RuntimeError(f'{arm_id} could not enter enabled CAN mode (check hardware status)')

            # Atomic resource-set preemption: preempt any overlapping goals while unowned arms keep holding pose!
            overlapping = {self._resource_owner[r] for r in resources if r in self._resource_owner}
            for old_id in overlapping:
                self._finish_goal_locked(old_id, 'preempted', error='preempted by newer goal')

            # Prepare skill execution state before releasing lock.
            goal_state = self._prepare_skill_locked(skill, params)
            self._epoch += 1
            goal_id = f'g-{uuid.uuid4().hex[:8]}'
            goal = {
                'id': goal_id,
                'skill': skill,
                'params': params,
                'resources': resources,
                'epoch': self._epoch,
                'deadlineMs': deadline_ms,
                'status': 'running',
                'speedScale': 1.0,
                'startedAt': time.monotonic(),
                'lastProgressEmit': time.monotonic(),
                'exec': goal_state,
            }
            self._goals[goal_id] = goal
            self._goal_conds[goal_id] = threading.Condition(self._lock)
            for r in resources:
                self._resource_owner[r] = goal_id
            return self._public_goal(goal)

    def _prepare_skill_locked(self, skill, params):
        if skill == 'move_joints':
            arm = params['arm']
            pos, _ = self.envelope.clamp_joints(params['positions'])
            return {'kind': 'joint_waypoints', 'arms': [arm], 'steps': [{arm: pos}], 'index': 0, 'speed': int(params.get('speed', 15)), 'allowLowZ': False}
        if skill == 'move_to':
            arm = params['arm']
            cur = self.arms[arm].read_state()['jointsDeg']
            ee_cur, _, _ = self.kin.forward(arm, cur)
            if 'xyz' in params:
                target_xyz = params['xyz']
            elif 'relative' in params:
                target_xyz = [float(ee_cur[i]) + float(params['relative'][i]) for i in range(3)]
            else:
                raise ValueError('move_to requires xyz or relative')
            q_sol, err_m, ok = self.kin.solve_ik(arm, target_xyz, cur, params.get('rpy'))
            if not ok:
                raise ValueError(f'Target unreachable by IK (residual {err_m:.4f}m)')
            return {'kind': 'joint_waypoints', 'arms': [arm], 'steps': [{arm: q_sol}], 'index': 0, 'speed': int(params.get('speed', 15)), 'allowLowZ': False}
        if skill == 'move_until_contact':
            arm = params['arm']
            cur = self.arms[arm].read_state()['jointsDeg']
            ee_cur, _, _ = self.kin.forward(arm, cur)
            d = [float(v) for v in params['direction']]
            norm = math.sqrt(sum(v * v for v in d)) or 1.0
            unit = [v / norm for v in d]
            dist = float(params['maxDistanceM'])
            n_steps = max(2, int(math.ceil(dist / 0.01)))
            steps = []
            q_prev = cur
            for k in range(1, n_steps + 1):
                frac = k / n_steps
                pt = [float(ee_cur[i]) + unit[i] * dist * frac for i in range(3)]
                q_next, _, ok = self.kin.solve_ik(arm, pt, q_prev)
                if not ok:
                    break
                steps.append({arm: q_next})
                q_prev = q_next
            if not steps:
                raise ValueError('move_until_contact path unreachable')
            return {'kind': 'joint_waypoints', 'arms': [arm], 'steps': steps, 'index': 0, 'speed': int(params.get('speed', 8)), 'allowLowZ': True, 'contactGuarded': True}
        if skill == 'bimanual_trajectory':
            steps, speed = self._load_bimanual_steps(params)
            if not steps:
                raise ValueError('trajectory steps cannot be empty')
            mapped = [{self.arm_ids[0]: pair[0], self.arm_ids[1]: pair[1]} for pair in steps]
            return {'kind': 'joint_waypoints', 'arms': self.arm_ids[:2], 'steps': mapped, 'index': 0, 'speed': speed, 'allowLowZ': False}
        if skill == 'grasp':
            arm = params['arm']
            return {
                'kind': 'gripper',
                'arm': arm,
                'targetWidthMm': float(params.get('targetWidthMm', 5.0)),
                'effortNm': min(self.envelope.max_gripper_effort_nm, float(params.get('effortNm', 0.35))),
                'detectContact': True,
                'contactSince': None,
                'contactWidth': None,
            }
        if skill == 'release':
            arm = params['arm']
            return {
                'kind': 'gripper',
                'arm': arm,
                'targetWidthMm': float(params.get('widthMm', 68.0)),
                'effortNm': min(self.envelope.max_gripper_effort_nm, float(params.get('effortNm', 0.2))),
                'detectContact': False,
                'contactSince': None,
                'contactWidth': None,
            }
        raise ValueError(f'Unknown skill {skill}')

    def _public_goal(self, goal):
        out = {
            'id': goal['id'],
            'skill': goal['skill'],
            'params': goal['params'],
            'resources': goal['resources'],
            'epoch': goal['epoch'],
            'status': goal['status'],
        }
        if goal.get('result') is not None:
            out['result'] = goal['result']
        if goal.get('error') is not None:
            out['error'] = goal['error']
        return out

    def _finish_goal_locked(self, goal_id, status, result=None, error=None):
        goal = self._goals.get(goal_id)
        if not goal or goal['status'] not in ('accepted', 'running'):
            return
        goal['status'] = status
        if result is not None:
            goal['result'] = result
        if error is not None:
            goal['error'] = error
        for r in goal['resources']:
            if self._resource_owner.get(r) == goal_id:
                del self._resource_owner[r]
                # Unowned resource holds current safe measured pose / grip immediately.
                if r.endswith('_arm'):
                    a = r[:-4]
                    self._hold_setpoints[a] = list(self.arms[a].read_state()['jointsDeg'])
        cond = self._goal_conds.get(goal_id)
        if cond is not None:
            cond.notify_all()

        ev_type = {
            'succeeded': 'goal.completed',
            'failed': 'goal.failed',
            'preempted': 'goal.preempted',
            'held': 'goal.held',
        }.get(status, 'goal.completed')
        level = 'interrupt' if status in ('failed', 'held') else 'wake'
        self._emit(ev_type, level, 'never' if status == 'failed' else 'goal_end',
                   {'skill': goal['skill'], 'status': status, **({'error': error} if error else {}), **({'result': result} if result else {})},
                   goal_id=goal_id, epoch=goal['epoch'])

    def await_goal(self, goal_id, wait_ms):
        deadline = time.monotonic() + max(0.05, wait_ms / 1000.0)
        with self._lock:
            goal = self._goals.get(goal_id)
            if not goal:
                raise KeyError(f'unknown goal {goal_id}')
            cond = self._goal_conds[goal_id]
            while goal['status'] in ('accepted', 'running'):
                rem = deadline - time.monotonic()
                if rem <= 0:
                    return {'goal': self._public_goal(goal), 'state': self.get_state(), 'waitEndedBy': 'timeout'}
                cond.wait(timeout=min(0.1, rem))
            return {'goal': self._public_goal(goal), 'state': self.get_state(), 'waitEndedBy': 'completed'}

    def cancel_goal(self, goal_id):
        with self._lock:
            self._finish_goal_locked(goal_id, 'held', error='cancelled')
            if self._mode == 'READY':
                self._mode = 'HOLD'
                self._hold_reason = f'goal {goal_id} cancelled'
            return self.get_state()

    def attention(self, goal_id, policy):
        with self._lock:
            goal = self._goals.get(goal_id)
            if goal and goal['status'] in ('accepted', 'running') and policy == 'slow':
                goal['speedScale'] = 0.35
            return self.get_state()

    def stop(self, scope=None, reason='stop requested', hard=False, source='agent'):
        with self._lock:
            if source == 'human' or hard:
                self._mode = 'PAUSED'
                self._hold_reason = reason
            elif self._mode == 'READY':
                self._mode = 'HOLD'
                self._hold_reason = reason
            # Record current measured poses as soft hold targets (never drops arms!).
            for a, b in self.arms.items():
                self._hold_setpoints[a] = list(b.read_state()['jointsDeg'])
            target_res = set(scope) if scope else set(self._resource_owner.keys())
            affected = {self._resource_owner[r] for r in target_res if r in self._resource_owner}
            for gid in affected:
                self._finish_goal_locked(gid, 'held', error=reason)
            return self.get_state()

    def resume(self, authorized_by_human=False, reason='resume'):
        with self._lock:
            if self._mode == 'READY':
                return self.get_state()
            if self._mode == 'HOLD':
                self._mode = 'READY'
                self._hold_reason = None
                return self.get_state()
            if self._mode == 'PAUSED':
                if not authorized_by_human:
                    raise PermissionError('PAUSED requires explicit human authorization')
                self._mode = 'READY'
                self._hold_reason = None
                return self.get_state()
            if self._mode == 'FAULT':
                if not (self._fault and self._fault.get('clearable')):
                    raise RuntimeError(f'Hard FAULT cannot be cleared by software: {(self._fault or {}).get("reason")}')
                if not authorized_by_human:
                    raise PermissionError('Clearing armStatus=1 requires explicit human authorization')
                states = {a: b.poll() for a, b in self.arms.items()}
                ok, msg = self.envelope.in_safe_rest_pose(states)
                if not ok:
                    raise RuntimeError(f'Safety predicate denied software reset: {msg}')
                for b in self.arms.values():
                    b.clear_estop_and_standby()
                self._mode = 'READY'
                self._fault = None
                self._hold_reason = None
                return self.get_state()
            return self.get_state()

    def add_watch(self, spec):
        # Validate syntax upfront.
        ast.parse(spec['when'], mode='eval')
        with self._lock:
            wid = str(spec['id'])
            self._watches[wid] = {
                'id': wid,
                'when': spec['when'],
                'forS': float(spec.get('forMs', 0)) / 1000.0,
                'once': bool(spec.get('once', True)),
                'expiresAt': (time.monotonic() + float(spec['ttlMs']) / 1000.0) if spec.get('ttlMs') else None,
                'do': spec.get('do'),
                'trueSince': None,
            }
            return {'id': wid}

    def remove_watch(self, wid):
        with self._lock:
            removed = self._watches.pop(str(wid), None) is not None
            return {'removed': removed}

    # ── 100 Hz deterministic loop ─────────────────────────────────────────────

    def _control_loop(self):
        last_tick = time.monotonic()
        while self._running:
            now = time.monotonic()
            dt = max(0.005, now - last_tick)
            last_tick = now
            try:
                self._step_once(now, dt)
            except Exception as exc:
                with self._lock:
                    self._mode = 'HOLD'
                    self._hold_reason = f'control tick exception: {exc}'
            elapsed = time.monotonic() - now
            sleep_s = self.tick_dt - elapsed
            if sleep_s > 0:
                time.sleep(sleep_s)

    def _step_once(self, now, dt):
        with self._lock:
            states = {a: b.poll() for a, b in self.arms.items()}
            self._sync_hardware_mode()

            # Check 200ms continuous CAN silence watchdog during active motion.
            if self._resource_owner:
                for a, b in self.arms.items():
                    if b.last_rx_t > 0 and (now - b.last_rx_t) >= self.silence_timeout_s:
                        self.stop(reason=f'{a}: CAN silent for >= {round(self.silence_timeout_s * 1000)}ms', hard=False, source='agent')
                        return

            # Evaluate declarative Watches at 100 Hz (local reflex `do` fires in <10ms!).
            self._eval_watches_locked(now, states)

            if self._mode in ('PAUSED', 'FAULT'):
                return

            cur_by_arm = {a: list(states[a]['jointsDeg']) for a in self.arm_ids}
            proposed_by_arm = {a: list(self._hold_setpoints[a]) for a in self.arm_ids}
            speed_by_arm = {a: 5 for a in self.arm_ids}
            allow_low_z = False

            # Advance all active Goals
            for gid in list(self._goals.keys()):
                g = self._goals[gid]
                if g['status'] != 'running':
                    continue
                ex = g['exec']
                if ex['kind'] == 'joint_waypoints':
                    idx = ex['index']
                    step_targets = ex['steps'][idx]
                    is_last = idx == len(ex['steps']) - 1
                    tol = 0.8 if is_last else 1.8
                    allow_low_z = allow_low_z or bool(ex.get('allowLowZ'))
                    eff_speed = max(2, int(round(ex['speed'] * g.get('speedScale', 1.0))))
                    for a, tgt in step_targets.items():
                        proposed_by_arm[a] = list(tgt)
                        speed_by_arm[a] = eff_speed
                    # Check arrival
                    if all(max(abs(c - t) for c, t in zip(cur_by_arm[a], tgt)) <= tol for a, tgt in step_targets.items()):
                        if is_last:
                            for a, tgt in step_targets.items():
                                self._hold_setpoints[a] = list(cur_by_arm[a])
                            self._finish_goal_locked(gid, 'succeeded', result={'completedSteps': len(ex['steps']), 'finalJoints': {a: cur_by_arm[a] for a in step_targets}})
                        else:
                            ex['index'] += 1
                            if now - g['lastProgressEmit'] >= 1.0:
                                g['lastProgressEmit'] = now
                                self._emit('goal.progress', 'ambient', 'goal_end',
                                           {'step': ex['index'], 'total': len(ex['steps'])},
                                           goal_id=gid, epoch=g['epoch'], coalesce_key=f'progress:{gid}')
                elif ex['kind'] == 'gripper':
                    arm = ex['arm']
                    g_st = states[arm]['gripper']
                    self.arms[arm].send_gripper(ex['targetWidthMm'], ex['effortNm'], enable=True)
                    self._hold_gripper[arm] = (ex['targetWidthMm'], ex['effortNm'], True)
                    rem = g_st['widthMm'] - ex['targetWidthMm']
                    if abs(rem) <= 0.6 and g_st['enabled']:
                        self._finish_goal_locked(gid, 'succeeded', result={'widthMm': g_st['widthMm'], 'effortNm': g_st['effortNm'], 'contactIndicated': False})
                    elif ex['detectContact'] and rem > 0.6 and abs(g_st['effortNm']) >= ex['effortNm'] * 0.7:
                        if ex['contactSince'] is None or abs(g_st['widthMm'] - (ex['contactWidth'] or 0.0)) > 0.4:
                            ex['contactSince'] = now
                            ex['contactWidth'] = g_st['widthMm']
                        elif now - ex['contactSince'] >= 0.12:
                            self._hold_gripper[arm] = (g_st['widthMm'], ex['effortNm'], True)
                            self.arms[arm].send_gripper(g_st['widthMm'], ex['effortNm'], enable=True)
                            self._finish_goal_locked(gid, 'succeeded', result={'widthMm': g_st['widthMm'], 'effortNm': g_st['effortNm'], 'contactIndicated': True})
                    elif now - g['startedAt'] > 5.0:
                        self._finish_goal_locked(gid, 'held', error='gripper did not settle within 5s')

            # Pass ALL arm proposals through the unavoidable L1 Safety Envelope!
            has_arm_goal = any(r.endswith('_arm') for r in self._resource_owner)
            if has_arm_goal:
                safe_by_arm, notes, held_arms = self.envelope.filter_step(cur_by_arm, proposed_by_arm, dt, allow_low_z=allow_low_z)
                if held_arms:
                    # Envelope intercepted collision or table violation -> soft hold owning goal(s), never crash!
                    self._mode = 'HOLD'
                    self._hold_reason = '; '.join(notes)
                    for a in held_arms:
                        self._hold_setpoints[a] = list(cur_by_arm[a])
                        owner = self._resource_owner.get(self._arm_resource(a))
                        if owner:
                            self._finish_goal_locked(owner, 'held', error='; '.join(notes))
                for a in self.arm_ids:
                    if self._arm_resource(a) in self._resource_owner:
                        self.arms[a].send_joints(safe_by_arm[a], speed_by_arm[a])

    def _eval_watches_locked(self, now, states):
        for wid in list(self._watches.keys()):
            w = self._watches[wid]
            if w['expiresAt'] is not None and now >= w['expiresAt']:
                del self._watches[wid]
                continue
            try:
                matched = eval_watch_expr(w['when'], states)
            except Exception:
                matched = False
            if matched:
                if w['trueSince'] is None:
                    w['trueSince'] = now
                if now - w['trueSince'] >= w['forS']:
                    action = w.get('do')
                    if action == 'hold':
                        self.stop(reason=f'watch:{wid}', hard=False, source='agent')
                    elif action == 'slow':
                        for g in self._goals.values():
                            if g['status'] == 'running':
                                g['speedScale'] = 0.35
                    self._emit(
                        'watch.triggered',
                        'interrupt' if action else 'wake',
                        'never',
                        {'watchId': wid, 'when': w['when'], 'reflexApplied': action},
                    )
                    if w['once']:
                        del self._watches[wid]
                    else:
                        w['trueSince'] = None
            else:
                w['trueSince'] = None


# ── NDJSON Unix Domain Socket Server ──────────────────────────────────────────

class UdsBodyServer:
    """Line-delimited JSON RPC + server-pushed event stream over a Unix Domain Socket."""

    def __init__(self, daemon: PiperBodyDaemon, socket_path: str):
        self.daemon = daemon
        self.socket_path = Path(socket_path)
        self._sock = None
        self._clients = {}  # conn -> threading.Lock (prevents interleaved NDJSON frames)
        self._clients_lock = threading.Lock()
        self._unsub = self.daemon.subscribe(self._broadcast_event)

    def _send_line(self, conn, payload: bytes):
        with self._clients_lock:
            lock = self._clients.get(conn)
        if lock is None:
            return False
        try:
            with lock:
                conn.sendall(payload)
            return True
        except OSError:
            return False

    def _broadcast_event(self, event):
        line = (json.dumps({'event': event}, allow_nan=False) + '\n').encode('utf-8')
        with self._clients_lock:
            items = list(self._clients.items())
        dead = []
        for conn, lock in items:
            try:
                with lock:
                    conn.sendall(line)
            except OSError:
                dead.append(conn)
        if dead:
            with self._clients_lock:
                for conn in dead:
                    self._clients.pop(conn, None)

    def _dispatch(self, method, params):
        if method == 'manifest':
            return self.daemon.manifest()
        if method == 'state':
            return self.daemon.get_state()
        if method == 'look':
            return self.daemon.look(params.get('camera', 'main'), params.get('find'))
        if method == 'check':
            return self.daemon.check(params)
        if method == 'startGoal':
            return self.daemon.start_goal(params['skill'], params.get('params') or {}, params.get('deadlineMs'))
        if method == 'awaitGoal':
            return self.daemon.await_goal(params['goalId'], int(params.get('waitMs', 15000)))
        if method == 'cancelGoal':
            return self.daemon.cancel_goal(params['goalId'])
        if method == 'attention':
            return self.daemon.attention(params['goalId'], params.get('policy', 'slow'))
        if method == 'stop':
            return self.daemon.stop(params.get('scope'), params.get('reason', 'stop'), bool(params.get('hard', False)), params.get('source', 'agent'))
        if method == 'resume':
            return self.daemon.resume(bool(params.get('authorizedByHuman', False)), params.get('reason', 'resume'))
        if method == 'watch':
            return self.daemon.add_watch(params)
        if method == 'unwatch':
            return self.daemon.remove_watch(params['id'])
        raise ValueError(f'Unknown Body Protocol method: {method}')

    def _handle_client(self, conn):
        with self._clients_lock:
            self._clients[conn] = threading.Lock()
        buf = b''
        try:
            while True:
                chunk = conn.recv(65536)
                if not chunk:
                    break
                buf += chunk
                while b'\n' in buf:
                    raw_line, buf = buf.split(b'\n', 1)
                    if not raw_line.strip():
                        continue
                    req = json.loads(raw_line.decode('utf-8'))
                    req_id = req.get('id')
                    # Run awaitGoal in a worker thread so other RPCs/events stay non-blocking!
                    def _run(r=req, rid=req_id):
                        try:
                            res = self._dispatch(r['method'], r.get('params') or {})
                            reply = {'id': rid, 'ok': True, 'result': res}
                        except Exception as exc:
                            reply = {'id': rid, 'ok': False, 'error': str(exc) or type(exc).__name__}
                        self._send_line(conn, (json.dumps(reply, allow_nan=False) + '\n').encode('utf-8'))
                    threading.Thread(target=_run, daemon=True).start()
        finally:
            with self._clients_lock:
                self._clients.pop(conn, None)
            try:
                conn.close()
            except OSError:
                pass

    def serve_forever(self):
        self.socket_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.socket_path.unlink(missing_ok=True)
        self._sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._sock.bind(str(self.socket_path))
        os.chmod(self.socket_path, 0o600)
        self._sock.listen(8)
        self._sock.settimeout(0.5)
        while self.daemon._running:
            try:
                conn, _ = self._sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(target=self._handle_client, args=(conn,), daemon=True).start()

    def close(self):
        self._unsub()
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass
        self.socket_path.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description='Persistent ClawSpine v2 PiPER Body Daemon')
    parser.add_argument('--socket', required=True, help='Unix domain socket path')
    parser.add_argument('--robot-id', required=True)
    parser.add_argument('--arms-json', required=True, help='JSON mapping armId -> CAN channel')
    parser.add_argument('--interface', default=default_can_interface(), choices=['candle', 'socketcan'])
    parser.add_argument('--serial', default='')
    parser.add_argument('--urdf', default='')
    parser.add_argument('--spacing-m', type=float, default=0.63)
    parser.add_argument('--workspace', default='')
    parser.add_argument('--mock', action='store_true', help='Use in-memory mock PiPER arms (offline tests)')
    args = parser.parse_args()

    arms_map = json.loads(args.arms_json)
    arm_ids = list(arms_map.keys())
    kin = PiperKinematics(arm_ids=arm_ids, urdf_path=args.urdf or None, spacing_m=args.spacing_m)
    env = SafetyEnvelope(kin)
    if args.mock:
        backends = {a: MockArmBackend(a) for a in arm_ids}
    else:
        backends = {a: RealCanArmBackend(a, args.interface, ch) for a, ch in arms_map.items()}

    daemon = PiperBodyDaemon(
        robot_id=args.robot_id,
        arms_backends=backends,
        kinematics=kin,
        envelope=env,
        serial=args.serial or None,
        workspace=args.workspace or None,
    )
    daemon.start()
    server = UdsBodyServer(daemon, args.socket)

    def _shutdown(_sig, _frame):
        daemon._running = False

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)
    try:
        server.serve_forever()
    finally:
        server.close()
        daemon.close()


if __name__ == '__main__':
    main()
