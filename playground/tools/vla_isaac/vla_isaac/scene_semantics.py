"""Pinned fixture semantics, explicitly separate from detector/physical evidence."""
from copy import deepcopy


ARENA_REVISION = "aad4f25f44cc439c363c2b60f1fd170dfd10d2a5"
SCENE_ROOT = "/World/envs/env_0/galileo_locomanip"
EXPECTED_TASK_DESCRIPTION = (
    "Pick up the brown box from the shelf, and place it into the blue bin on the table located at the"
    " right of the shelf."
)


def authored_scene_catalog(readiness, task_description, prim_exists):
    """Only publish aliases after exact fixture paths exist on the actual stage.

    `prim_exists` is a read-only actual USD stage query supplied by the simulator
    owner. Aliases resolve to one already measured object; they do not create a
    target or override the executable goal catalog, physical witness or Safety.
    """
    if readiness.get("status") != "passed" or readiness.get("environment") != "galileo_g1_locomanip_pick_and_place":
        raise ValueError("pinned passed Galileo readiness is required for authored semantic labels")
    if task_description != EXPECTED_TASK_DESCRIPTION:
        raise ValueError("native Arena task descriptor changed; semantic aliases require revalidation")
    assets = readiness["assets"]
    for name in ("brown_box", "blue_sorting_bin"):
        expected = f"/World/envs/env_0/{name}"
        if assets[name]["primPath"] != expected or not prim_exists(expected):
            raise ValueError("authored object label has no exact current scene asset")
    for fixture in ("shelf", "table"):
        path = f"{SCENE_ROOT}/TaskAssets/{fixture}"
        if not prim_exists(path) or not any(item.startswith(path + "/")
                for item in assets["galileo_locomanip"]["enabledColliders"]):
            raise ValueError("authored support relation has no actual pinned collider fixture")
    return {
        "provenance": {"kind": "authored-pinned-arena-scene-metadata", "arenaRevision": ARENA_REVISION,
            "nativeTaskDescription": task_description,
            "source": "isaaclab_arena_environments/galileo_g1_locomanip_pick_and_place_environment.py",
            "actualStagePathsVerified": True, "detectorPrediction": False,
            "physicalCompletionEvidence": False},
        "objects": {
            "brown_box": {"objectId": "brown_box", "snapshotObjectKey": "brown_box",
                "primPath": assets["brown_box"]["primPath"],
                "label": "brown cardboard box / 棕色纸箱",
                "aliases": ["brown box", "brown cardboard box", "棕色箱子", "棕色纸箱", "货架上的棕色箱子"],
                "role": "only movable pickup target in the executable goal catalog",
                "initialAuthoredSupportPrimPath": SCENE_ROOT + "/TaskAssets/shelf"},
            "blue_sorting_bin": {"objectId": "blue_sorting_bin", "snapshotObjectKey": "blue_sorting_bin",
                "primPath": assets["blue_sorting_bin"]["primPath"],
                "label": "blue sorting bin / 蓝色收纳筐",
                "aliases": ["blue bin", "blue sorting bin", "blue tray", "blue basket", "蓝色筐", "蓝筐",
                    "蓝色收纳筐", "蓝色分拣筐", "桌上的蓝色筐", "旁边桌子的蓝色筐"],
                "role": "the same single shallow blue destination container; not a substituted object",
                "authoredSupportPrimPath": SCENE_ROOT + "/TaskAssets/table",
                "authoredLocation": "on the table adjacent to/right of the source shelf"},
        },
        "supportRelations": [
            {"subjectObjectId": "brown_box", "relation": "initially placed on source shelf",
                "supportPrimPath": SCENE_ROOT + "/TaskAssets/shelf", "sourceId": "shelf"},
            {"subjectObjectId": "blue_sorting_bin", "relation": "destination container on adjacent table",
                "supportPrimPath": SCENE_ROOT + "/TaskAssets/table", "destinationId": "blue_sorting_bin"},
        ],
        "relationScope": "Authored fixture layout at preparation, not continuous contact or completion evidence. Read current measured poses/cameras during motion.",
        "coordinateCaveat": "The world origin is not the floor. Negative world z alone does not imply an object is below the floor or that its table is absent.",
        "aliasScope": "These labels denote the SAME verified asset IDs, not interchangeable replacement containers. Unknown or genuinely ambiguous objects remain unsupported; consult actual imagery and the exact executable catalog.",
        "authority": "Semantic grounding only. Does not authorize motion, force a Safeguard allow verdict, or add an executable goal.",
    }


def bind_measured_poses(catalog, snapshot):
    result = deepcopy(catalog)
    if result is None or snapshot is None:
        return result
    for object_id, metadata in result["objects"].items():
        if object_id not in snapshot["objects"]:
            raise ValueError("authored object ID is missing from actual measured object map")
        metadata["measuredPose"] = deepcopy(snapshot["objects"][object_id])
        metadata["measuredAtMs"] = snapshot["capturedAtMs"]
        metadata["snapshotSequence"] = snapshot["sequence"]
    return result
