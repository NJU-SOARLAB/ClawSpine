"""One PiPER CAN transaction. JSON on stdout, native SDK diagnostics on stderr."""
import argparse
from contextlib import ExitStack, contextmanager
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import signal
import sys
import threading
import time
from statistics import median

import can
from piper_sdk import C_PiperInterface_V2

# V2 status and the three joint pairs (high-rate), plus each motor's enable bit (low-rate).
CORE_REQUIRED = {0x2A1, 0x2A5, 0x2A6, 0x2A7}
REQUIRED = CORE_REQUIRED | set(range(0x261, 0x267))
LIMITS = [(-150, 150), (0, 180), (-170, 0), (-100, 100), (-70, 70), (-120, 120)]


class AdmissionError(ValueError):
    """The controller declined the operation before any motion command."""


@contextmanager
def connected(interface, channel):
    lock_dir = Path.home() / '.cache/clawspine/piper'
    lock_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    key = hashlib.sha256(f'{interface}:{channel}'.encode()).hexdigest()
    with (lock_dir / key).open('a') as lock:
        deadline = time.monotonic() + 1
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(.03)
        arm = C_PiperInterface_V2(channel, can_auto_init=False)
        arm.CreateCanBus(channel, interface, 1000000, interface == 'socketcan')
        port = arm.GetCanBus()
        try:
            if port.recv_bus is None or port.send_bus is None:
                raise ConnectionError(f'Unable to open {interface} {channel} at 1 Mbit/s')
            yield arm
        finally:
            port.Close()


def snapshot(arm):
    j = arm.GetArmJointMsgs().joint_state
    state = arm.GetArmStatus().arm_status
    return dict(jointsDeg=[getattr(j, f'joint_{i}') / 1000 for i in range(1, 7)],
                enabled=arm.GetArmEnableStatus(), controlMode=state.ctrl_mode.value,
                atTarget=state.motion_status.value == 0, fault=state.err_code, armStatus=state.arm_status.value)


def observe(arm, deadline=None, require_all=True, silence_timeout=0.200):
    started = time.monotonic()
    operation_deadline = deadline if deadline is not None else math.inf
    window = 2.0 if require_all else 1.0
    deadline = min(operation_deadline, started + window)
    needed = REQUIRED if require_all else CORE_REQUIRED
    seen = set()
    last_valid = started
    while not needed <= seen and time.monotonic() < deadline:
        now = time.monotonic()
        remaining = min(deadline - now, silence_timeout - (now - last_valid))
        if remaining <= 0:
            break
        msg = arm.GetCanBus().recv_bus.recv(min(.05, remaining))
        received = time.monotonic()
        if received - last_valid >= silence_timeout or received > deadline:
            break
        if (msg is not None and msg.is_rx and not msg.is_extended_id and not msg.is_error_frame
                and not msg.is_remote_frame and msg.dlc == 8 and msg.arbitration_id in REQUIRED):
            arm.ParseCANFrame(msg)
            seen.add(msg.arbitration_id)
            last_valid = received
    if not needed <= seen:
        limit = 'operation deadline' if operation_deadline < started + window else 'feedback window'
        if time.monotonic() - last_valid >= silence_timeout:
            limit = f'{round(silence_timeout * 1000)} ms without valid feedback'
        missing = ', '.join(hex(frame) for frame in sorted(needed - seen))
        raise TimeoutError(f'Incomplete PiPER feedback after {time.monotonic()-started:.3f}s '
                           f'({limit}, {len(seen & needed)}/{len(needed)} IDs, missing {missing})')
    return snapshot(arm)


def fresh_gripper(arm, timeout=.06):
    """Bounded optional observation. Never treat an SDK cache default as feedback."""
    bus = arm.GetCanBus().recv_bus
    deadline = time.monotonic() + timeout
    # Establish a freshness boundary even if the adapter has queued old messages.
    while time.monotonic() < deadline:
        if bus.recv(0) is None:
            break
    while (remaining := deadline - time.monotonic()) > 0:
        msg = bus.recv(remaining)
        if msg is None:
            return None
        if (msg.arbitration_id == 0x2A8 and msg.is_rx and not msg.is_extended_id
                and not msg.is_error_frame and not msg.is_remote_frame and msg.dlc == len(msg.data) == 8):
            status = msg.data[6]
            return dict(widthMm=int.from_bytes(msg.data[:4], 'big', signed=True) / 1000,
                        effortNm=int.from_bytes(msg.data[4:6], 'big', signed=True) / 1000,
                        statusCode=status, faultBits=status & 0x3f,
                        enabled=bool(status & 0x40), homed=bool(status & 0x80))
    return None


def arm_ready(state):
    return (state['armStatus'] == state['fault'] == 0 and state['atTarget']
            and (state['controlMode'], state['enabled']) in ((0, [False]*6), (1, [True]*6))
            and len(state['jointsDeg']) == 6 and all(map(math.isfinite, state['jointsDeg'])))


