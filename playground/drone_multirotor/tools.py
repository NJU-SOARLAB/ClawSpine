"""ClawSpine tools for Multirotor Drone (PX4 + MAVROS 2 / px4_ros_com).

ROS 2 interface based on PX4 ROS 2 bridge (px4_msgs):
  Subscribed topics (from PX4 → ROS 2):
    /fmu/out/vehicle_attitude        (px4_msgs/VehicleAttitude)
    /fmu/out/vehicle_local_position  (px4_msgs/VehicleLocalPosition)
    /fmu/out/vehicle_global_position (px4_msgs/VehicleGlobalPosition)
    /fmu/out/battery_status          (px4_msgs/BatteryStatus)
    /fmu/out/vehicle_land_detected   (px4_msgs/VehicleLandDetected)
    /fmu/out/takeoff_status          (px4_msgs/TakeoffStatus)
    /fmu/out/sensor_gps              (px4_msgs/SensorGps)

  Published topics (ROS 2 → PX4):
    /fmu/in/vehicle_command          (px4_msgs/VehicleCommand)
    /fmu/in/offboard_control_mode    (px4_msgs/OffboardControlMode)
    /fmu/in/trajectory_setpoint      (px4_msgs/TrajectorySetpoint)

  Key VehicleCommand IDs:
    22  = NAV_TAKEOFF
    21  = NAV_LAND
    20  = NAV_RETURN_TO_LAUNCH
    176 = DO_SET_MODE (arm/disarm, mode changes)
    400 = COMPONENT_ARM_DISARM (arm=1, disarm=0)
"""

from __future__ import annotations

import asyncio
import logging
import math
from typing import Any

logger = logging.getLogger("clawspine.tools.drone")


class TakeoffTool:
    """Tool: arm and takeoff to specified altitude."""

    @property
    def name(self): return "takeoff"
    @property
    def description(self): return "Arm the drone and takeoff to specified altitude"
    @property
    def parameters_schema(self):
        return {
            "type": "object",
            "properties": {
                "altitude": {
                    "type": "number", "default": 10.0,
                    "description": "Target altitude in meters AGL (max 120m)",
                },
            },
        }
    @property
    def exclusive_resources(self): return ["flight_controller"]
    @property
    def preemptible(self): return True
    @property
    def timeout_s(self): return 30.0

    async def execute(self, args: dict, cancel_event=None) -> dict:
        altitude = min(args.get("altitude", 10.0), 120.0)
        logger.info("Drone takeoff: altitude=%.1fm", altitude)
        # In production:
        # 1. Publish VehicleCommand(COMPONENT_ARM_DISARM, param1=1) to arm
        # 2. Switch to offboard mode
        # 3. Publish TrajectorySetpoint with position=[NaN, NaN, -altitude]
        return {"status": "airborne", "altitude": altitude, "armed": True}


class LandTool:
    """Tool: land at current position."""

    @property
    def name(self): return "land"
    @property
    def description(self): return "Land the drone at current position"
    @property
    def parameters_schema(self):
        return {"type": "object", "properties": {}}
    @property
    def exclusive_resources(self): return ["flight_controller"]
    @property
    def preemptible(self): return False  # Landing should not be interrupted
    @property
    def timeout_s(self): return 30.0

    async def execute(self, args: dict, cancel_event=None) -> dict:
        logger.info("Drone land")
        # In production: Publish VehicleCommand(NAV_LAND)
        return {"status": "landed", "armed": False}


