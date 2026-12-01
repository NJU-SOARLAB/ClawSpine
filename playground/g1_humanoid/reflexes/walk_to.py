"""walk_to — Agent-callable Low Reflex for G1 locomotion.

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

logger = logging.getLogger("clawspine.reflex.walk_to")


class WalkToReflex:
    """Agent-callable Low Reflex: walk G1 to a target (x, y) position."""

    # --- Callable reflex metadata (mirrors Tool protocol) ---
    name = "walk_to"
    description = (
        "Walk the G1 by a RELATIVE displacement in the robot's body frame. "
        "x = forward/backward distance, y = left/right distance, both in meters. "
        "These are NOT global coordinates — they are relative to the robot's "
        "current position and heading. Example: walk_to(x=1.5, y=0) walks 1.5m "
        "straight ahead; walk_to(x=1.0, y=0.5) walks forward-left. "
        "Emits milestone events: walk_progress (25%/50%/75%), walk_completed, "
        "walk_failed, walk_cancelled. "
        "Handles obstacle deceleration and heading correction automatically."
    )
    parameters_schema = {
        "type": "object",
        "properties": {
            "x": {
                "type": "number",
                "description": (
                    "Forward distance in meters (robot body frame). "
                    "Positive = forward, negative = backward. "
                    "NOT a global/world coordinate — relative to current pose."
                ),
            },
            "y": {
                "type": "number",
                "description": (
                    "Lateral distance in meters (robot body frame). "
                    "Positive = left, negative = right. "
                    "NOT a global/world coordinate — relative to current pose."
                ),
            },
            "speed": {"type": "number", "default": 0.5, "description": "Walking speed (m/s, max 1.5)"},
        },
        "required": ["x", "y"],
    }
    exclusive_resources = ["chassis"]
    preemptible = True
    timeout_s = 60.0

    # --- Reflex metadata ---
    reflex_type = "low"
    callable = True  # distinguishes from data-stream reflexes
    emits = ["walk_progress", "walk_completed", "walk_failed", "walk_cancelled"]

    def __init__(self, bridge):
        self._bridge = bridge

    async def execute(self, args: dict, cancel_event=None) -> dict:
        """Execute walk_to — delegates to bridge method."""
        return await self._bridge.walk_to(args, cancel_event)