def gripper_test(arm, start):
    """Empty-space test only. No arm, fault-clear, or zero-setting commands."""

    initial = fresh_gripper(arm)
    if not arm_ready(start) or initial is None:
        raise AdmissionError('settled healthy arm and fresh gripper feedback required')
    width = initial['widthMm']
    min_m, max_m = arm.GetSDKGripperRangeParam()
    target = width + 2.0
    if (initial['faultBits'] or abs(initial['effortNm']) > .20
            or not (0 <= min_m*1000 <= width < target <= min(70, max_m*1000))):
        raise AdmissionError(f'gripper not ready for 2 mm empty-space opening: {initial}')

    receipt = dict(initial=start, initialGripper=initial, requestedWidthMm=target,
                   measuredChangeMm=0.0, commandSent=False, resourceReleased=False)

    def wait_width(goal, enabling=False):
        deadline = time.monotonic() + 2
        settled = 0
        while time.monotonic() < deadline:
            state = pair_observe(arm, min(deadline, time.monotonic()+.25), require_all=False)
            if (not arm_ready(state) or max(abs(a-b) for a,b in zip(start['jointsDeg'], state['jointsDeg'])) > .5):
                raise RuntimeError('arm changed during gripper diagnostic')
            g = fresh_gripper(arm)
            if (not g or g['faultBits'] or g['homed'] != initial['homed']
                    or abs(g['effortNm']) > .20 or not width-.3 <= g['widthMm'] <= target+.3
                    or (enabling and abs(g['widthMm']-width) > .25)
                    or (not enabling and not g['enabled'])):
                raise RuntimeError(f'unexpected gripper feedback: {g}')
            receipt['measuredChangeMm'] = max(receipt['measuredChangeMm'], g['widthMm']-width)
            settled = settled + 1 if g['enabled'] and abs(g['widthMm']-goal) <= .25 else 0
            if settled == 2:
                return g
        raise TimeoutError('gripper target not confirmed')

    def disable():
        # Empty-space cancellation de-energizes only the gripper. The position
        # argument is ignored in disable mode. Never chase a stale width on cancel.
        arm.GripperCtrl(round(width*1000), 0, 0, 0)
        deadline = time.monotonic() + .4
        while time.monotonic() < deadline:
            g = fresh_gripper(arm)
            if g is not None and not g['enabled']:
                return g
        raise TimeoutError('gripper disable not acknowledged')

    with checked_can_transmit(arm):
        try:
            receipt['commandSent'] = True
            arm.GripperCtrl(round(width*1000), 100, 1, 0)
            wait_width(width, enabling=True)
            for goal in (target, width):
                arm.GripperCtrl(round(goal*1000), 100, 1, 0)
                receipt['finalGripper'] = wait_width(goal)
            if not initial['enabled']:
                receipt['finalGripper'] = disable()
            receipt['resourceReleased'] = True
        except (Exception, KeyboardInterrupt) as exc:
            receipt['error'] = str(exc) or type(exc).__name__
            try:
                receipt['finalGripper'] = disable()
                receipt['resourceReleased'] = True
            except (Exception, KeyboardInterrupt) as cleanup:
                receipt['releaseError'] = str(cleanup) or type(cleanup).__name__
    return receipt


def gripper_move(arm, start, target, effort):
    """Move the gripper to target width (0–70 mm) and retain bounded-effort hold."""
    g = fresh_gripper(arm)
    if not arm_ready(start) or g is None or g['faultBits']:
        raise AdmissionError('settled healthy arm and fresh fault-free gripper feedback required')
    lo, hi = arm.GetSDKGripperRangeParam()
    width = g['widthMm']
    max_width = min(70, hi * 1000) if hi > 0 else 70
    min_width = max(0, lo * 1000)
    if (target is None or not math.isfinite(target) or effort is None or not .05 <= effort <= 1.0
            or not min_width <= target <= max_width):
        raise AdmissionError(f'expected a reachable aperture in [{min_width:.1f}, {max_width:.1f}] mm and effort 0.05–1.0 Nm')
    receipt = dict(initial=start, initialGripper=g, requestedWidthMm=target, commandSent=False,
                   resourceReleased=False, contactIndicated=False)
    effort_raw = round(effort * 1000)
    with checked_can_transmit(arm):
        try:
            receipt['commandSent'] = True
            arm.GripperCtrl(round(target*1000), effort_raw, 1, 0)
            deadline = time.monotonic() + 4
            stable = 0
            contact_since = None
            contact_width = None
            while time.monotonic() < deadline:
                state = pair_observe(arm, min(deadline, time.monotonic()+.25), require_all=False)
                if not arm_ready(state) or max(abs(a-b) for a,b in zip(start['jointsDeg'], state['jointsDeg'])) > 1.0:
                    raise RuntimeError('arm changed during gripper movement')
                sample = fresh_gripper(arm)
                if sample is None:
                    continue
                if sample['faultBits']:
                    raise RuntimeError(f'gripper fault: {sample}')
                g = sample
                remaining = g['widthMm'] - target
                stable = stable + 1 if g['enabled'] and abs(remaining) <= .5 else 0
                if stable >= 2:
                    break
                if target < width and remaining > .5 and abs(g['effortNm']) >= effort * .7:
                    now = time.monotonic()
                    if contact_since is None or abs(g['widthMm'] - contact_width) > .3:
                        contact_since, contact_width = now, g['widthMm']
                    elif now - contact_since >= .15:
                        receipt['contactIndicated'] = True
                        break
                else:
                    contact_since = None
            else:
                raise TimeoutError('gripper aperture or sustained load not confirmed')
            receipt.update(finalGripper=g, measuredChangeMm=g['widthMm']-width, resourceReleased=True)
        except (Exception, KeyboardInterrupt) as exc:
            receipt['error'] = str(exc) or type(exc).__name__
            try:
                hold = fresh_gripper(arm)
                if not hold or hold['faultBits']:
                    raise RuntimeError('no valid measured hold aperture')
                arm.GripperCtrl(round(hold['widthMm']*1000), effort_raw, 1, 0)
                receipt.update(finalGripper=hold, measuredChangeMm=hold['widthMm']-width,
                               resourceReleased=True)
            except (Exception, KeyboardInterrupt) as cleanup:
                receipt['releaseError'] = str(cleanup) or type(cleanup).__name__
    return receipt


