"""G1 Humanoid tool wrappers — pure sensor query tools.

Each tool class wraps a bridge method to conform to the ClawSpine ToolRegistry
interface (name, description, parameters_schema, exclusive_resources,
preemptible, timeout_s, execute).

v2: Tools are stateless sensor queries only.  Locomotion commands (walk_to,
turn_to) are now Agent-callable Low Reflexes in reflexes/*.py.

Loaded dynamically by ClawSpine's plugin system via register_tools().

Spatial RAG is deliberately not discovered here. It is an independent,
optional High Reflex plugin and must be installed through the Agent runtime.
"""

from __future__ import annotations

import logging
from pathlib import Path

logger = logging.getLogger("clawspine.tools.g1")

_TOOLS_DIR = Path(__file__).parent


class G1GetJointStatesTool:
    def __init__(self, bridge):
        self._bridge = bridge

    @property
    def name(self): return "get_joint_states"
    @property
    def description(self): return "Get current joint angles, velocities, and torques for all 29 G1 motors"
    @property
    def parameters_schema(self):
        return {
            "type": "object",
            "properties": {
                "joints": {
                    "type": "array", "items": {"type": "string"},
                    "description": "Specific joint names to query (empty = all 29)",
                },
            },
        }
    @property
    def exclusive_resources(self): return []
    @property
    def preemptible(self): return False
    @property
    def timeout_s(self): return 5.0

    async def execute(self, args, cancel_event=None):
        return await self._bridge.get_joint_states(args, cancel_event)


class G1GetIMUTool:
    def __init__(self, bridge):
        self._bridge = bridge

    @property
    def name(self): return "get_imu"
    @property
    def description(self): return "Get IMU data: quaternion, angular velocity, linear acceleration, RPY"
    @property
    def parameters_schema(self):
        return {"type": "object", "properties": {}}
    @property
    def exclusive_resources(self): return []
    @property
    def preemptible(self): return False
    @property
    def timeout_s(self): return 5.0

    async def execute(self, args, cancel_event=None):
        return await self._bridge.get_imu(args, cancel_event)


class G1GetBatteryTool:
    def __init__(self, bridge):
        self._bridge = bridge

    @property
    def name(self): return "get_battery"
    @property
    def description(self): return "Get battery state: SOC percentage, voltage, current"
    @property
    def parameters_schema(self):
        return {"type": "object", "properties": {}}
    @property
    def exclusive_resources(self): return []
    @property
    def preemptible(self): return False
    @property
    def timeout_s(self): return 5.0

    async def execute(self, args, cancel_event=None):
        return await self._bridge.get_battery(args, cancel_event)


class G1GetPoseTool:
    def __init__(self, bridge):
        self._bridge = bridge

    @property
    def name(self): return "get_pose"
    @property
    def description(self): return (
        "Get current G1 position and orientation in the GLOBAL/WORLD frame from odometry. "
        "Returns (x, y, z, yaw) in world coordinates. "
        "WARNING: These are global coordinates — do NOT pass them directly to walk_to or turn_to, "
        "which expect RELATIVE body-frame displacements."
    )
    @property
    def parameters_schema(self):
        return {"type": "object", "properties": {}}
    @property
    def exclusive_resources(self): return []
    @property
    def preemptible(self): return False
    @property
    def timeout_s(self): return 5.0

    async def execute(self, args, cancel_event=None):
        return await self._bridge.get_pose(args, cancel_event)


class G1GetCameraRGBTool:
    def __init__(self, bridge):
        self._bridge = bridge

    @property
    def name(self): return "get_camera_rgb"
    @property
    def description(self): return "Get the latest RGB camera frame as base64 JPEG (1280x736)"
    @property
    def parameters_schema(self):
        return {"type": "object", "properties": {}}
    @property
    def exclusive_resources(self): return []
    @property
    def preemptible(self): return False
    @property
    def timeout_s(self): return 5.0

    async def execute(self, args, cancel_event=None):
        return await self._bridge.get_camera_rgb(args, cancel_event)


class G1GetCameraDepthTool:
    def __init__(self, bridge):
        self._bridge = bridge

    @property
    def name(self): return "get_camera_depth"
    @property
    def description(self): return "Get latest depth frame statistics and optionally raw 16-bit PNG (224x128)"
    @property
    def parameters_schema(self):
        return {
            "type": "object",
            "properties": {
                "include_raw": {
                    "type": "boolean", "default": False,
                    "description": "Include base64-encoded 16-bit PNG depth image",
                },
            },
        }
    @property
    def exclusive_resources(self): return []
    @property
    def preemptible(self): return False
    @property
    def timeout_s(self): return 5.0

    async def execute(self, args, cancel_event=None):
        return await self._bridge.get_camera_depth(args, cancel_event)


