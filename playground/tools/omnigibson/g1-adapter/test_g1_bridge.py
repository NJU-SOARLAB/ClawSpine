"""CPU-only comparisons against original pinned numerical code, not robot trials."""
from pathlib import Path
from types import SimpleNamespace
import ast, hashlib, importlib.util, importlib.metadata, json
import numpy as np
import pytest
import torch
from g1_bridge.bridge import NativeG1Bridge, ideal_pd_efforts, inverse_rotate_xyzw, xyzw_to_wxyz, initial_joint_positions, actuator_parameters
from g1_bridge.model import SPEC, WBC_JOINT_NAMES, NATIVE_JOINT_NAMES, IndexRobotModel
from g1_bridge.assets import retrieve_file_path
from g1_bridge.vendor.homie.policy.g1_homie_policy import G1HomiePolicyV2
from g1_bridge.vendor.homie.policy.g1_decoupled_whole_body_policy import G1DecoupledWholeBodyPolicy
from g1_bridge.vendor.homie.policy.identity_policy import IdentityPolicy

ROOT = Path(__file__).parent
ARENA = Path("/workspace")
LAB = ARENA / "submodules/IsaacLab/source/isaaclab/isaaclab"
WBC = ARENA / "isaaclab_arena_g1/g1_whole_body_controller/wbc_policy"

def original_functions(path, names, namespace):
    tree = ast.parse(path.read_text())
    nodes = [node for node in tree.body if isinstance(node, (ast.FunctionDef, ast.ClassDef)) and node.name in names]
    assert len(nodes) == len(names)
    exec(compile(ast.Module(body=nodes, type_ignores=[]), str(path), "exec"), namespace)
    return namespace