def check_state(state):
    if state['fault'] or state['armStatus'] != 0:
        raise RuntimeError(f'PiPER reports a fault: {state}')


def wait_state(arm, predicate, command=None, check=None, timeout=3, require_all=True):
    deadline = time.monotonic() + timeout
    state = None
    while time.monotonic() < deadline:
        if command:
            command()
        state = observe(arm, deadline, require_all=require_all)
        if check:
            check(state)
        if predicate(state):
            return state
    raise TimeoutError(f'PiPER did not acknowledge requested state: {state}')


def standby(arm, clear_estop=False):
    def release():
        if clear_estop:
            arm.MotionCtrl_1(2, 0, 0)
        arm.DisableArm(7)
        arm.MotionCtrl_2(0, 0, 0)
    return wait_state(
        arm,
        lambda s: not any(s['enabled']) and s['controlMode'] == 0 and (not clear_estop or s['armStatus'] == 0),
        release,
        timeout=5,
        require_all=False,
    )


def drive_power(arm, start, enable):
    if not enable:
        return dict(initial=start, final=standby(arm, clear_estop=(start['armStatus'] == 1)), resourceReleased=True)
    if start['fault'] or start['armStatus'] or start['controlMode'] not in (0, 1):
        raise AdmissionError('CAN enable requires fault-free standby or CAN mode')
    if all(start['enabled']) and start['controlMode'] == 1:
        return dict(initial=start, final=start, resourceReleased=True)
    origin = tuple(round(v * 1000) for v in start['jointsDeg'])
    def hold():
        arm.MotionCtrl_2(1, 1, 3)
        arm.JointCtrl(*origin)
        arm.EnableArm(7)
    try:
        final = wait_state(arm, lambda s: all(s['enabled']) and s['controlMode'] == 1, hold, check_state)
    except (Exception, KeyboardInterrupt) as exc:
        return dict(error=str(exc), final=standby(arm), resourceReleased=True)
    return dict(initial=start, final=final, resourceReleased=True)


def jog(arm, start, joint, delta):
    """Small diagnostic from a supported resting pose. Restore power and control mode."""
    if not (1 <= joint <= 6 and math.isfinite(delta) and .8 <= abs(delta) <= 3):
        raise AdmissionError('diagnostic travel must be 0.8–3 degrees on joint 1–6')
    check_state(start)
    if any(start['enabled']) or start['controlMode'] != 0:
        raise AdmissionError('resting diagnostic requires disabled motors in standby')
    origin = start['jointsDeg']; idx = joint - 1
    target = origin.copy(); target[idx] += delta
    if not LIMITS[idx][0] <= target[idx] <= LIMITS[idx][1]:
        raise AdmissionError('target exceeds PiPER joint range')

    def reached(pose):
        def command():
            arm.MotionCtrl_2(1, 1, 3)
            arm.JointCtrl(*(round(v * 1000) for v in pose))

        def check(state):
            check_state(state)
            if not all(state['enabled']) or max(abs(a-b) for a, b in zip(state['jointsDeg'], origin)) > 5:
                raise RuntimeError(f'unexpected feedback during jog: {state}')
        return wait_state(arm, lambda s: abs(s['jointsDeg'][idx] - pose[idx]) <= .3, command, check)

    failure = None
    try:
        arm.MotionCtrl_2(1, 1, 3)
        arm.JointCtrl(*(round(v * 1000) for v in origin))
        wait_state(arm, lambda s: all(s['enabled']) and s['controlMode'] == 1,
                   lambda: arm.EnableArm(7), check_state)
        outward = reached(target)
        returned = reached(origin)
    except (Exception, KeyboardInterrupt) as exc:
        failure = str(exc) or type(exc).__name__
    finally:
        def release():
            arm.DisableArm(7)
            arm.MotionCtrl_2(0, 0, 0)
        final = wait_state(arm, lambda s: not any(s['enabled']) and s['controlMode'] == 0, release)
    if failure:
        return dict(error=failure, final=final, resourceReleased=True)
    return dict(initial=start, outward=outward, returned=returned, final=final, resourceReleased=True)


def hold_arm(arm, fallback_state=None):
    """Soft-hold at the current measured pose without tripping hardware E-stop."""
    try:
        current = pair_observe(arm, time.monotonic() + .5, require_all=False)
    except Exception:
        current = fallback_state or snapshot(arm)
    wire = tuple(round(v * 1000) for v in current['jointsDeg'])
    arm.MotionCtrl_2(1, 1, 3)
    arm.JointCtrl(*wire)
    try:
        return pair_observe(arm, time.monotonic() + .5, require_all=False)
    except Exception:
        return current


