"""G1-specific lifecycle checks around the unchanged native sequential chunker.

No SimulationApp, ArenaEnv, model weights, actions synthesized by this module,
scene-specific goals, evaluator or robot writes are imported or implemented.
"""
import numpy as np
import torch
from .vendor.policy.action_chunking_client import ActionChunkingClientSidePolicy as NativeActionChunkingClientSidePolicy
from .vendor.policy.client_side_policy import ClientSidePolicy
from .vendor.remote_policy.remote_policy_config import RemotePolicyConfig

OBSERVATION_KEYS = frozenset(["camera_obs.robot_head_cam_rgb", "policy.robot_joint_pos"])

class ActionChunkingClientSidePolicy(NativeActionChunkingClientSidePolicy):
    """Same valid-call ABI; additional checks constrain this owner to actual G1 wire data."""
    def __init__(self, config, num_envs, device, remote_config):
        if num_envs != 1 or str(device) != "cpu":
            raise ValueError("The OG body client uses one G1 and CPU-side chunk bookkeeping")
        self._metrics = {"queryAttempts": 0, "queryResponses": 0, "returnedActions": 0,
            "resets": 0, "taskDescriptionUpdates": 0}
        self._description_confirmed = False
        self._epoch_actions = 0
        try:
            super().__init__(config, num_envs, device, remote_config)
            protocol = self.protocol
            if (protocol.action_dim, protocol.action_horizon, protocol.action_chunk_length) != (50, 50, 50):
                raise ValueError("Actual policy handshake must be native G1 50D / horizon 50 / chunk length 50")
            if len(protocol.observation_keys) != 2 or frozenset(protocol.observation_keys) != OBSERVATION_KEYS:
                raise ValueError("Actual policy observation keys differ from pinned native G1")
            original = self.remote_client.get_action
            def counted(observation):
                self._metrics["queryAttempts"] += 1
                value = original(observation)
                self._metrics["queryResponses"] += 1
                return value
            self.remote_client.get_action = counted
        except Exception:
            client = getattr(self, "_client", None)
            if client is not None:
                client.close()
            raise

    @staticmethod
    def from_args(args):
        return ActionChunkingClientSidePolicy(config=None, num_envs=args.num_envs, device=args.policy_device,
            remote_config=ClientSidePolicy.build_remote_config_from_args(args))

    def reset(self, env_ids=None):
        self._description_confirmed = False
        self._epoch_actions = 0
        super().reset(env_ids)
        self._metrics["resets"] += 1

    def set_task_description(self, task_description):
        if not isinstance(task_description, str) or not task_description.strip() or len(task_description) > 4000:
            raise ValueError("Exact nonempty caller intent required; no implicit default box task")
        if self._epoch_actions and task_description != self.task_description:
            raise RuntimeError("Reset native client chunks before changing the caller intent")
        self._description_confirmed = False
        value = super().set_task_description(task_description)
        self._description_confirmed = True
        self._metrics["taskDescriptionUpdates"] += 1
        return value

    def get_action(self, env, observation):
        if not self._description_confirmed:
            raise RuntimeError("Set exact caller intent after reset before requesting native actions")
        self.remote_client._require_owner()
        if self.remote_client._closed:
            raise RuntimeError("Native policy client is closed")
        try:
            image = observation["camera_obs"]["robot_head_cam_rgb"]
            joints = observation["policy"]["robot_joint_pos"]
        except (KeyError, TypeError) as error:
            raise ValueError("Actual head RGB and native-order joint observations are required") from error
        if not isinstance(image, (np.ndarray, torch.Tensor)) or len(image.shape) != 4 or image.shape[0] != 1 or image.shape[3] != 3:
            raise ValueError("Actual head RGB must have shape (1,H,W,3)")
        if image.dtype not in (np.dtype("uint8"), torch.uint8) or not 1 <= image.shape[1] <= 4096 or not 1 <= image.shape[2] <= 4096:
            raise ValueError("Actual head RGB must be bounded uint8 pixels, never synthetic text/float placeholders")
        if not isinstance(joints, (np.ndarray, torch.Tensor)) or tuple(joints.shape) != (1, 43):
            raise ValueError("Actual robot q must have shape (1,43) in native SIM joint order")
        if joints.dtype not in (np.dtype("float32"), torch.float32):
            raise ValueError("Actual native-order joint observations must be float32")
        finite = bool(torch.isfinite(joints).all()) if isinstance(joints, torch.Tensor) else bool(np.isfinite(joints).all())
        if not finite:
            raise ValueError("Actual joint observations must be finite")
        action = super().get_action(env, observation)
        if tuple(action.shape) != (1, 50) or action.dtype != torch.float32 or not bool(torch.isfinite(action).all()):
            raise ValueError("Native policy returned malformed/nonfinite action; never apply it")
        self._metrics["returnedActions"] += 1
        self._epoch_actions += 1
        return action

    def stats_snapshot(self):
        return {**self._metrics, "epochReturnedActions": self._epoch_actions,
            "scope": "Actual RPC attempts/responses and delivered chunk rows; not robot or task success"}

    def shutdown_remote(self, kill_server=False):
        if kill_server:
            raise ValueError("Only the deployment owner may terminate its policy service")
        super().shutdown_remote(kill_server=False)

def create_g1_policy(host, port, timeout_ms=60000):
    return ActionChunkingClientSidePolicy(config=None, num_envs=1, device="cpu",
        remote_config=RemotePolicyConfig(host=host, port=port, timeout_ms=timeout_ms))
