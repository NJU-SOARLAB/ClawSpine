"""Scene data assembly. No task program, goal predicate or runtime scene writer."""
from copy import deepcopy
import hashlib
import json
import math
from pathlib import Path


def load_scene_configuration(path):
    raw = Path(path).read_bytes()
    data = json.loads(raw)
    if not isinstance(data, dict) or data.get("schema") != "clawspine.scene-configuration.v1":
        raise ValueError("expected clawspine.scene-configuration.v1 scene data")
    if not isinstance(data.get("background"), dict) or not isinstance(data.get("objects", []), list):
        raise ValueError("scene requires a background and optional objects array")
    names = {"scene", "robot"}
    for obj in data.get("objects", []):
        name = obj.get("name")
        if not isinstance(name, str) or not name.isidentifier() or name in names:
            raise ValueError("scene object names must be unique identifiers")
        names.add(name)
        if not isinstance(obj.get("registryName"), str):
            raise ValueError("scene object requires registryName")
        value = obj.get("pose", {})
        for key, count in (("position", 3), ("quaternionWxyz", 4)):
            values = value.get(key)
            if not isinstance(values, list) or len(values) != count or any(type(v) not in (int, float) or not math.isfinite(v) for v in values):
                raise ValueError("scene object pose requires finite position and quaternionWxyz")
    return data, {"configurationSha256": hashlib.sha256(raw).hexdigest(), "configurationSchema": data["schema"]}


def build_scene_assets(data, fallback_usd, floor_z):
    from isaaclab_arena.assets.asset_registry import AssetRegistry
    from isaaclab_arena.assets.background import Background
    from isaaclab_arena.utils.pose import Pose
    registry = AssetRegistry()
    background_data = data.get("background", {}) if data else {}
    source = registry.get_asset_by_name(background_data["registryName"])() if "registryName" in background_data else None
    background = Background("scene", source.usd_path if source else fallback_usd,
        object_min_z=source.object_min_z if source else floor_z - 1.,
        initial_pose=source.initial_pose if source else None)
    assets, metadata = [background], []
    for row in data.get("objects", []) if data else []:
        pose = row["pose"]
        asset = registry.get_asset_by_name(row["registryName"])(instance_name=row["name"],
            initial_pose=Pose(position_xyz=tuple(pose["position"]), rotation_wxyz=tuple(pose["quaternionWxyz"])))
        assets.append(asset)
        metadata.append({"name": row["name"], "label": row.get("label", row["name"]),
            "registryName": row["registryName"], "sourceUsd": asset.usd_path,
            "objectType": asset.object_type.value, "initialPose": deepcopy(pose), "scale": list(asset.scale)})
    return assets, metadata


def configure_scene_contacts(cfg, assets, data):
    """Optional public touch sensors described as data, not success conditions."""
    objects = {asset.name: asset for asset in assets}
    metadata = []
    for row in data.get("contacts", []) if data else []:
        name, object_name = row["name"], row["object"]
        if not name.isidentifier() or object_name not in objects:
            raise ValueError("invalid scene contact sensor name/object")
        filters = list(row.get("filterPrimPaths", []))
        sensor = objects[object_name].get_contact_sensor_cfg(filters)
        sensor.update_period = 0.0
        sensor.history_length = max(4, cfg.decimation)
        sensor.max_contact_data_count_per_prim = 128
        sensor.track_pose = True
        setattr(cfg.scene, name, sensor)
        metadata.append({"name": name, "object": object_name, "sensorPrimPath": sensor.prim_path,
            "filterPrimPaths": filters, "quantity": "normal-force-vector-world; not friction force"})
    return metadata