class G1GetCameraInfoTool:
    def __init__(self, bridge):
        self._bridge = bridge

    @property
    def name(self): return "get_camera_info"
    @property
    def description(self): return "Get RGBD camera intrinsic parameters (K, P, distortion)"
    @property
    def parameters_schema(self):
        return {"type": "object", "properties": {}}
    @property
    def exclusive_resources(self): return []
    @property
    def preemptible(self): return False
    @property
    def timeout_s(self): return 5.0

    async def execute(self, args, cancel_event=None):
        return await self._bridge.get_camera_info(args, cancel_event)


def register_tools(tool_registry, bridge, reflex_engine=None):
    """Register all G1 humanoid tools (pure sensor queries only).

    Locomotion reflexes (walk_to, turn_to) are registered separately
    via register_reflexes() if a reflex_engine is provided.
    """
    tool_registry.register(G1GetJointStatesTool(bridge))
    tool_registry.register(G1GetIMUTool(bridge))
    tool_registry.register(G1GetBatteryTool(bridge))
    tool_registry.register(G1GetPoseTool(bridge))
    tool_registry.register(G1GetCameraRGBTool(bridge))
    tool_registry.register(G1GetCameraDepthTool(bridge))
    tool_registry.register(G1GetCameraInfoTool(bridge))
    logger.info(
        "Registered G1 tools: get_joint_states, get_imu, get_battery, "
        "get_pose, get_camera_rgb, get_camera_depth, get_camera_info"
    )

    # Register callable reflexes if engine available
    if reflex_engine is not None:
        register_reflexes(reflex_engine, bridge)


def register_reflexes(reflex_engine, bridge):
    """Register reflexes from embodied.yaml definitions.

    Reads the 'reflexes' section of embodied.yaml and registers each reflex
    dynamically based on its type and properties:
    - callable=true: load handler class from .py file (e.g. WalkToReflex)
    - subscribe="timer:N": load code from handler .py, register as timer reflex
    - type=high: skip (handled by OpenClaw extension as HR agents)
    """
    import importlib.util
    import yaml

    embodied_path = _TOOLS_DIR / "embodied.yaml"
    if not embodied_path.exists():
        logger.warning("No embodied.yaml found at %s — skipping reflex registration", embodied_path)
        return

    with open(embodied_path) as f:
        embodied = yaml.safe_load(f) or {}

    reflexes = embodied.get("reflexes", [])
    if not reflexes:
        logger.info("No reflexes defined in embodied.yaml")
        return

    for reflex_def in reflexes:
        name = reflex_def.get("name")
        rtype = reflex_def.get("type", "low")
        handler_path = reflex_def.get("handler")
        is_callable = reflex_def.get("callable", False)
        subscribe = reflex_def.get("subscribe", "")
        emits = reflex_def.get("emits", [])
        lifecycle = reflex_def.get("lifecycle", "persistent")

        if not name:
            continue

        # Skip high reflexes — they are HR agents managed by the extension
        if rtype == "high":
            logger.debug("Skipping high reflex '%s' (managed by extension)", name)
            continue

        handler_file = _TOOLS_DIR / handler_path if handler_path else None

        if is_callable and handler_file and handler_file.exists():
            # Callable reflex: dynamically import the handler class
            # Convention: handler .py exports a class named {Name}Reflex (PascalCase)
            # e.g. walk_to.py → WalkToReflex, turn_to.py → TurnToReflex
            spec = importlib.util.spec_from_file_location(
                f"reflex_{name}", str(handler_file)
            )
            mod = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(mod)

            # Find the reflex class: look for *Reflex class
            reflex_cls = None
            for attr_name in dir(mod):
                attr = getattr(mod, attr_name)
                if isinstance(attr, type) and attr_name.endswith("Reflex") and attr_name != "Reflex":
                    reflex_cls = attr
                    break

            if reflex_cls is None:
                logger.warning("No *Reflex class found in %s — skipping '%s'", handler_file, name)
                continue

            reflex_engine.register_callable(reflex_cls(bridge))
            logger.info("Registered callable reflex: %s (from %s)", name, handler_path)

        elif subscribe and handler_file and handler_file.exists():
            # Data-stream / timer reflex: load code and register
            code = handler_file.read_text()
            reflex_engine.register(
                name=name,
                data_handler={
                    "subscribe": subscribe,
                    "code": code,
                    "emits": emits,
                },
                event_handler={"trigger": "", "code": ""},
                lifecycle=lifecycle,
            )
            logger.info("Registered %s reflex: %s (subscribe=%s)", rtype, name, subscribe)

        else:
            logger.warning(
                "Reflex '%s' has no handler file or unrecognized config — skipping",
                name,
            )
