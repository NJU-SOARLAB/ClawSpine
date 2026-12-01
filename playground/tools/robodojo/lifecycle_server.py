"""Official XPolicyLab reset lifecycle, without any fallback robot policy.

EvalEnv requires a policy connection for reset. Native DSH actions enter through
the robot backend; asking this service for actions is an integration error.
"""
import argparse
import asyncio
import json
from pathlib import Path
import signal
import sys

from robodojo import DEFAULT_CACHE, source_path, verify_source


class LifecycleOnly:
    def reset(self):
        return None

    def update_obs(self, obs):
        raise RuntimeError("Native DSH owns observation and control; no fallback policy exists")

    def get_action(self):
        raise RuntimeError("Native DSH owns control; no fallback policy exists")


async def run(args):
    source = source_path(args.cache)
    verify_source(source)
    sys.path[:0] = [str(source), str(source / "XPolicyLab")]
    from client_server.ws.model_server import PolicyServer, PolicyServerConfig
    server = PolicyServer(LifecycleOnly(), PolicyServerConfig(host="127.0.0.1", port=args.port))
    await server.start()
    print(json.dumps({"url": server.url, "role": "reset-lifecycle-only", "fallbackPolicy": False}), flush=True)
    event = asyncio.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(sig, event.set)
    try:
        await event.wait()
    finally:
        await server.stop()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE)
    parser.add_argument("--port", type=int, default=0)
    asyncio.run(run(parser.parse_args()))
