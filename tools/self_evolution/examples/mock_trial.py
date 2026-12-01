"""CPU-only adapter demonstrating prepare-once and isolated episode state."""
from pathlib import Path
import time


class MockAdapter:
    def __init__(self, config):
        self.config = config
        self.prepared = 0
        self.runs = 0

    def prepare(self):
        self.prepared += 1
        if self.config.get("prepare_raise"):
            raise RuntimeError("mock environment unavailable")

    def run(self, task, episode_dir: Path):
        self.runs += 1
        (episode_dir / "session" / "trace.json").write_text('{"mock":true}')
        if task.get("sleep_seconds"):
            time.sleep(task["sleep_seconds"])
        if task.get("raise"):
            raise RuntimeError("mock input unavailable")
        return {"outcome": "completed", "evaluations": [{"task_id": task["id"],
                "success": bool(task.get("success", True)), "scope": "mock", "mock": True}],
                "usage": [], "artifacts": {"prepared_count": self.prepared, "run_count": self.runs},
                "release": {"episode_released": True}}

    def close(self):
        if self.config.get("close_raise"):
            raise RuntimeError("mock cleanup failed")
        return {"closed": True, "prepared_count": self.prepared, "run_count": self.runs,
                "scope": "mock; no model or GPU called"}


def create(config):
    return MockAdapter(config)