class FlyToTool:
    """Tool: fly to target position in local NED frame."""

    @property
    def name(self): return "fly_to"
    @property
    def description(self): return "Fly to target position (x, y, altitude) in local NED frame"
    @property
    def parameters_schema(self):
        return {
            "type": "object",
            "properties": {
                "x": {"type": "number", "description": "North position (meters)"},
                "y": {"type": "number", "description": "East position (meters)"},
                "altitude": {"type": "number", "description": "Altitude AGL (meters, positive up)"},
                "speed": {"type": "number", "default": 5.0, "description": "Max speed (m/s, max 15)"},
                "yaw": {"type": "number", "description": "Desired yaw angle (radians), NaN to ignore"},
            },
            "required": ["x", "y", "altitude"],
        }
    @property
    def exclusive_resources(self): return ["flight_controller"]
    @property
    def preemptible(self): return True
    @property
    def timeout_s(self): return 60.0

    async def execute(self, args: dict, cancel_event=None) -> dict:
        x = args.get("x", 0)
        y = args.get("y", 0)
        alt = args.get("altitude", 10.0)
        speed = min(args.get("speed", 5.0), 15.0)
        logger.info("Drone fly_to: (%.1f, %.1f, %.1f), speed=%.1f", x, y, alt, speed)
        # In production: Publish TrajectorySetpoint with position=[x, y, -alt]
        return {"final_position": [x, y, alt], "speed": speed}


class GetAltitudeTool:
    """Tool: get current altitude from barometer and GPS."""

    @property
    def name(self): return "get_altitude"
    @property
    def description(self): return "Get current altitude (AGL and AMSL)"
    @property
    def parameters_schema(self):
        return {"type": "object", "properties": {}}
    @property
    def exclusive_resources(self): return []
    @property
    def preemptible(self): return False
    @property
    def timeout_s(self): return 5.0

    async def execute(self, args: dict, cancel_event=None) -> dict:
        # In production: reads from /fmu/out/vehicle_local_position (z = -altitude)
        return {
            "altitude_agl": 0.0,       # Above ground level
            "altitude_amsl": 100.0,    # Above mean sea level
            "terrain_altitude": 100.0,  # Terrain height AMSL
            "vertical_speed": 0.0,
        }


class GetGPSTool:
    """Tool: get GPS coordinates."""

    @property
    def name(self): return "get_gps"
    @property
    def description(self): return "Get current GPS coordinates (lat, lon, alt)"
    @property
    def parameters_schema(self):
        return {"type": "object", "properties": {}}
    @property
    def exclusive_resources(self): return []
    @property
    def preemptible(self): return False
    @property
    def timeout_s(self): return 5.0

    async def execute(self, args: dict, cancel_event=None) -> dict:
        # In production: reads from /fmu/out/vehicle_global_position
        return {
            "latitude": 47.397742,     # Example: PX4 SITL default
            "longitude": 8.545594,
            "altitude_amsl": 488.0,
            "eph": 0.5,                # Horizontal precision (m)
            "epv": 0.8,                # Vertical precision (m)
            "satellites_used": 12,
        }


class HoverTool:
    """Tool: hold position at current location."""

    @property
    def name(self): return "hover"
    @property
    def description(self): return "Hold position at current location for specified duration"
    @property
    def parameters_schema(self):
        return {
            "type": "object",
            "properties": {
                "duration_s": {
                    "type": "number", "default": 10.0,
                    "description": "How long to hover in seconds",
                },
            },
        }
    @property
    def exclusive_resources(self): return ["flight_controller"]
    @property
    def preemptible(self): return True
    @property
    def timeout_s(self): return 120.0

    async def execute(self, args: dict, cancel_event=None) -> dict:
        duration = args.get("duration_s", 10.0)
        logger.info("Drone hover: %.1fs", duration)
        # In production: Publish TrajectorySetpoint at current position
        # with velocity=[0,0,0] for duration
        return {"status": "hovering", "duration_s": duration}


def register_drone_tools(tool_registry):
    """Register all multirotor drone tools."""
    tool_registry.register(TakeoffTool())
    tool_registry.register(LandTool())
    tool_registry.register(FlyToTool())
    tool_registry.register(GetAltitudeTool())
    tool_registry.register(GetGPSTool())
    tool_registry.register(HoverTool())
    logger.info("Registered drone tools: takeoff, land, fly_to, get_altitude, get_gps, hover")
