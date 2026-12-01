"""Isolated native OG scene + original G1 standing/views authoring canary.

No DSH, task judge, GR00T query, assisted grasp or motion-completion claim.
Requires a root-coordinated GPU window; the default environment wrapper masks GPU.
"""
import argparse
import hashlib
import io
import json
import math
import os
from pathlib import Path
import random
import sys
import time
import traceback
import uuid

# Promotion-only path parameterization. The running 2026-09-12 experiment still
# uses its separately frozen private source; this copy is not retroactive proof.
ROOT = Path(os.environ.get('CLAWSPINE_OG_STATE_ROOT',
    str(Path.home()/'.local/state/clawspine/omnigibson-development'))).expanduser().resolve()
ADAPTER = ROOT / 'g1-adapter'
ROBOT_MODEL = 'clawspine_g1_native_v1'
USD = ROOT / 'public-g1-assets/g1_29dof_with_hand_rev_1_0.usd'
USD_SHA = 'a7a2bab76981d19a1d76adecdfffec9b52afa34df9ba8e288ccedf410d3ce6bd'
RIGID_ATTRIBUTES = {
    'physxRigidBody:disableGravity': False,
    'physxRigidBody:retainAccelerations': False,
    'physxRigidBody:linearDamping': 0.0,
    'physxRigidBody:angularDamping': 0.0,
    'physxRigidBody:maxLinearVelocity': 1000.0,
    'physxRigidBody:maxAngularVelocity': 1000.0,
    'physxRigidBody:maxDepenetrationVelocity': 1.0,
    'physxRigidBody:solverPositionIterationCount': 4,
    'physxRigidBody:solverVelocityIterationCount': 0,
}
ARTICULATION_ATTRIBUTES = {
    'physxArticulation:enabledSelfCollisions': False,
    'physxArticulation:solverPositionIterationCount': 4,
    'physxArticulation:solverVelocityIterationCount': 0,
}


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def dump(path, value):
    path = Path(path)
    temporary = path.with_suffix(path.suffix + '.tmp')
    temporary.write_text(json.dumps(metadata_json(value), indent=2, allow_nan=False) + '\n')
    temporary.replace(path)


