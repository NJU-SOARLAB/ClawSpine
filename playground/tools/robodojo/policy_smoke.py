#!/usr/bin/env python3
"""Measured-position hold policy and real upstream WebSocket round-trip smoke.

No LLM, native DSH, ClawSpine Core, grasp strategy, or task solution is exercised.
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
from pathlib import Path
import signal
import sys

import numpy as np

from robodojo import DEFAULT_CACHE, PIN, source_path, verify_source, save


class HoldPolicy:
    def __init__(self):
        self.reset()
        self.observation_count = 0
        self.action_count = 0
        self.last_rgb_sha256 = None

    def reset(self):
        self.obs = None

    def update_obs(self, obs):
        self.obs = obs
        self.observation_count += 1
        camera = obs.get("vision", {}).get("cam_head", {})
        rgb = camera.get("color", camera.get("colors"))
        if rgb is not None:
            self.last_rgb_sha256 = hashlib.sha256(np.asarray(rgb).tobytes()).hexdigest()

    def get_action(self):
        if self.obs is None:
            raise ValueError("Observation required before action")
        action = {}
        for side in ("left", "right"):
            for key, dimension in ((f"{side}_arm_joint_state", 6), (f"{side}_ee_joint_state", 1)):
                array = np.asarray(self.obs["state"][key], dtype=np.float32)
                if array.shape != (dimension,) or not np.isfinite(array).all():
                    raise ValueError(f"Invalid dual_x5 observation: {key}")
                action[key] = array.copy()
        self.action_count += 1
        return [action]


async def run(args):
    root = source_path(args.cache)
    verify_source(root)
    sys.path[:0] = [str(root), str(root / "XPolicyLab")]
    from client_server.ws.model_client import WsModelClient
    from client_server.ws.model_server import PolicyServer, PolicyServerConfig
    policy = HoldPolicy()
    server = PolicyServer(policy, PolicyServerConfig(host="127.0.0.1", port=args.port))
    await server.start()
    try:
        if args.serve:
            print(json.dumps({"url": server.url, "policy": "measured-joint-hold", "embodiment": "dual_x5"}), flush=True)
            stopped = asyncio.Event()
            for sig in (signal.SIGINT, signal.SIGTERM):
                asyncio.get_running_loop().add_signal_handler(sig, stopped.set)
            await stopped.wait()
            value = {"observations": policy.observation_count, "actionChunks": policy.action_count}
        else:
            rgb = np.arange(32 * 48 * 3, dtype=np.uint8).reshape(32, 48, 3)
            state = {f"{side}_{part}_joint_state": np.asarray(values, dtype=np.float32)
                     for side in ("left", "right")
                     for part, values in (("arm", [0.1, -0.2, 0.3, 0.0, 0.2, -0.1]), ("ee", [1.0]))}
            def client_test():
                with WsModelClient(url=server.url, evaluation_id="clawspine-protocol-smoke",
                                   trial_id="synthetic-1", action_case_id="synthetic-1",
                                   connect_timeout_s=5, request_timeout_s=5, max_connect_attempts=1) as client:
                    client.call("reset")
                    client.call("update_obs", {"state": state, "vision": {"cam_head": {"color": rgb}},
                                               "instruction": "Protocol smoke fixture"})
                    actions = client.call("get_action")
                    for key in state:
                        np.testing.assert_array_equal(actions[0][key], state[key])
                    client.call("reset")
                return len(actions)
            chunks = await asyncio.to_thread(client_test)
            # reset was really dispatched through the upstream server.
            if policy.obs is not None or policy.observation_count != 1 or policy.action_count != 1:
                raise AssertionError("Upstream reset/observation/action lifecycle mismatch")
            if policy.last_rgb_sha256 != hashlib.sha256(rgb.tobytes()).hexdigest():
                raise AssertionError("RGB bytes changed in upstream transport")
            value = {"passed": True, "transport": "official XPolicyLab WebSocket/msgpack",
                     "syntheticObservation": True, "rgbShape": list(rgb.shape), "actionChunks": chunks,
                     "rgbSha256": hashlib.sha256(rgb.tobytes()).hexdigest(),
                     "jointActionDimensions": [6, 1, 6, 1], "resetVerified": True,
                     "sourceRevision": PIN["revision"], "xpolicylabRevision": PIN["xpolicylab"]["revision"],
                     "simulatorLaunched": False, "nativeDshTested": False, "taskSuccess": None}
    finally:
        await server.stop()
    if args.output:
        save(args.output, value)
    print(json.dumps(value, indent=2))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--serve", action="store_true")
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()
    if args.output and args.output.exists():
        parser.error("Report exists; use a new output path")
    try:
        asyncio.run(run(args))
    except Exception as error:
        if args.output:
            save(args.output, {"passed": False, "error": str(error), "simulatorLaunched": False, "taskSuccess": None})
        raise


if __name__ == "__main__":
    main()
