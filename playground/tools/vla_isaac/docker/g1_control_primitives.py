"""Scene-neutral G1 tensor validation and native measured-hold construction.

These two functions are unchanged extractions from the earlier robot probe.
No scene catalog, contact witness, task predicate or evaluator is imported.
"""
import math


def finite_list(value):
    """Detach measured tensor values without retaining a simulation reference."""
    values = value.detach().cpu().tolist()

    def check(item):
        if isinstance(item, list):
            return all(check(child) for child in item)
        return math.isfinite(item)

    if not check(values):
        raise RuntimeError("Non-finite simulation measurement")
    return values


def hold_action(robot, action_term, torch):
    """50D Arena action is 43 SIM-order joints + nav3 + height1 + torso3.

    The Arena term converts these simulation-order joints to its WBC YAML
    order itself. Neither a raw GR00T 35D vector nor a zero 50D vector is a
    valid stand command: the latter requests zero pelvis height.
    """
    names = list(robot.joint_names)
    mapping = action_term.wbc_g1_joints_order
    if len(names) != 43 or len(set(names)) != 43 or set(names) != set(mapping):
        raise RuntimeError("Actual articulation does not match the pinned 43-joint WBC mapping")
    if sorted(mapping.values()) != list(range(43)) or action_term.action_dim != 50:
        raise RuntimeError("Unexpected WBC action dimensions or mapping")
    joints = robot.data.joint_pos.clone()
    if tuple(joints.shape) != (1, 43) or not torch.isfinite(joints).all():
        raise RuntimeError("Expected one finite 43-joint measured reset state")
    tail = torch.tensor([[0.0, 0.0, 0.0, 0.75, 0.0, 0.0, 0.0]], device=joints.device)
    return torch.cat((joints, tail), dim=-1)


def measured_body_posture(robot, action_term, floor_z):
    """Measured root height and policy-consumed command, never inferred tracking."""
    goal = action_term.get_wbc_goal
    return {"pelvisHeightM": float(robot.data.root_pos_w[0, 2]) - floor_z,
        "heightReference": "configured-support-floor",
        "command": {"pelvisHeightM": float(goal["base_height_command"][0, 0]),
            "torsoOrientationRpy": dict(zip(("roll", "pitch", "yaw"), goal["torso_orientation_rpy_cmd"][0].tolist()))},
        "commandSource": "native-WBC-goal-consumed-by-balance-policy"}


class UpperBodyHold:
    """Keep applied upper setpoints across ordinary segment boundaries.

    This preserves a position controller's preload, not a detected grasp. Only
    the actual upper group and native posture reference are retained; balance
    joints come from measured hold and base velocity is zero. Call applied() only
    after env.step accepted action. Cancellation clears upper targets, retaining
    posture so cancelling a crouch does not issue an unsolicited stand-up.
    """
    def __init__(self, robot, action_term, torch, upper_names):
        self.robot, self.action_term, self.torch = robot, action_term, torch
        self.indices = [list(robot.joint_names).index(name) for name in upper_names]
        self.targets = None
        self.posture = None

    def action(self):
        action = hold_action(self.robot, self.action_term, self.torch)
        if self.targets is not None:
            action[:, self.indices] = self.targets
        if self.posture is not None:
            action[:, 46:50] = self.posture
        return action

    def applied(self, action):
        self.targets = action[:, self.indices].detach().clone()
        self.posture = action[:, 46:50].detach().clone()

    def clear(self):
        self.targets = None