def move(arm, start, target, speed):
    check_state(start)
    if len(target) != 6 or any(not lo <= angle <= hi for angle, (lo, hi) in zip(target, LIMITS)):
        raise AdmissionError('six finite joint angles in the PiPER joint ranges required')
    if not 1 <= speed <= 100:
        raise AdmissionError('speed must be a percentage from 1 to 100')
    if not all(start['enabled']) or start['controlMode'] != 1:
        raise AdmissionError('position control requires an already enabled arm in CAN mode')
    def command():
        arm.MotionCtrl_2(1, 1, speed)
        arm.JointCtrl(*(round(v * 1000) for v in target))
    def settled(state):
        return all(state['enabled']) and state['controlMode'] == 1 and state['atTarget'] and all(
            abs(a - b) < .5 for a, b in zip(state['jointsDeg'], target))
    try:
        final = wait_state(arm, settled, command, check_state, timeout=15, require_all=False)
    except TimeoutError as exc:
        final = hold_arm(arm, start)
        return dict(error=str(exc), final=final, emergencyStopped=False, resourceReleased=True)
    except (Exception, KeyboardInterrupt) as exc:
        final = wait_state(arm, lambda s: s['armStatus'] == 1,
                           lambda: arm.MotionCtrl_1(1, 0, 0), require_all=False)
        return dict(error=str(exc), final=final, emergencyStopped=True, resourceReleased=True)
    return dict(initial=start, final=final, resourceReleased=True)


def pair_observe(arm, deadline=None, require_all=True):
    # Drain queued traffic while parsing valid frames so fresh motor status is never discarded.
    bus = arm.GetCanBus().recv_bus
    for _ in range(4096):
        msg = bus.recv(0)
        if msg is None:
            return observe(arm, deadline, require_all=require_all)
        if (msg.is_rx and not msg.is_extended_id and not msg.is_error_frame
                and not msg.is_remote_frame and msg.dlc == 8 and msg.arbitration_id in REQUIRED):
            arm.ParseCANFrame(msg)
    raise TimeoutError('CAN feedback backlog did not clear')


def admit_pair_member(state, target, expected, start_tol=.5):
    check_state(state)
    if len(target) != 6 or any(not lo <= v <= hi for v, (lo, hi) in zip(target, LIMITS)):
        raise AdmissionError('six angles within joint limits required')
    if (state['controlMode'] != 1 or state['enabled'] != [True] * 6
            or not state['atTarget'] or len(state['jointsDeg']) != 6
            or not all(math.isfinite(v) for v in state['jointsDeg'])):
        raise AdmissionError('paired move requires settled, enabled CAN arms and valid joint feedback')
    if expected is not None and (len(expected) != 6 or not all(
            math.isfinite(e) and abs(a-e) <= start_tol for a, e in zip(state['jointsDeg'], expected))):
        raise AdmissionError('measured joint angles differ from expected start')


def hold_pair(arms, fallback=None):
    """Soft-hold both arms at their current measured poses without hardware E-stop."""
    final = [None, None]
    held = [False, False]
    errors = [None, None]
    for i, arm in enumerate(arms):
        try:
            fb = fallback[i] if fallback and i < len(fallback) else None
            final[i] = hold_arm(arm, fb)
            held[i] = True
        except (Exception, KeyboardInterrupt) as exc:
            errors[i] = str(exc) or type(exc).__name__
    if all(held):
        return dict(final=final, emergencyStopped=False, resourceReleased=True,
                    stopAcknowledged=held, stopErrors=errors)
    return stop_pair(arms)


def stop_pair(arms):
    final = [None, None]
    acknowledged = [False, False]
    errors = [None, None]
    deadline = time.monotonic() + 4
    while time.monotonic() < deadline and not all(acknowledged):
        # Send both stops before waiting for either controller's acknowledgement.
        for i, arm in enumerate(arms):
            if not acknowledged[i]:
                try:
                    arm.MotionCtrl_1(1, 0, 0)
                except (Exception, KeyboardInterrupt) as exc:
                    errors[i] = str(exc) or type(exc).__name__
        for i, arm in enumerate(arms):
            if not acknowledged[i]:
                try:
                    final[i] = pair_observe(arm, min(deadline, time.monotonic() + .4), require_all=False)
                    acknowledged[i] = final[i]['armStatus'] == 1
                except (Exception, KeyboardInterrupt) as exc:
                    errors[i] = str(exc) or type(exc).__name__
    return dict(final=final, emergencyStopped=all(acknowledged), resourceReleased=all(acknowledged),
                stopAcknowledged=acknowledged, stopErrors=errors)