@pytest.fixture(scope="module")
def math_utils():
    spec = importlib.util.spec_from_file_location("native_isaac_math_cpu", LAB / "utils/math.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

def state(names=NATIVE_JOINT_NAMES, seed=1):
    rng = np.random.default_rng(seed)
    q = initial_joint_positions(names) + rng.uniform(-0.01, 0.01, 43).astype(np.float32)
    dq = rng.uniform(-0.1, 0.1, 43).astype(np.float32)
    quaternion = rng.normal(size=4); quaternion /= np.linalg.norm(quaternion)
    torso = rng.normal(size=4); torso /= np.linalg.norm(torso)
    return {"joint_names": list(names), "joint_positions": q, "joint_velocities": dq,
        "root_position_world": [1.0, -2.0, 0.76], "root_orientation_xyzw": quaternion,
        "root_linear_velocity_world": [0.15, -0.12, 0.02], "root_angular_velocity_world": [0.03, -0.01, 0.12],
        "torso_orientation_xyzw": torso, "torso_angular_velocity_world": [-0.02, 0.04, 0.10]}

def test_no_gpu_and_vendor_numerical_classes_are_original():
    assert not torch.cuda.is_available(), "These checks must run without any GPU device"
    print(json.dumps({"runtimeVersions": {name: importlib.metadata.version(name) for name in ["torch", "numpy", "onnxruntime", "PyYAML", "pytest"]}, "gpuAvailable": False}))
    manifest = json.loads((ROOT / "source-manifest.json").read_text())
    for item in manifest["files"]:
        assert hashlib.sha256((ARENA / item["source"]).read_bytes()).hexdigest() == item["sourceSha256"]
        assert hashlib.sha256((ROOT / item["vendored"]).read_bytes()).hexdigest() == item["vendoredSha256"]
    original_math = ast.parse((LAB / "utils/math.py").read_text())
    local_math = ast.parse((ROOT / "g1_bridge/native_math.py").read_text())
    original_fn = next(n for n in original_math.body if isinstance(n, ast.FunctionDef) and n.name == "quat_apply_inverse")
    local_fn = next(n for n in local_math.body if isinstance(n, ast.FunctionDef) and n.name == "quat_apply_inverse")
    assert ast.dump(original_fn, include_attributes=False) == ast.dump(local_fn, include_attributes=False)
    print(json.dumps({"originalReferenceSha256": {str(path.relative_to(ARENA)): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in [LAB / "utils/math.py", LAB / "actuators/actuator_pd.py", LAB / "actuators/actuator_base.py"]},
        "vendorSourceHashesVerifiedAgainstPinnedImage": len(manifest["files"])}))
    for name in ["g1_homie_policy.py", "g1_decoupled_whole_body_policy.py", "identity_policy.py"]:
        original = ast.parse((WBC / "policy" / name).read_text())
        vendored = ast.parse((ROOT / "g1_bridge/vendor/homie/policy" / name).read_text())
        old_classes = [ast.dump(node, include_attributes=False) for node in original.body if isinstance(node, ast.ClassDef)]
        new_classes = [ast.dump(node, include_attributes=False) for node in vendored.body if isinstance(node, ast.ClassDef)]
        assert old_classes == new_classes

def test_exact_joint_set_and_all_actuator_parameters():
    assert len(WBC_JOINT_NAMES) == len(NATIVE_JOINT_NAMES) == 43
    assert SPEC["groups"]["lower_body"] == list(range(15))
    assert len(SPEC["groups"]["upper_body"]) == 28
    assert len(SPEC["groups"]["body"]) == 29
    params = actuator_parameters(NATIVE_JOINT_NAMES)
    assert params["left_knee_joint"]["stiffness"] == 300
    assert params["left_knee_joint"]["effort_limit"] == 139
    assert params["left_wrist_yaw_joint"]["effort_limit"] == 5
    assert params["left_hand_thumb_0_joint"]["damping"] == 0.5
    assert params["left_hip_pitch_joint"]["friction"] is None
    with pytest.raises(ValueError):
        actuator_parameters(NATIVE_JOINT_NAMES[:29])

def test_world_body_frame_math_matches_original_isaac(math_utils):
    half = float(np.sqrt(0.5))
    np.testing.assert_allclose(xyzw_to_wxyz([0, 0, half, half]), [half, 0, 0, half], atol=1e-7)
    np.testing.assert_allclose(inverse_rotate_xyzw([0, 0, half, half], [1, 0, 0]), [0, -1, 0], atol=2e-7)
    for seed in range(30):
        s = state(seed=seed)
        q = np.asarray(s["root_orientation_xyzw"], dtype=np.float32)[[3, 0, 1, 2]]
        v = np.asarray(s["root_angular_velocity_world"], dtype=np.float32)
        expected = math_utils.quat_apply_inverse(torch.from_numpy(q)[None], torch.from_numpy(v)[None]).numpy()[0]
        np.testing.assert_allclose(inverse_rotate_xyzw(s["root_orientation_xyzw"], v), expected, atol=5e-8, rtol=1e-6)
    with pytest.raises(ValueError):
        xyzw_to_wxyz([0, 0, 0, 2])

def test_ideal_pd_efforts_match_original_native_compute():
    source = ast.parse((LAB / "actuators/actuator_pd.py").read_text())
    cls = next(n for n in source.body if isinstance(n, ast.ClassDef) and n.name == "IdealPDActuator")
    compute = next(n for n in cls.body if isinstance(n, ast.FunctionDef) and n.name == "compute")
    base = ast.parse((LAB / "actuators/actuator_base.py").read_text())
    base_cls = next(n for n in base.body if isinstance(n, ast.ClassDef) and n.name == "ActuatorBase")
    clip = next(n for n in base_cls.body if isinstance(n, ast.FunctionDef) and n.name == "_clip_effort")
    namespace = {"torch": torch, "ArticulationActions": SimpleNamespace}
    exec(compile(ast.Module(body=[compute, clip], type_ignores=[]), "native_ideal_pd_methods", "exec"), namespace)
    native = type("NativeIdealPDMethods", (), {"compute": namespace["compute"], "_clip_effort": namespace["_clip_effort"]})()
    native.stiffness = torch.tensor([SPEC["perJoint"][n]["stiffness"] for n in NATIVE_JOINT_NAMES], dtype=torch.float32)
    native.damping = torch.tensor([SPEC["perJoint"][n]["damping"] for n in NATIVE_JOINT_NAMES], dtype=torch.float32)
    native.effort_limit = torch.tensor([SPEC["perJoint"][n]["effort_limit"] for n in NATIVE_JOINT_NAMES], dtype=torch.float32)
    for seed in range(20):
        rng = np.random.default_rng(seed)
        q, dq, target = [rng.uniform(-3, 3, 43).astype(np.float32) for _ in range(3)]
        action = SimpleNamespace(joint_positions=torch.from_numpy(target), joint_velocities=torch.zeros(43), joint_efforts=torch.zeros(43))
        result = native.compute(action, torch.from_numpy(q), torch.from_numpy(dq)).joint_efforts.numpy()
        np.testing.assert_array_equal(ideal_pd_efforts(NATIVE_JOINT_NAMES, target, q, dq), result)

def test_real_onnx_controller_mapping_matches_original_native_action_term(math_utils):
    # Mandatory real pinned ONNX files. Missing assets FAIL, never silently skip.
    for name in ["stand.onnx", "walk.onnx"]:
        retrieve_file_path((ROOT / "assets" / name).resolve())
    actual = tuple(reversed(NATIVE_JOINT_NAMES))
    bridge = NativeG1Bridge(actual, ROOT / "assets")
    # A separate original numerical Homie instance, not the bridge's inference result.
    native_lower = G1HomiePolicyV2(IndexRobotModel(), "config/g1_homie_v2.yaml",
        str(ROOT / "assets/stand.onnx") + "," + str(ROOT / "assets/walk.onnx"), 1)
    native_policy = G1DecoupledWholeBodyPolicy(IndexRobotModel(), native_lower, IdentityPolicy(), 1)
    namespace = {"np": np, "torch": torch, "math_utils": math_utils, "ArticulationData": object}
    original_functions(WBC / "run_policy.py", ["convert_sim_joint_to_wbc_joint", "prepare_observations", "postprocess_actions"], namespace)
    action_tree = ast.parse((ARENA / "isaaclab_arena_g1/g1_env/mdp/actions/g1_decoupled_wbc_joint_action.py").read_text())
    action_cls = next(n for n in action_tree.body if isinstance(n, ast.ClassDef))
    methods = [n for n in action_cls.body if isinstance(n, ast.FunctionDef) and n.name in ["set_wbc_goal", "get_navigation_cmd_from_actions", "get_base_height_cmd_from_actions", "get_torso_orientation_rpy_cmd_from_actions", "process_actions"]]
    namespace.update(NUM_NAVIGATE_CMD=3, NUM_BASE_HEIGHT_CMD=1, NUM_TORSO_ORIENTATION_RPY_CMD=3)
    exec(compile(ast.Module(body=methods, type_ignores=[]), "native_g1_action_methods", "exec"), namespace)
    native_type = type("NativeActionMethods", (), {n.name: namespace[n.name] for n in methods})
    action = native_type(); action.num_envs = 1; action.action_dim = 50; action._num_joints = 43; action._wbc_version = "homie_v2"
    action._raw_actions = torch.zeros((1, 50)); action.device = torch.device("cpu")
    action._wbc_goal = {}; action.wbc_policy = native_policy; action.robot_model = IndexRobotModel()
    action.wbc_g1_joints_order = {name: i for i, name in enumerate(WBC_JOINT_NAMES)}
    rng = np.random.default_rng(728)
    maximum_target_difference = 0.0
    maximum_history_difference = 0.0
    for i in range(48):
        s = state(actual, i)
        actual_to_native = [actual.index(name) for name in NATIVE_JOINT_NAMES]
        quat = torch.tensor(np.asarray(s["root_orientation_xyzw"], dtype=np.float32)[[3, 0, 1, 2]])[None]
        torso = torch.tensor(np.asarray(s["torso_orientation_xyzw"], dtype=np.float32)[[3, 0, 1, 2]])[None]
        link = torch.zeros((1, 1, 13)); link[0, 0, 3:7] = torso[0]; link[0, 0, -3:] = torch.tensor(s["torso_angular_velocity_world"])
        data = SimpleNamespace(joint_names=list(NATIVE_JOINT_NAMES), joint_pos=torch.from_numpy(s["joint_positions"][actual_to_native])[None],
            joint_vel=torch.from_numpy(s["joint_velocities"][actual_to_native])[None], root_link_pos_w=torch.tensor([s["root_position_world"]]), root_link_quat_w=quat,
            root_link_lin_vel_b=math_utils.quat_apply_inverse(quat, torch.tensor([s["root_linear_velocity_world"]])),
            root_link_ang_vel_b=math_utils.quat_apply_inverse(quat, torch.tensor([s["root_angular_velocity_world"]])),
            body_link_state_w=link, body_names=["torso_link"])
        action._asset = SimpleNamespace(data=data)
        command = np.concatenate((initial_joint_positions(NATIVE_JOINT_NAMES) + rng.uniform(-0.05, 0.05, 43).astype(np.float32),
            np.asarray([0, 0, 0] if i % 12 < 6 else [0.15, -0.05, 0.1], dtype=np.float32), np.asarray([0.73 + i * 0.0005, 0.02, -0.01, 0.03], dtype=np.float32)))
        original_command = command.copy()
        action.process_actions(torch.from_numpy(command)[None])
        expected = action._processed_actions.numpy()[0, [NATIVE_JOINT_NAMES.index(name) for name in actual]]
        result = bridge.targets(command, s)
        np.testing.assert_allclose(result, expected, atol=1e-5, rtol=1e-5)
        np.testing.assert_array_equal(command, original_command)
        np.testing.assert_allclose(bridge.lower.obs_tensor.numpy(), native_lower.obs_tensor.numpy(), atol=1e-6, rtol=1e-5)
        np.testing.assert_array_equal(bridge.policy_joint_observation(s)[0], s["joint_positions"][actual_to_native])
        maximum_target_difference = max(maximum_target_difference, float(np.abs(result - expected).max()))
        maximum_history_difference = max(maximum_history_difference, float(np.abs(bridge.lower.obs_tensor.numpy() - native_lower.obs_tensor.numpy()).max()))
    print(json.dumps({"scope": "CPU-original-numerical-code-comparison-not-OG-physics", "controlSteps": 48,
        "standAndWalkPoliciesExercised": True, "actualJointOrderPermuted": True,
        "maximumTargetDifference": maximum_target_difference, "maximumRecurrentHistoryDifference": maximum_history_difference,
        "targetTolerance": {"atol": 1e-5, "rtol": 1e-5}, "historyTolerance": {"atol": 1e-6, "rtol": 1e-5}}))

def test_asset_loader_never_downloads_or_uses_wrong_checkpoint(tmp_path):
    with pytest.raises(ValueError):
        retrieve_file_path("https://example.com/stand.onnx", force_download=True)
    fake = tmp_path / "stand.onnx"; fake.write_bytes(b"not the real policy")
    with pytest.raises(ValueError):
        retrieve_file_path(fake)
