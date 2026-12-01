"""Container-only SONIC action term for the existing Arena 43DoF G1 asset."""
import numpy as np
import torch

from isaaclab.managers import ActionTerm, ActionTermCfg
from isaaclab.utils import configclass
from vla_isaac.sonic_controller import BODY_NAMES, DEFAULT_BODY, KP, KD, SonicController


class SonicAction(ActionTerm):
    def __init__(self, cfg, env):
        super().__init__(cfg, env)
        if self.num_envs != 1 or abs(env.step_dt - 0.02) > 1e-9:
            raise ValueError("SONIC action term requires one 50 Hz G1 environment")
        self.controller = SonicController(cfg.model_dir, self._asset.joint_names, seed=cfg.seed)
        self.upper_joint_names = self.controller.upper_names
        self.wbc_g1_joints_order = dict(zip(self._asset.joint_names, range(43)))
        self._raw_actions = torch.zeros((1, 50), device=self.device)
        self._processed_actions = torch.zeros((1, 43), device=self.device)
        self._wbc_goal = {"navigate_cmd": np.zeros((1, 3)), "base_height_command": np.array([[0.75]]),
            "torso_orientation_rpy_cmd": np.zeros((1, 3))}

    @property
    def action_dim(self):
        return 50

    @property
    def raw_actions(self):
        return self._raw_actions

    @property
    def processed_actions(self):
        return self._processed_actions

    @property
    def get_wbc_goal(self):
        return self._wbc_goal

    def process_actions(self, actions):
        self._raw_actions[:] = actions
        measured = self._asset.data
        action = actions[0].detach().cpu().numpy()
        targets = self.controller.step(measured.joint_pos[0].cpu().numpy(), measured.joint_vel[0].cpu().numpy(),
            measured.root_quat_w[0].cpu().numpy(), measured.root_ang_vel_b[0].cpu().numpy(), action)
        self._processed_actions[:] = torch.as_tensor(targets, dtype=actions.dtype, device=self.device)[None]
        self._wbc_goal = {"navigate_cmd": action[None, 43:46].copy(), "base_height_command": action[None, 46:47].copy(),
            "torso_orientation_rpy_cmd": action[None, 47:50].copy()}

    def apply_actions(self):
        self._asset.set_joint_position_target(self._processed_actions)

    def reset(self, env_ids=None):
        if env_ids is not None and len(env_ids) == 0:
            return
        self._raw_actions.zero_()
        self.controller.reset()


@configclass
class SonicActionCfg(ActionTermCfg):
    class_type: type[ActionTerm] = SonicAction
    model_dir: str = ""
    seed: int = 1234


def configure_sonic(cfg, model_dir, seed):
    """Select robot controller before instantiation, retaining USD and all 43 joints.

    Set SONIC body PD gains on the existing actuator groups. The articulation's
    physical parameters, torque limits, finger actuators and scene stay intact.
    """
    import re
    if not model_dir:
        raise ValueError("--controller sonic requires --sonic-model-dir")
    cfg.actions.g1_action = SonicActionCfg(asset_name="robot", model_dir=model_dir, seed=seed)
    # The action manager already resets this term. Remove the Homie-only reset.
    cfg.events.reset_wbc_policy = None
    cfg.scene.robot.init_state.joint_pos.update(dict(zip(BODY_NAMES, DEFAULT_BODY.tolist())))
    for actuator in cfg.scene.robot.actuators.values():
        selected = [i for i, name in enumerate(BODY_NAMES)
            if any(re.fullmatch(pattern, name) for pattern in actuator.joint_names_expr)]
        if selected:
            actuator.stiffness = {BODY_NAMES[i]: float(KP[i]) for i in selected}
            actuator.damping = {BODY_NAMES[i]: float(KD[i]) for i in selected}