def move_pair(interface, channels, targets, speed, expected):
    receipt = dict(channel=channels[0], peerChannel=channels[1], commandSent=False,
                   initial=[None, None], resourceReleased=False)
    try:
        if not all(channels) or channels[0] == channels[1]:
            raise AdmissionError('two distinct channels required')
        if not 1 <= speed <= 100:
            raise AdmissionError('speed must be a percentage from 1 to 100')
        with ExitStack() as stack:
            # Canonical lock order even if callers reverse primary and peer.
            by_channel = {c: stack.enter_context(connected(interface, c)) for c in sorted(channels)}
            arms = [by_channel[c] for c in channels]
            for i, arm in enumerate(arms):
                receipt['initial'][i] = pair_observe(arm, require_all=True)
                admit_pair_member(receipt['initial'][i], targets[i], expected[i])
            wire = [tuple(round(v * 1000) for v in pose) for pose in targets]
            last_states = list(receipt['initial'])
            try:
                deadline = time.monotonic() + 15
                receipt['commandSent'] = True
                while time.monotonic() < deadline:
                    for arm in arms:
                        arm.MotionCtrl_2(1, 1, speed)
                    for arm, pose in zip(arms, wire):
                        arm.JointCtrl(*pose)
                    final = []
                    for arm in arms:
                        state = pair_observe(arm, deadline, require_all=False)
                        check_state(state)
                        if state['enabled'] != [True] * 6 or state['controlMode'] != 1:
                            raise RuntimeError('paired arm lost enabled CAN control')
                        final.append(state)
                    last_states = final
                    if all(s['atTarget'] and len(s['jointsDeg']) == 6 and all(
                            abs(a-b) < .5 for a,b in zip(s['jointsDeg'], pose))
                           for s,pose in zip(final, targets)):
                        receipt.update(final=final, resourceReleased=True)
                        break
                else:
                    raise TimeoutError('paired targets did not settle')
            except TimeoutError as exc:
                receipt.update(error=str(exc) or type(exc).__name__, **hold_pair(arms, last_states))
            except (Exception, KeyboardInterrupt) as exc:
                receipt.update(error=str(exc) or type(exc).__name__, **stop_pair(arms))
    except (Exception, KeyboardInterrupt) as exc:
        receipt.update(error=str(exc) or type(exc).__name__, resourceReleased=not receipt['commandSent'])
    return receipt


def verified_stream_hold(arms):
    try:
        poses = []
        for arm in arms:
            state = pair_observe(arm, time.monotonic() + .3, require_all=False)
            check_state(state)
            poses.append(state['jointsDeg'])
        for arm, pose in zip(arms, poses):
            arm.MotionCtrl_2(1, 1, 3)
            arm.JointCtrl(*(round(v * 1000) for v in pose))
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            final = [pair_observe(arm, deadline, require_all=False) for arm in arms]
            for state in final:
                check_state(state)
            if all(s['controlMode'] == 1 and s['enabled'] == [True]*6 and s['atTarget']
                   and max(abs(a-b) for a,b in zip(s['jointsDeg'], p)) <= .5
                   for s,p in zip(final, poses)):
                return dict(final=final, emergencyStopped=False, resourceReleased=True,
                            stopAcknowledged=[True, True], stopErrors=[None, None])
    except (Exception, KeyboardInterrupt):
        pass
    return stop_pair(arms)


@contextmanager
def checked_can_transmit(arm):
    # JointCtrl and MotionCtrl_2 only log failed CAN sends and return None.
    port = arm.GetCanBus()
    send = port.SendCanMessage
    def checked(*args, **kwargs):
        status = send(*args, **kwargs)
        if status != port.CAN_STATUS.SEND_MESSAGE_SUCCESS:
            raise OSError(f'CAN transmit failed for {args[0]:#x}: {status}')
        return status
    bus_send = port.send_bus.send
    def bounded_send(message):
        return bus_send(message, timeout=.004)
    port.send_bus.send = bounded_send
    port.SendCanMessage = checked
    try:
        yield
    finally:
        port.SendCanMessage = send
        port.send_bus.send = bus_send


class StreamFeedback(threading.Thread):
    """Only this thread receives/parses frames from its arm while streaming."""
    def __init__(self, arm, stop):
        super().__init__()
        self.arm = arm
        self.stop = stop
        self.sample = None
        self.error = None

    def run(self):
        stamps = {}
        bus = self.arm.GetCanBus().recv_bus
        try:
            # Establish an empty queue boundary. Subsequent frame ages use the
            # previous empty-queue instant as a conservative lower bound.
            boundary = None
            started = time.monotonic()
            while not self.stop.is_set():
                msg = bus.recv(.005 if boundary is not None else 0)
                while msg is not None and not self.stop.is_set():
                    if time.monotonic() - (boundary or started) > .05:
                        raise TimeoutError('stream CAN feedback backlog')
                    if (boundary is not None and msg.is_rx and not msg.is_extended_id
                            and not msg.is_error_frame and not msg.is_remote_frame
                            and msg.dlc == 8 and msg.arbitration_id in REQUIRED):
                        self.arm.ParseCANFrame(msg)
                        stamps[msg.arbitration_id] = boundary
                        if msg.arbitration_id not in {0x2A5, 0x2A6, 0x2A7}:
                            state = snapshot(self.arm)
                            check_state(state)
                            if state['controlMode'] != 1 or state['enabled'] != [True] * 6:
                                raise RuntimeError('stream lost enabled CAN control')
                    msg = bus.recv(0)
                boundary = time.monotonic()
                if REQUIRED <= stamps.keys():
                    state = snapshot(self.arm)
                    if len(state['jointsDeg']) != 6 or not all(map(math.isfinite, state['jointsDeg'])):
                        raise RuntimeError('invalid streaming joint feedback')
                    self.sample = (min(stamps[i] for i in CORE_REQUIRED), min(stamps.values()), state)
        except Exception as exc:
            self.error = exc

    def latest(self):
        if self.error is not None:
            raise self.error
        sample = self.sample
        if sample is not None:
            now = time.monotonic()
            if now - sample[0] > .10 or now - sample[1] > 1.0:
                raise TimeoutError('stale streaming joint/status or motor-enable feedback')
        return sample


