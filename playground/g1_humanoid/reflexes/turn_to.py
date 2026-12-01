"""turn_to — Agent-callable Low Reflex for G1 rotation.

This is a "callable reflex": it responds to tool_call messages (same interface
as a Tool) but is registered as a Low Reflex because it has rich event
capabilities (progress/completed/failed/cancelled) and holds exclusive
resources (chassis).

The control logic (closed-loop P-controller with odom feedback) is extracted
from bridge.py.  The bridge still owns the ROS publishers and sensor state;
this reflex delegates to bridge for those.
"""

from __future__ import annotations

import logging

logger = logging.getLogger("clawspine.reflex.turn_to")


class TurnToReflex:
    """Agent-callable Low Reflex: turn G1 to a target heading angle."""

    # --- Callable reflex metadata (mirrors Tool protocol) ---
    name = "turn_to"
    description = (
        "Turn the G1 to a target heading angle with closed-loop yaw control. "
        "Emits real-time events during execution: turn_progress (every 1s with "
        "yaw_deg, yaw_error_deg, progress 0-1), turn_completed (on arrival), "
        "turn_failed (on timeout), turn_cancelled (if preempted). "
        "Prefer this over manual angular velocity — it handles smooth "
        "deceleration near the target angle."
    )
    parameters_schema = {
        "type": "object",
        "properties": {
            "angle": {
                "type": "number",
                "description": "Target angle in degrees. Positive = counter-clockwise (left), negative = clockwise (right)",
            },
            "mode": {
                "type": "string",
                "enum": ["relative", "absolute"],
                "default": "relative",
                "description": "relative: turn by angle from current heading. absolute: turn to absolute yaw.",
            },
            "speed": {
                "type": "number",
                "default": 0.5,
                "description": "Angular speed (rad/s, max 1.5)",
            },
        },
        "required": ["angle"],
    }
    exclusive_resources = ["chassis"]
    preemptible = True
    timeout_s = 60.0

    # --- Reflex metadata ---
    reflex_type = "low"
    callable = True  # distinguishes from data-stream reflexes
    emits = ["turn_progress", "turn_completed", "turn_failed", "turn_cancelled"]

    def __init__(self, bridge):
        self._bridge = bridge

    async def execute(self, args: dict, cancel_event=None) -> dict:
        """Execute turn_to — delegates to bridge method."""
        return await self._bridge.turn_to(args, cancel_event)