def metadata_json(value):
    """Preserve unbounded authored metadata; actual measurements stay strict."""
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        if math.isfinite(value):
            return value
        return {'$nonfinite': 'NaN' if math.isnan(value) else 'Infinity' if value > 0 else '-Infinity'}
    if isinstance(value, dict):
        return {str(key): metadata_json(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [metadata_json(item) for item in value]
    if isinstance(value, Path):
        return str(value)
    if hasattr(value, 'tolist'):
        return metadata_json(value.tolist())
    raise TypeError('Unsupported metadata type: '+type(value).__name__)


def finalize_result_and_cleanup(output, result, cleanup):
    """A logging failure must never prevent application shutdown."""
    result['cleanupRequested'] = True
    try:
        try:
            dump(Path(output)/'canary-result.json', result)
        except Exception as error:
            fallback = {'schema':'clawspine.og-artifact-write-failure.v1',
                'status':'artifact-write-failed','originalStatus':result.get('status'),
                'errorType':type(error).__name__,'error':str(error),'cleanupStillRequired':True}
            (Path(output)/'artifact-write-failure.json').write_text(json.dumps(fallback,indent=2)+'\n')
    finally:
        cleanup()


def external_sensor_configs():
    """Match native OG create_sensor(), including its sensor_kwargs boundary."""
    return [
        {'sensor_type':'VisionSensor','name':'head','relative_prim_path':'/g1/head_link/RobotHeadCam',
            'modalities':['rgb','depth_linear'], 'sensor_kwargs':{'image_width':640,'image_height':480,
                'focal_length':.169,'horizontal_aperture':.693,'clipping_range':[.1,5]}},
        {'sensor_type':'VisionSensor','name':'observer','relative_prim_path':'/ObserverCamera',
            'modalities':['rgb'], 'sensor_kwargs':{'image_width':960,'image_height':540,
                'focal_length':20,'horizontal_aperture':24,'clipping_range':[.05,100]}},
    ]


def bind_head_sensor_path(configs, head_relative_prim_path):
    """OG generates robot prim names; bind to its loaded link, never a guess."""
    if not isinstance(head_relative_prim_path, str) or not head_relative_prim_path.startswith('/'):
        raise ValueError('Expected the native head link scene-relative prim path')
    matches = [config for config in configs if config.get('name') == 'head']
    if len(matches) != 1:
        raise ValueError('Exactly one native head sensor is required')
    matches[0]['relative_prim_path'] = head_relative_prim_path.rstrip('/') + '/RobotHeadCam'


def effort_controller_config():
    """Native OG effort mode forbids constructor gain arguments, even zero."""
    return {'name': 'JointController', 'motor_type': 'effort',
        'command_input_limits': None, 'command_output_limits': None,
        'isaac_kp': None, 'isaac_kd': None,
        'use_impedances': False, 'use_gravity_compensation': False,
        'use_cc_compensation': False, 'use_delta_commands': False}


def grasp_handling_configuration(robot):
    # This definition routes every real joint through one whole-body effort
    # group; OG's optional arm/grasp helper metadata is deliberately absent.
    if not robot.is_manipulation:
        return {'ogManipulationHelperInstantiated':False,'assistedGraspingEnabled':False,
            'mode':'real fingers driven in the 43-joint effort group; no OG grasp helper'}
    mode=robot.grasping_mode
    disabled=bool(robot._disable_grasp_handling)
    if mode!='physical' or not disabled:
        raise RuntimeError('Unexpected assisted/sticky grasp handling')
    return {'ogManipulationHelperInstantiated':True,'assistedGraspingEnabled':False,
        'mode':mode,'disableGraspHandling':disabled}


def array(value):
    import numpy as np
    if hasattr(value, 'detach'):
        value = value.detach().cpu().numpy()
    value = np.asarray(value)
    if not np.isfinite(value).all():
        raise RuntimeError('Non-finite actual simulation measurement')
    return value


def csv_pose(value):
    result = [float(x) for x in value.split(',')]
    if len(result) != 4 or not all(math.isfinite(x) for x in result):
        raise ValueError('spawn requires finite x,y,floorZ,yawRadians')
    return result


def effort_action_for_robot(actual_names, command_names, efforts):
    """OG apply_action uses controller-advertised order, not articulation order."""
    actual_names, command_names = list(actual_names), list(command_names)
    values = array(efforts)
    if (len(actual_names)!=43 or len(command_names)!=43 or len(set(actual_names))!=43
            or set(actual_names)!=set(command_names) or values.shape!=(43,)):
        raise ValueError('Exact 43-name effort command permutation required')
    return values[[actual_names.index(name) for name in command_names]].copy()


class CallbackFailureLatch:
    """Surface exceptions swallowed by the native PhysX callback dispatcher."""
    def __init__(self, result):
        self.result = result
        self.error = None

    def wrap(self, name, callback):
        def guarded(*args):
            if self.error is not None:
                return
            try:
                callback(*args)
            except BaseException as error:
                self.error = error
                self.result['callbackFailure'] = {'callback': name,
                    'errorType': type(error).__name__, 'error': str(error),
                    'traceback': traceback.format_exc(),
                    'monotonicMs': math.floor(time.monotonic()*1000),
                    'remainingNativeSubstepsMayAdvanceBeforeStepReturns': True}
        return guarded

    def raise_if_failed(self):
        if self.error is not None:
            raise RuntimeError('Native physics callback failed: ' +
                self.result['callbackFailure']['callback'] + ': ' + str(self.error)) from self.error


def set_native_head_xform(prim, UsdGeom, Gf):
    """Reuse native USD xform attributes, retaining their authored precision."""
    xform = UsdGeom.Xformable(prim)
    translate_attr = prim.GetAttribute('xformOp:translate')
    orient_attr = prim.GetAttribute('xformOp:orient')
    translate = UsdGeom.XformOp(translate_attr) if translate_attr.IsValid() else xform.AddTranslateOp()
    orient = UsdGeom.XformOp(orient_attr) if orient_attr.IsValid() else xform.AddOrientOp(UsdGeom.XformOp.PrecisionDouble)
    vectors = {UsdGeom.XformOp.PrecisionDouble: Gf.Vec3d,
        UsdGeom.XformOp.PrecisionFloat: Gf.Vec3f, UsdGeom.XformOp.PrecisionHalf: Gf.Vec3h}
    quaternions = {UsdGeom.XformOp.PrecisionDouble: Gf.Quatd,
        UsdGeom.XformOp.PrecisionFloat: Gf.Quatf, UsdGeom.XformOp.PrecisionHalf: Gf.Quath}
    translate.Set(vectors[translate.GetPrecision()](0.04485, 0.0, 0.35325))
    # Exact original ROS wxyz(.32651,-.62721,.62721,-.32651) times X(pi).
    orient.Set(quaternions[orient.GetPrecision()](0.62721, 0.32651, -0.32651, -0.62721))
    xform.SetXformOpOrder([translate, orient], resetXformStack=False)
    return xform


def write_robot_definition():
    """The model definition groups real joints only; no virtual base/attachment."""
    spec = json.loads((ADAPTER / 'g1_bridge/robot-spec.json').read_text())
    if digest(USD) != USD_SHA:
        raise RuntimeError('Public native G1 USD changed')
    import yaml
    definition = {
        'raw_controller_order': ['base'],
        'default_controllers': {'base': 'JointController'},
        'usd_path': str(USD),
        'urdf_path': str(ADAPTER / 'assets/g1_29dof_with_hand.urdf'),
        'self_collisions': False,
        # Actual ordered reset values are assigned by joint name after loading;
        # this uniform constructor fallback is not an assumed 43-name ordering.
        'default_joint_pos': [0.0] * 43,
        'locomotion': {'base_joint_names': spec['nativeJointNames'],
            'floor_touching_base_link_names': ['left_ankle_roll_link', 'right_ankle_roll_link']},
    }
    destination = ROOT / 'data/omnigibson-robot-assets/models' / ROBOT_MODEL
    destination.mkdir(exist_ok=True)
    path = destination / (ROBOT_MODEL + '.yaml')
    text = yaml.safe_dump(definition, sort_keys=False)
    if path.exists() and path.read_text() != text:
        raise RuntimeError('Existing G1 definition differs; use a separately identified authoring revision')
    if not path.exists():
        path.write_text(text)
    return spec, path


def apply_native_robot_properties(robot, spec, og, lazy):
    """Only initial G1 embodiment configuration, never any environment joint."""
    Usd, UsdPhysics, PhysxSchema = lazy.pxr.Usd, lazy.pxr.UsdPhysics, lazy.pxr.PhysxSchema
    changed, named = [], []
    with og.sim.editing_usd():
        for prim in Usd.PrimRange(robot.prim):
            attributes = {}
            if prim.HasAPI(UsdPhysics.RigidBodyAPI):
                PhysxSchema.PhysxRigidBodyAPI.Apply(prim)
                attributes.update(RIGID_ATTRIBUTES)
            if prim.HasAPI(UsdPhysics.ArticulationRootAPI):
                PhysxSchema.PhysxArticulationAPI.Apply(prim)
                attributes.update(ARTICULATION_ATTRIBUTES)
            name = prim.GetName()
            if name in spec['perJoint'] and prim.IsA(UsdPhysics.RevoluteJoint):
                named.append(name)
                cfg = spec['perJoint'][name]
                PhysxSchema.PhysxJointAPI.Apply(prim)
                if cfg['armature'] is not None:
                    attributes['physxJoint:armature'] = cfg['armature']
                if cfg['friction'] is not None:
                    attributes['physxJoint:jointFriction'] = cfg['friction']
                drive = UsdPhysics.DriveAPI.Apply(prim, 'angular')
                drive.CreateStiffnessAttr(0.0)
                drive.CreateDampingAttr(0.0)
                # Native explicit IdealPD uses this solver bound while clipping
                # actual efforts in its own law. Keep authored velocity limits.
                drive.CreateMaxForceAttr(1.0e9)
                changed.append({'path': str(prim.GetPath()), 'drive': {'stiffness': 0, 'damping': 0, 'maxForce': 1.0e9}})
            for key, value in attributes.items():
                attribute = prim.GetAttribute(key)
                if not attribute.IsValid():
                    raise RuntimeError('Missing native physics schema field ' + key)
                before = attribute.Get()
                attribute.Set(value)
                changed.append({'path': str(prim.GetPath()), 'attribute': key, 'before': before, 'after': attribute.Get()})
    if len(named) != 43 or set(named) != set(spec['nativeJointNames']):
        raise RuntimeError('Imported G1 does not have the exact original 43 revolute joints')
    return changed


def measured_state(robot):
    names = list(robot.joints)
    root_position, root_orientation = robot.root_link.get_position_orientation(frame='world')
    _torso_position, torso_orientation = robot.links['torso_link'].get_position_orientation(frame='world')
    return {
        'joint_names': names,
        'joint_positions': array(robot.get_joint_positions()),
        'joint_velocities': array(robot.get_joint_velocities()),
        'root_position_world': array(root_position),
        'root_orientation_xyzw': array(root_orientation),
        # G1 Homie currently consumes angular velocity, not this linear value.
        # Label its source and verify COM-vs-link conversion before exposing it
        # as link-origin linear velocity in the production backend.
        'root_linear_velocity_world': array(robot.root_link.get_linear_velocity()),
        'root_angular_velocity_world': array(robot.root_link.get_angular_velocity()),
        'torso_orientation_xyzw': array(torso_orientation),
        'torso_angular_velocity_world': array(robot.links['torso_link'].get_angular_velocity()),
    }


def configure_head_camera(sensor, robot, og, lazy):
    """Native Arena head-camera local pose converted ROS -> USD/OpenGL."""
    UsdGeom, Gf = lazy.pxr.UsdGeom, lazy.pxr.Gf
    with og.sim.editing_usd():
        xform = set_native_head_xform(sensor.prim, UsdGeom, Gf)
        sensor.prim.GetAttribute('focalLength').Set(0.169)
        sensor.prim.GetAttribute('horizontalAperture').Set(0.693)
        sensor.prim.GetAttribute('verticalAperture').Set(0.284)
    expected_parent = robot.links['head_link'].prim_path
    actual_parent = str(sensor.prim.GetParent().GetPath())
    if actual_parent != expected_parent or xform.GetResetXformStack():
        raise RuntimeError('Head camera parent mismatch: actual=' + actual_parent + ', expected=' + expected_parent)
    local = xform.GetLocalTransformation()
    rotation = local.ExtractRotationQuat()
    return {'parent': expected_parent, 'localTranslation': list(local.ExtractTranslation()),
        'localQuaternionUsdWxyz': [rotation.GetReal(), *rotation.GetImaginary()],
        'originalQuaternionRosWxyz': [.32651,-.62721,.62721,-.32651],
        'conversion': 'ROS quaternion right-multiplied by X(pi) for USD/OpenGL',
        'focalLength': sensor.prim.GetAttribute('focalLength').Get(),
        'horizontalAperture': sensor.prim.GetAttribute('horizontalAperture').Get(),
        'verticalAperture': sensor.prim.GetAttribute('verticalAperture').Get(),
        'resetXformStack': xform.GetResetXformStack()}


def camera_pose_from_view(eye, target, lazy):
    Gf = lazy.pxr.Gf
    transform = Gf.Matrix4d().SetLookAt(Gf.Vec3d(*eye), Gf.Vec3d(*target), Gf.Vec3d(0, 0, 1)).GetInverse()
    quaternion = transform.ExtractRotationQuat()
    return [*quaternion.GetImaginary(), quaternion.GetReal()]


def run(args, result):
    import numpy as np
    import torch
    from PIL import Image
    spec, definition = write_robot_definition()
    sys.path.insert(0, str(ADAPTER))
    from g1_bridge.bridge import NativeG1Bridge, ideal_pd_efforts, initial_joint_positions
    import omnigibson as og
    import omnigibson.lazy as lazy
    from omnigibson.macros import gm
    gm.USE_GPU_DYNAMICS = False
    result['robotDefinition'] = {'path': str(definition), 'sha256': digest(definition)}
    scene_json = ROOT / 'data/behavior-1k-assets/scenes' / args.scene / 'json' / (args.scene + '_best.json')
    result['scene'] = {'id': args.scene, 'json': str(scene_json), 'sha256': digest(scene_json)}
    np.random.seed(args.seed)
    torch.manual_seed(args.seed)
    random.seed(args.seed)
    selected = {}

    class OriginalG1Environment(og.Environment):
        def _load_external_sensors(self):
            from omnigibson.utils.usd_utils import absolute_prim_path_to_scene_relative
            relative = absolute_prim_path_to_scene_relative(self.scene, self.robots[0].links['head_link'].prim_path)
            bind_head_sensor_path(self.env_config['external_sensors'], relative)
            super()._load_external_sensors()

        def _load_robots(self):
            if args.spawn:
                x, y, floor_z, yaw = csv_pose(args.spawn)
                selected.update(x=x, y=y, floorZ=floor_z, yaw=yaw, selection='explicit-authoring-fixture')
            else:
                floor, point = self.scene.get_random_point(floor=0)
                point = array(point)
                selected.update(x=float(point[0]), y=float(point[1]), floorZ=float(point[2]), yaw=0.0,
                    selection='native-OG-traversability-map-sample-not-G1-reachability-proof', floor=int(floor))
            self.robots_config[0]['position'] = [selected['x'], selected['y'], selected['floorZ'] + 0.78]
            self.robots_config[0]['orientation'] = [0, 0, math.sin(selected['yaw']/2), math.cos(selected['yaw']/2)]
            self.robots_config[0]['pose_frame'] = 'world'
            super()._load_robots()
            result['robotPropertyConfiguration'] = apply_native_robot_properties(self.robots[0], spec, og, lazy)

    config = {
        'env': {'action_frequency': 50, 'rendering_frequency': 50, 'physics_frequency': 200,
            'device': 'cpu', 'automatic_reset': False, 'flatten_action_space': False, 'flatten_obs_space': False,
            'external_sensors': external_sensor_configs()},
        'render': {'viewer_width': 960, 'viewer_height': 540},
        'scene': {'type': 'InteractiveTraversableScene', 'scene_model': args.scene, 'include_robots': False,
            'load_task_relevant_only': False, 'default_erosion_radius': .35},
        'robots': [{'name': 'g1', 'model': ROBOT_MODEL, 'fixed_base': False, 'self_collisions': False,
            'action_normalize': False, 'action_type': 'continuous', 'grasping_mode': 'physical',
            # OG requires this descriptor to match sim_step_dt (50 Hz).
            # Actual PD effort is still recomputed in every 200 Hz pre-step.
            'disable_grasp_handling': True, 'control_freq': 50, 'obs_modalities': ['proprio'],
            'controller_config': {'base': effort_controller_config()}}],
        'task': {'type': 'DummyTask'},
    }
    result['requestedConfig'] = config
    dump(args.output / 'canary-result.json', result)
    env = OriginalG1Environment(configs=config)
    result['nativeSceneLoaded'] = True
    result['selectedSpawn'] = selected
    robot = env.robots[0]
    names = list(robot.joints)
    if len(env.robots) != 1 or robot.model != ROBOT_MODEL or len(names) != 43 or set(names) != set(spec['nativeJointNames']):
        raise RuntimeError('Wrong robot, virtual joints or missing original G1 joints')
    if robot.fixed_base or env._automatic_reset:
        raise RuntimeError('Robot fixed/assisted grasp or automatic reset unexpectedly enabled')
    result['graspHandlingConfiguration']=grasp_handling_configuration(robot)
    if env.task.__class__.__name__ != 'DummyTask':
        raise RuntimeError('A scene-specific task program was unexpectedly installed')
    phase = {'value': 'preparation'}
    events = []
    guarded = [(robot, n) for n in ('reset', 'set_position_orientation', 'set_joint_positions', 'set_joint_velocities', 'set_linear_velocity', 'set_angular_velocity')]
    guarded += [(env, 'reset')] + [(env.scene,n) for n in ('reset','restore','load_state')]
    for owner, name in guarded:
        original = getattr(owner, name)
        def watched(*values, _original=original, _name=name, _owner=owner.__class__.__name__, **kwargs):
            events.append({'owner': _owner, 'operation': _name, 'phase': phase['value'], 'drive': kwargs.get('drive'), 'monotonicMs': math.floor(time.monotonic()*1000)})
            if phase['value'] in ('measured-hold','capture'):
                raise RuntimeError('Unexpected non-effort robot/reset operation during measured hold: ' + _name)
            return _original(*values, **kwargs)
        setattr(owner, name, watched)
    # Explicitly recorded pre-measurement fixture preparation after SDK warmup.
    # No subsequent pose or joint state writes are allowed in measured hold.
    robot.reset_joint_pos = torch.tensor(initial_joint_positions(names))
    robot.set_position_orientation(torch.tensor([selected['x'], selected['y'], selected['floorZ']+.78]),
        torch.tensor([0, 0, math.sin(selected['yaw']/2), math.cos(selected['yaw']/2)]), frame='world')
    robot.set_joint_positions(robot.reset_joint_pos, drive=False)
    robot.set_joint_velocities(torch.zeros(43), drive=False)
    robot.set_linear_velocity(torch.zeros(3))
    robot.set_angular_velocity(torch.zeros(3))
    head, observer = env._external_sensors['head'], env._external_sensors['observer']
    result['headCameraConfiguration'] = configure_head_camera(head, robot, og, lazy)
    eye = [selected['x']-2.0, selected['y']-2.5, selected['floorZ']+2.0]
    target = [selected['x'], selected['y'], selected['floorZ']+.65]
    observer.set_position_orientation(torch.tensor(eye), torch.tensor(camera_pose_from_view(eye, target, lazy)), frame='world')
    bridge = NativeG1Bridge(names, ADAPTER / 'assets')
    if robot.controller_order != ['base']:
        raise RuntimeError('Unexpected additional G1 controller group')
    effort_command_names = list(robot.base_joint_names)
    expected_effort_indices = [names.index(name) for name in effort_command_names]
    if array(robot.base_control_idx).tolist() != expected_effort_indices:
        raise RuntimeError('OG effort controller indices do not match advertised names')
    result['effortCommandMapping'] = {'actualJointNames': names, 'commandJointNames': effort_command_names,
        'actualIndicesForCommands': expected_effort_indices}
    held = np.concatenate((bridge.policy_joint_observation(measured_state(robot))[0], np.array([0,0,0,.75,0,0,0], dtype=np.float32)))
    counts = {'physics': 0, 'control': 0, 'effortApplications': 0}
    result['callbackCounts'] = counts
    failures = CallbackFailureLatch(result)
    target43 = None
    trace = (args.output / 'physics.jsonl').open('x')
    stage = lazy.omni.usd.get_context().get_stage()
    UsdPhysics = lazy.pxr.UsdPhysics
    initial_joints = {str(p.GetPath()) for p in stage.Traverse() if p.IsA(UsdPhysics.Joint)}
    observed_new_joints = []
    def changed(notice, _sender):
        if phase['value'] not in ('measured-hold','capture'):
            return
        for path in notice.GetResyncedPaths():
            prim = stage.GetPrimAtPath(path)
            if prim.IsValid() and prim.IsA(UsdPhysics.Joint) and str(path) not in initial_joints:
                observed_new_joints.append(str(path))
    notice_subscription = lazy.pxr.Tf.Notice.Register(lazy.pxr.Usd.Notice.ObjectsChanged, changed, stage)
    def before_step(_dt):
        nonlocal target43
        measured = measured_state(robot)
        if counts['physics'] % 4 == 0:
            target43 = bridge.targets(held, measured)
            counts['control'] += 1
        efforts = ideal_pd_efforts(names, target43, measured['joint_positions'], measured['joint_velocities'])
        robot.apply_action(torch.tensor(effort_action_for_robot(names, effort_command_names, efforts)))
        counts['effortApplications'] += 1
        if counts['physics']==0:
            print(json.dumps({'event':'first-physics-effort-submitted','maxAbsEffort':float(np.abs(efforts).max()),
                'actualJointCount':len(names),'commandOrder':effort_command_names}),flush=True)
    def after_step(_dt):
        counts['physics'] += 1
        value = measured_state(robot)
        serial = {k: v.tolist() if hasattr(v, 'tolist') else v for k,v in value.items()}
        trace.write(json.dumps({'sequence': counts['physics'], 'simTimeS': counts['physics']*.005,
            'engineSimTimeS': float(og.sim.current_time), 'capturedAtMs': time.time_ns()//1000000,
            'monotonicMs': math.floor(time.monotonic()*1000), 'phase': phase['value'], 'state': serial,
            'controlSource': 'original-homie-v2-and-explicit-IdealPD-efforts',
            'rootLinearVelocitySource': 'OG rigid-link API; COM-vs-link-origin pending independent verification'}, allow_nan=False)+'\n')
        trace.flush()
    interface = og.sim.get_physics_context()._physx_interface
    pre = interface.subscribe_physics_on_step_events(failures.wrap('pre-physics', before_step), pre_step=True, order=-1)
    post = interface.subscribe_physics_on_step_events(failures.wrap('post-physics', after_step), pre_step=False, order=1)
    result['instrumentationStart'] = 'after SDK construction, before explicit authoring fixture preparation; not a claim of zero SDK construction resets'
    result.update(status='ready-before-measured-hold',robotJointNames=names,
        actualPhysicsSteps=0,actualControlSteps=0,
        plannedCallbacks={'prePhysicsOrder':-1,'postPhysicsOrder':1,'physicsHz':200,'wbcHz':50})
    dump(args.output/'canary-result.json',result)
    print(json.dumps({'event':'ready-before-measured-hold','robotJointNames':names,
        'effortCommandMapping':result['effortCommandMapping']}),flush=True)
    phase['value'] = 'measured-hold'
    for _ in range(args.steps):
        og.sim.step()
        failures.raise_if_failed()
    phase['value'] = 'capture'
    if counts != {'physics': args.steps*4, 'control': args.steps, 'effortApplications': args.steps*4}:
        raise RuntimeError('Actual physics/control rates differ from original native G1 contract: '+str(counts))
    final_state = measured_state(robot)
    final_joints = {str(p.GetPath()) for p in stage.Traverse() if p.IsA(UsdPhysics.Joint)}
    result.update(actualControlSteps=counts['control'], actualPhysicsSteps=counts['physics'], robotJointNames=names,
        finalState={k:v.tolist() if hasattr(v,'tolist') else v for k,v in final_state.items()},
        observedNonEffortRobotCalls=events, observedNewUsdJointEvents=observed_new_joints,
        addedUsdJointPaths=sorted(final_joints-initial_joints), removedUsdJointPaths=sorted(initial_joints-final_joints))
    if observed_new_joints or final_joints != initial_joints:
        raise RuntimeError('Unexpected USD joint/constraint topology change during standing probe')
    images = []
    before_capture_counts = dict(counts)
    before_capture_time = float(og.sim.current_time)
    for name, sensor in [('head',head),('observer',observer)]:
        observation, info = sensor.get_obs()
        failures.raise_if_failed()
        pixels = array(observation['rgb'])[...,:3].astype(np.uint8)
        if pixels.shape != ((480,640,3) if name=='head' else (540,960,3)) or float(pixels.std()) < .3:
            raise RuntimeError('Actual camera unavailable or flat: '+name)
        file = args.output / (name+'.png')
        Image.fromarray(pixels).save(file)
        images.append({'name':name,'file':str(file),'sha256':digest(file),'shape':list(pixels.shape),'std':float(pixels.std()),
            'engineSimTimeS':float(og.sim.current_time),'actualPhysicsSequence':counts['physics']})
        if name=='head':
            depth = np.asarray(observation['depth_linear'].detach().cpu() if hasattr(observation['depth_linear'],'detach') else observation['depth_linear'],dtype='<f4').reshape(480,640)
            depth_path=args.output/'head-depth.f32';depth_path.write_bytes(depth.tobytes())
            result['depth']={'file':str(depth_path),'sha256':digest(depth_path),'encoding':'32FC1','shape':[480,640],'unit':'m'}
    result['frames'] = images
    result['captureAdvance'] = {'physicsSteps':counts['physics']-before_capture_counts['physics'],
        'controlUpdates':counts['control']-before_capture_counts['control'],
        'engineSimTimeDeltaS':float(og.sim.current_time)-before_capture_time}
    if result['captureAdvance'] != {'physicsSteps':0,'controlUpdates':0,'engineSimTimeDeltaS':0.0}:
        raise RuntimeError('Camera read advanced physics; extra capture steps recorded and canary not accepted')
    after_capture_joints = {str(p.GetPath()) for p in stage.Traverse() if p.IsA(UsdPhysics.Joint)}
    result['addedUsdJointPathsDuringCapture'] = sorted(after_capture_joints-final_joints)
    if observed_new_joints or after_capture_joints != initial_joints:
        raise RuntimeError('Unexpected constraint topology change during camera capture')
    position = final_state['root_position_world']
    result['pelvisHeightAboveSelectedFloorM'] = float(position[2])-selected['floorZ']
    result['finalBaseLinearSpeedApiMps'] = float(np.linalg.norm(final_state['root_linear_velocity_world']))
    q = final_state['root_orientation_xyzw']
    result['rootUprightCosine'] = float(1.0 - 2.0 * (q[0] * q[0] + q[1] * q[1]))
    result['rootTiltDegrees'] = math.degrees(math.acos(max(-1,min(1,result['rootUprightCosine']))))
    result['finalBaseAngularSpeedRadps'] = float(np.linalg.norm(final_state['root_angular_velocity_world']))
    result['footLinkHeightsAboveSelectedFloorM'] = {name: float(array(robot.links[name].get_position_orientation(frame='world')[0])[2])-selected['floorZ']
        for name in ('left_ankle_roll_link','right_ankle_roll_link')}
    result['footSupportForceVerified'] = False
    if (not .55 < result['pelvisHeightAboveSelectedFloorM'] < .95 or result['finalBaseLinearSpeedApiMps'] > .3
            or result['rootTiltDegrees'] > 30 or result['finalBaseAngularSpeedRadps'] > .5
            or any(abs(h) > .20 for h in result['footLinkHeightsAboveSelectedFloorM'].values())):
        raise RuntimeError('Actual native G1 did not establish an upright stationary standing posture near the floor')
    result.update(status='standing-and-cameras-observed', g1StandingObserved=True, taskSuccessClaimed=False,
        fixtureManipulationTested=False, grootQueries=0,
        observedNonEffortRobotApiCallsDuringMeasuredHold=sum(e['phase']=='measured-hold' for e in events),
        effortApplicationCallsDuringMeasuredHold=before_capture_counts['effortApplications'])
    pre.unsubscribe();post.unsubscribe();notice_subscription.Revoke();trace.close()
    dump(args.output/'canary-result.json',result)
    return og


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--scene',default='Rs_int')
    parser.add_argument('--output-dir',required=True)
    parser.add_argument('--steps',type=int,default=100)
    parser.add_argument('--seed',type=int,default=42)
    parser.add_argument('--spawn')
    args=parser.parse_args()
    if os.environ.get('CLAWSPINE_OG_GPU_WINDOW')!='granted' or os.environ.get('CUDA_VISIBLE_DEVICES')!='0':
        raise RuntimeError('No root-coordinated GPU window; refusing to import/start OG simulation')
    if args.steps!=100 or '/' in args.scene or '..' in args.scene:
        raise ValueError('This bounded canary requires exactly 100 control steps and a scene ID')
    args.output=Path(args.output_dir).resolve()
    if not str(args.output).startswith(str(ROOT/'probes')+'/'):
        raise ValueError('Canary output must be a fresh owned probes directory')
    args.output.mkdir(parents=True,exist_ok=False)
    result={'schema':'clawspine.og-g1-authoring-canary.v1','runId':str(uuid.uuid4()),'status':'starting',
        'processPid':os.getpid(),
        'formalBenchmark':False,'taskSuccessClaimed':False,'nativeDshSession':False,'grootQueries':0,
        'robotUsd':{'path':str(USD),'sha256':digest(USD)},'sourceSha256':digest(__file__),
        'requestedControlSteps':100,'physicsDtS':.005,'controlDtS':.02,
        'scope':'isolated scene/G1 standing/render authoring, not task success','cleanupRequested':False}
    og=None
    try:
        og=run(args,result)
    except BaseException as error:
        result.update(status='failed',errorType=type(error).__name__,error=str(error),traceback=traceback.format_exc())
        traceback.print_exc()
    finally:
        if og is None:
            og=sys.modules.get('omnigibson')
        def cleanup():
            try:
                (args.output/'cleanup-attempt.json').write_text(json.dumps({'schema':'clawspine.og-cleanup-attempt.v1',
                    'processPid':os.getpid(),'requestedAtMs':time.time_ns()//1000000,
                    'applicationPresent':bool(og is not None and og.app is not None),
                    'cleanupObservedComplete':False})+'\n')
            finally:
                if og is not None:
                    og.shutdown()
        finalize_result_and_cleanup(args.output,result,cleanup)


if __name__=='__main__':
    main()