def stream_positions(arms, steps, speed, expected, tolerance, settle_timeout, receipt, log_file):
    stop = threading.Event()
    readers = [StreamFeedback(arm, stop) for arm in arms]
    dispatch = []
    worst_late = 0.0
    rephases = 0
    phase_delay = 0.0
    recent_slips = []
    max_pair_send = 0.0
    max_arm_skew = 0.0
    states = receipt['initial']
    try:
        mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM, signal.SIGINT})
        try:
            for reader in readers:
                reader.start()
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, mask)
        startup = time.monotonic() + 2
        while not all([r.latest() for r in readers]):
            if time.monotonic() >= startup:
                raise TimeoutError('stream readers did not acquire full feedback')
            time.sleep(.002)
        for r, target, exp in zip(readers, steps[0], expected):
            admit_pair_member(r.latest()[2], target, exp, start_tol=.5)
        receipt['commandSent'] = True
        for arm in arms:
            arm.MotionCtrl_2(1, 1, speed)
        epoch = time.monotonic()
        for idx, pair in enumerate(steps):
            deadline = epoch + idx * .01
            # Preserve phase and prevent compressed back-to-back ticks after jitter.
            due = max(deadline, dispatch[-1] + .009 if dispatch else deadline)
            # Darwin can coalesce even short sleeps by multiple ticks. Yield
            # the GIL/CPU to the CAN readers while waiting on the absolute clock.
            while time.monotonic() < due:
                os.sched_yield()
            samples = [r.latest() for r in readers]
            states = [s[2] for s in samples]
            error = max(abs(v - goal) for state, pose in zip(states, pair)
                        for v, goal in zip(state['jointsDeg'], pose))
            receipt['maxTrackingErrorDeg'] = max(receipt.get('maxTrackingErrorDeg', 0), error)
            if error > 3:
                raise TimeoutError(f'stream tracking error {error:.3f} degrees')
            now = time.monotonic()
            late = now - deadline
            worst_late = max(worst_late, late)
            if late > .004:
                # Pause trajectory time for an isolated host stall. Rebase this
                # and all remaining deadlines together, never replay missed ticks.
                recent_slips = [t for t in recent_slips if now - t < 1.0]
                if ((dispatch and now-dispatch[-1] > .030) or late > .020
                        or len(recent_slips) >= 4 or phase_delay + late > .050 + idx*.01*.02):
                    raise TimeoutError(f'stream dispatch overload, late by {late*1000:.2f} ms')
                phase_delay += late
                rephases += 1
                recent_slips.append(now)
                epoch += late
                deadline = now
            arms[0].JointCtrl(*(round(v * 1000) for v in pair[0]))
            peer_start = time.monotonic()
            max_arm_skew = max(max_arm_skew, peer_start - now)
            if peer_start - deadline >= .01:
                raise TimeoutError('first arm transmission exceeded tick deadline')
            arms[1].JointCtrl(*(round(v * 1000) for v in pair[1]))
            sent = time.monotonic()
            max_pair_send = max(max_pair_send, sent - now)
            dispatch.append(now)
            if sent - deadline >= .01:
                raise TimeoutError('paired transmission exceeded tick deadline')
            receipt['completed'] = idx + 1
            if log_file:
                log_file.write(json.dumps([s['jointsDeg'] for s in states]) + '\n')
        end = sent + settle_timeout
        while time.monotonic() < end:
            samples = [r.latest() for r in readers]
            states = [s[2] for s in samples]
            errors = [max(abs(a-b) for a, b in zip(s['jointsDeg'], p)) for s, p in zip(states, steps[-1])]
            if max(errors) > 3:
                raise TimeoutError('tracking error during stream settle')
            if (all(s[0] > sent for s in samples) and all(s['atTarget'] for s in states)
                    and max(errors) <= tolerance):
                if log_file:
                    log_file.write(json.dumps([s['jointsDeg'] for s in states]) + '\n')
                receipt.update(final=states, resourceReleased=True)
                return
            time.sleep(.005)
        raise TimeoutError('stream final target did not settle')
    finally:
        stop.set()
        # SIGTERM/SIGINT during join must not transfer CAN ownership prematurely.
        mask = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTERM, signal.SIGINT})
        try:
            for reader in readers:
                if reader.ident is not None:
                    reader.join()
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, mask)
        dt = [(b-a)*1000 for a, b in zip(dispatch, dispatch[1:])]
        receipt['dispatchTiming'] = dict(pairedSends=len(dispatch), intervals=len(dt),
            minMs=min(dt, default=None), medianMs=median(dt) if dt else None,
            meanMs=sum(dt)/len(dt) if dt else None, maxMs=max(dt, default=None),
            maxLatenessMs=worst_late*1000, maxArmSkewMs=max_arm_skew*1000,
            maxPairSubmitMs=max_pair_send*1000, rephases=rephases,
            phaseDelayMs=phase_delay*1000)


def move_pair_trajectory(interface, channels, trajectory_path, log_path=None, tolerance=1.0, step_timeout=15.0):
    receipt = dict(channel=channels[0], peerChannel=channels[1], commandSent=False,
                   initial=[None, None], completed=0, total=0, resourceReleased=False)
    try:
        if not all(channels) or channels[0] == channels[1]:
            raise AdmissionError('two distinct channels required')
        plan = json.loads(Path(trajectory_path).read_text(encoding='utf-8'))
        speed = plan.get('speed')
        steps = plan.get('steps')
        start_expected = plan.get('start')
        if not isinstance(speed, int) or not 1 <= speed <= 100:
            raise AdmissionError('trajectory speed must be an integer 1–100')
        if not isinstance(steps, list) or not steps:
            raise AdmissionError('trajectory must contain nonempty steps')
        period = plan.get('samplePeriodSec')
        mit = plan.get('mit', False)
        if mit is True and period is None:
            raise AdmissionError('MIT trajectory requires sample period')
        streaming = period == .01
        if streaming and (mit or len(steps) > 15000 or not 0 < step_timeout <= 15):
            raise AdmissionError('100 Hz requires position mode, ≤15000 samples and ≤15 s settle')
        if period is not None:
            if not isinstance(period, (int, float)) or not (streaming or .04 <= period <= .1):
                raise AdmissionError('sample period must be 10 ms (position only) or 40–100 ms')
            if not isinstance(start_expected, list) or len(start_expected) != 2:
                raise AdmissionError('timed trajectory requires a measured start')
        receipt['total'] = len(steps)
        prev = start_expected
        velocities = []
        if mit:
            all_poses = [start_expected] + steps
            for idx in range(1, len(all_poses)):
                before = all_poses[max(0, idx - 1)]
                after = all_poses[min(len(all_poses) - 1, idx + 1)]
                divisor = 2 * period if 0 < idx < len(all_poses) - 1 else period
                velocities.append([[(after[a][j] - before[a][j]) / divisor for j in range(6)] for a in range(2)])
        for idx, pair in enumerate(steps):
            if not isinstance(pair, list) or len(pair) != 2:
                raise AdmissionError(f'invalid arm pair at step {idx}')
            for arm_idx, pose in enumerate(pair):
                if not isinstance(pose, list) or len(pose) != 6:
                    raise AdmissionError(f'expected 6 angles at step {idx} arm {arm_idx}')
                for j, angle in enumerate(pose):
                    lo, hi = LIMITS[j]
                    if not isinstance(angle, (int, float)) or not math.isfinite(angle) or not lo <= angle <= hi:
                        raise AdmissionError(f'joint {j+1} out of range at step {idx} arm {arm_idx}')
                    if period is not None and abs(angle - prev[arm_idx][j]) > 12 * period:
                        raise AdmissionError('timed trajectory exceeds 12 degrees per second')
                    if prev is not None and abs(angle - prev[arm_idx][j]) > 25:
                        raise AdmissionError(f'step exceeds 25 degrees at step {idx} arm {arm_idx} J{j+1}')
            prev = pair

        with ExitStack() as stack:
            by_channel = {c: stack.enter_context(connected(interface, c)) for c in sorted(channels)}
            arms = [by_channel[c] for c in channels]
            for i, arm in enumerate(arms):
                receipt['initial'][i] = pair_observe(arm, require_all=True)
                exp = start_expected[i] if isinstance(start_expected, list) and len(start_expected) == 2 else None
                admit_pair_member(receipt['initial'][i], steps[0][i], exp, start_tol=2.0)

            last_states = list(receipt['initial'])
            log_file = stack.enter_context(Path(log_path).open('a', encoding='utf-8')) if log_path else None
            if streaming:
                for arm in arms:
                    stack.enter_context(checked_can_transmit(arm))
                try:
                    stream_positions(arms, steps, speed, start_expected, tolerance, step_timeout, receipt, log_file)
                except (TimeoutError, InterruptedError, KeyboardInterrupt) as exc:
                    receipt['error'] = str(exc) or type(exc).__name__
                    if receipt['commandSent']:
                        receipt.update(verified_stream_hold(arms))
                    else:
                        receipt['resourceReleased'] = True
                except Exception as exc:
                    receipt['error'] = str(exc) or type(exc).__name__
                    if receipt['commandSent']:
                        receipt.update(stop_pair(arms))
                    else:
                        receipt['resourceReleased'] = True
                return receipt
            try:
                receipt['commandSent'] = True
                for step_idx, targets in enumerate(steps):
                    wire = [tuple(round(v * 1000) for v in pose) for pose in targets]
                    is_last = step_idx == len(steps) - 1
                    # Smooth intermediate waypoints; settle tightly on the final waypoint.
                    tol = tolerance if is_last else max(tolerance, 1.5)
                    deadline = time.monotonic() + step_timeout
                    while time.monotonic() < deadline:
                        if mit:
                            if step_idx == 0:
                                for arm in arms:
                                    arm.ModeCtrl(1, 4, speed, 0xAD)
                            for arm_idx, arm in enumerate(arms):
                                for joint_idx, pose_angle in enumerate(targets[arm_idx]):
                                    vel_rad = math.radians(velocities[step_idx][arm_idx][joint_idx])
                                    arm.JointMitCtrl(joint_idx + 1, math.radians(pose_angle), vel_rad, 10.0, 0.8, 0.0)
                        else:
                            if period is None or step_idx == 0:
                                for arm in arms:
                                    arm.MotionCtrl_2(1, 1, speed)
                            for arm, pose in zip(arms, wire):
                                arm.JointCtrl(*pose)
                        sent_at = time.monotonic()
                        current = []
                        for arm in arms:
                            state = pair_observe(arm, deadline, require_all=False)
                            check_state(state)
                            if state['enabled'] != [True] * 6 or state['controlMode'] != 1:
                                raise RuntimeError('paired arm lost enabled CAN control')
                            current.append(state)
                        last_states = current
                        arrived = all(
                            (s['atTarget'] or not is_last)
                            and len(s['jointsDeg']) == 6
                            and all(abs(a - b) <= tol for a, b in zip(s['jointsDeg'], pose))
                            for s, pose in zip(current, targets)
                        )
                        if period is not None:
                            lag = max(abs(a-b) for s, pose in zip(current, targets)
                                      for a, b in zip(s['jointsDeg'], pose))
                            if lag > 3:
                                raise TimeoutError(f'timed trajectory tracking error {lag:.2f} degrees')
                            receipt['maxTrackingErrorDeg'] = max(receipt.get('maxTrackingErrorDeg', 0), lag)
                            if not is_last:
                                time.sleep(max(0, sent_at + period - time.monotonic()))
                                arrived = True
                        if arrived:
                            receipt['completed'] = step_idx + 1
                            if log_file is not None:
                                log_file.write(json.dumps([s['jointsDeg'] for s in current]) + '\n')
                                log_file.flush()
                            break
                    else:
                        raise TimeoutError(f'step {step_idx + 1}/{len(steps)} did not reach target within {step_timeout}s')
                receipt.update(final=last_states, resourceReleased=True)
            except (TimeoutError, InterruptedError, KeyboardInterrupt) as exc:
                receipt.update(error=str(exc) or type(exc).__name__, **hold_pair(arms, last_states))
            except Exception as exc:
                receipt.update(error=str(exc) or type(exc).__name__, **stop_pair(arms))
    except (Exception, KeyboardInterrupt) as exc:
        receipt.update(error=str(exc) or type(exc).__name__, resourceReleased=not receipt['commandSent'])
    return receipt


def main():
    _dir = str(Path(__file__).resolve().parent)
    if _dir not in sys.path:
        sys.path.insert(0, _dir)
    from host_platform.host import default_can_interface

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['list', 'state', 'gripper_test', 'gripper_move', 'jog', 'move', 'move_pair', 'move_pair_trajectory', 'enable', 'disable', 'reset', 'stop'])
    parser.add_argument('--interface', choices=['socketcan', 'candle'], default=default_can_interface())
    parser.add_argument('--channel', default=os.environ.get('PIPER_CAN_CHANNEL'))
    parser.add_argument('--joint', type=int, default=6)
    parser.add_argument('--width-mm', type=float)
    parser.add_argument('--effort-nm', type=float)
    parser.add_argument('--degrees', type=float, default=1.8)
    parser.add_argument('--positions', type=float, nargs=6)
    parser.add_argument('--speed', type=int, default=3)
    parser.add_argument('--peer-channel')
    parser.add_argument('--peer-positions', type=float, nargs=6)
    parser.add_argument('--expected', type=float, nargs=6)
    parser.add_argument('--peer-expected', type=float, nargs=6)
    parser.add_argument('--trajectory')
    parser.add_argument('--log')
    parser.add_argument('--tolerance', type=float, default=1.0)
    parser.add_argument('--step-timeout', type=float, default=15.0)
    args = parser.parse_args()
    if args.operation == 'list':
        return can.detect_available_configs(args.interface)
    if not args.channel:
        parser.error('select one CAN channel from list explicitly')
    def cancel(_signum, _frame):
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        # The SDK converts Exception from send_bus.send into a generic failure.
        # KeyboardInterrupt survives that handler and reaches transaction cleanup.
        raise KeyboardInterrupt('PiPER transaction cancelled')
    signal.signal(signal.SIGTERM, cancel)
    if args.operation == 'move_pair':
        return move_pair(args.interface, (args.channel, args.peer_channel),
                         (args.positions or [], args.peer_positions or []), args.speed,
                         (args.expected, args.peer_expected))
    if args.operation == 'move_pair_trajectory':
        if not args.trajectory:
            parser.error('--trajectory JSON file is required')
        return move_pair_trajectory(args.interface, (args.channel, args.peer_channel),
                                    args.trajectory, args.log, args.tolerance, args.step_timeout)
    with connected(args.interface, args.channel) as arm:
        start = observe(arm)
        if args.operation == 'state':
            value = start
            value['gripper'] = fresh_gripper(arm)
        else:
            try:
                if args.operation == 'gripper_test':
                    value = gripper_test(arm, start)
                elif args.operation == 'gripper_move':
                    value = gripper_move(arm, start, args.width_mm, args.effort_nm)
                elif args.operation in ('enable', 'disable'):
                    value = drive_power(arm, start, args.operation == 'enable')
                elif args.operation == 'reset':
                    value = dict(initial=start, final=standby(arm, clear_estop=True), resourceReleased=True)
                elif args.operation == 'stop':
                    final = start
                    if any(start['enabled']) and start['armStatus'] != 1:
                        final = wait_state(arm, lambda s: s['armStatus'] == 1,
                                           lambda: arm.MotionCtrl_1(1, 0, 0))
                    value = dict(final=final, resourceReleased=True)
                elif args.operation == 'jog':
                    value = jog(arm, start, args.joint, args.degrees)
                else:
                    value = move(arm, start, args.positions or [], args.speed)
            except AdmissionError as exc:
                # Parameter and admission checks precede the first CAN command.
                value = dict(error=str(exc), initial=start, commandSent=False, resourceReleased=True)
    return dict(channel=args.channel, **value)


if __name__ == '__main__':
    receipt = main()
    print(json.dumps(receipt, allow_nan=False))
    if isinstance(receipt, dict) and receipt.get("error"):
        sys.exit(1)
