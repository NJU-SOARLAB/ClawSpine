"""CPU-only safeguards/configuration checks, not simulator success tests."""
import ast
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch
import tempfile

ROOT=Path(__file__).resolve().parent.parent
SCRIPT=ROOT/'runtime/probe_og_scene.py'

class CanaryConfiguration(unittest.TestCase):
    def test_gpu_is_denied_without_explicit_window(self):
        result=subprocess.run([sys.executable,str(SCRIPT),'--output-dir',str(ROOT/'probes/not-created-by-cpu-test')],
            capture_output=True,text=True,timeout=10)
        self.assertNotEqual(result.returncode,0)
        self.assertIn('No root-coordinated GPU window',result.stderr)
        self.assertFalse((ROOT/'probes/not-created-by-cpu-test').exists())

    def test_native_robot_asset_hash(self):
        sys.path.insert(0,str(ROOT/'runtime'))
        import probe_og_scene as probe
        self.assertEqual(probe.digest(probe.USD),probe.USD_SHA)

    def test_source_has_no_task_action_primitives_or_scene_state_writes(self):
        source=SCRIPT.read_text()
        tree=ast.parse(source)
        imports=[node.module or '' for node in ast.walk(tree) if isinstance(node,ast.ImportFrom)]
        self.assertFalse(any('action_primitives' in name for name in imports))
        self.assertNotIn('grasping_mode\': \'sticky',source)
        self.assertNotIn('grasping_mode\': \'assisted',source)
        self.assertIn("'automatic_reset': False",source)
        self.assertIn("'task': {'type': 'DummyTask'}",source)
        self.assertIn("'disable_grasp_handling': True",source)
        self.assertIn("'use_impedances': False",source)
        self.assertIn("'motor_type': 'effort'",source)
        self.assertIn('pre_step=True, order=-1',source)
        self.assertIn('pre_step=False, order=1',source)

    def test_control_rate_contract(self):
        source=SCRIPT.read_text()
        self.assertIn("'physics_frequency': 200",source)
        self.assertIn("'action_frequency': 50",source)
        self.assertIn("'control_freq': 50",source)
        self.assertIn("counts['physics'] % 4 == 0",source)
        self.assertIn("args.steps!=100",source)

    def test_effort_command_order_is_explicitly_permuted(self):
        sys.path.insert(0,str(ROOT/'runtime'))
        import probe_og_scene as probe
        import numpy as np
        names=[f'joint-{i}' for i in range(43)]
        commands=list(reversed(names))
        efforts=np.arange(43,dtype=np.float32)
        np.testing.assert_array_equal(probe.effort_action_for_robot(names,commands,efforts),efforts[::-1])
        with self.assertRaises(ValueError):
            probe.effort_action_for_robot(names,commands[:-1]+[commands[0]],efforts)

    def test_native_dispatcher_callback_error_is_latched_and_stops_further_calls(self):
        sys.path.insert(0,str(ROOT/'runtime'))
        import probe_og_scene as probe
        result={}; seen=[]
        latch=probe.CallbackFailureLatch(result)
        def fail(_dt):
            seen.append('failed-pre')
            raise ValueError('actual torque submission failed')
        pre=latch.wrap('pre-physics',fail)
        post=latch.wrap('post-physics',lambda _dt:seen.append('post'))
        pre(.005);post(.005);pre(.005)
        self.assertEqual(seen,['failed-pre'])
        self.assertEqual(result['callbackFailure']['errorType'],'ValueError')
        self.assertIn('actual torque submission failed',result['callbackFailure']['traceback'])
        with self.assertRaisesRegex(RuntimeError,'pre-physics') as caught:
            latch.raise_if_failed()
        self.assertIsInstance(caught.exception.__cause__,ValueError)

    def test_successful_callback_has_no_fabricated_failure_or_count(self):
        sys.path.insert(0,str(ROOT/'runtime'))
        import probe_og_scene as probe
        result={};seen=[]
        latch=probe.CallbackFailureLatch(result)
        latch.wrap('pre-physics',lambda value:seen.append(value))(.005)
        latch.raise_if_failed()
        self.assertEqual(seen,[.005])
        self.assertEqual(result,{})

    def test_actual_og_sensor_factory_and_class_signatures(self):
        sys.path.insert(0,str(ROOT/'runtime'))
        import probe_og_scene as probe
        import inspect
        import omnigibson as og
        from omnigibson.sensors import create_sensor, VisionSensor
        for config in probe.external_sensor_configs():
            inspect.signature(create_sensor).bind(**config)
            parameters={key:config[key] for key in ('relative_prim_path','name','modalities')}
            inspect.signature(VisionSensor.__init__).bind(None,**parameters,**config['sensor_kwargs'])
        self.assertIsNone(og.app)
        self.assertIsNone(og.sim)

    def test_sensor_binds_to_actual_og_generated_robot_link_path(self):
        sys.path.insert(0,str(ROOT/'runtime'))
        import probe_og_scene as probe
        from omnigibson.utils.usd_utils import absolute_prim_path_to_scene_relative
        from types import SimpleNamespace
        config=probe.external_sensor_configs()
        native='/controllable__clawspine_g1_native_v1__g1/head_link'
        relative=absolute_prim_path_to_scene_relative(SimpleNamespace(prim_path='/World/scene_0'),'/World/scene_0'+native)
        probe.bind_head_sensor_path(config,relative)
        self.assertEqual(config[0]['relative_prim_path'],native+'/RobotHeadCam')
        self.assertEqual(config[1]['relative_prim_path'],'/ObserverCamera')
        with self.assertRaises(ValueError):probe.bind_head_sensor_path(config,'head_link')

    def test_actual_og_effort_controller_constructs_and_passes_torques(self):
        sys.path.insert(0,str(ROOT/'runtime'))
        import probe_og_scene as probe
        import torch
        import omnigibson as og
        from omnigibson.controllers import JointController, ControlType
        from omnigibson.utils.backend_utils import _compute_backend as cb, _ComputeNumpyBackend, _ComputeTorchBackend
        from omnigibson.macros import gm
        cb.set_methods_from_backend(_ComputeNumpyBackend if gm.USE_NUMPY_CONTROLLER_BACKEND else _ComputeTorchBackend)
        config=probe.effort_controller_config();config.pop('name')
        limits={'position':(-torch.ones(43)*3.14,torch.ones(43)*3.14),
            'velocity':(-torch.ones(43)*1000,torch.ones(43)*1000),
            'effort':(-torch.ones(43)*1e9,torch.ones(43)*1e9),
            'has_limit':torch.ones(43,dtype=torch.bool)}
        controller=JointController(control_freq=50,control_limits=limits,dof_idx=torch.arange(43),**config)
        self.assertEqual(controller.control_type,ControlType.EFFORT)
        self.assertEqual(controller.command_dim,43)
        self.assertIsNone(controller._isaac_kp)
        self.assertIsNone(controller._isaac_kd)
        target=cb.from_torch(torch.linspace(-25,25,43).reshape(1,43))
        actual=controller.compute_control({'target':target})
        torch.testing.assert_close(cb.to_torch(actual),cb.to_torch(target),rtol=0,atol=0)
        self.assertIsNone(og.app)
        self.assertIsNone(og.sim)

    def test_actual_og_effort_mode_rejects_zero_gain_arguments(self):
        import torch
        from omnigibson.controllers import JointController
        from omnigibson.utils.backend_utils import _compute_backend as cb, _ComputeNumpyBackend, _ComputeTorchBackend
        from omnigibson.macros import gm
        cb.set_methods_from_backend(_ComputeNumpyBackend if gm.USE_NUMPY_CONTROLLER_BACKEND else _ComputeTorchBackend)
        limits={'effort':(-torch.ones(43)*1e9,torch.ones(43)*1e9),'has_limit':torch.ones(43,dtype=torch.bool)}
        with self.assertRaisesRegex(AssertionError,'EFFORT'):
            JointController(control_freq=50,motor_type='effort',control_limits=limits,dof_idx=torch.arange(43),isaac_kp=0.0)

    def test_wholebody_effort_definition_has_no_grasp_helper(self):
        sys.path.insert(0,str(ROOT/'runtime'))
        import probe_og_scene as probe
        class RobotWithoutHelper:
            is_manipulation=False
            @property
            def grasping_mode(self):
                raise AssertionError('SDK helper property must not be accessed when not instantiated')
        result=probe.grasp_handling_configuration(RobotWithoutHelper())
        self.assertFalse(result['ogManipulationHelperInstantiated'])
        self.assertFalse(result['assistedGraspingEnabled'])

    def test_authored_infinity_is_tagged_not_replaced_with_zero(self):
        sys.path.insert(0,str(ROOT/'runtime'))
        import probe_og_scene as probe
        self.assertEqual(probe.metadata_json({'before':float('inf')}),{'before':{'$nonfinite':'Infinity'}})
        self.assertEqual(probe.metadata_json(float('-inf')),{'$nonfinite':'-Infinity'})
        with self.assertRaisesRegex(RuntimeError,'Non-finite'):
            probe.array([float('inf')])

    def test_cleanup_runs_even_when_artifact_serialization_fails(self):
        sys.path.insert(0,str(ROOT/'runtime'))
        import probe_og_scene as probe
        seen=[]
        with tempfile.TemporaryDirectory() as temporary:
            with patch.object(probe,'dump',side_effect=ValueError('deliberate serialization failure')):
                probe.finalize_result_and_cleanup(temporary,{'status':'failed'},lambda:seen.append('cleanup'))
            self.assertTrue((Path(temporary)/'artifact-write-failure.json').exists())
        self.assertEqual(seen,['cleanup'])

    def test_cleanup_runs_even_when_fallback_artifact_write_also_fails(self):
        sys.path.insert(0,str(ROOT/'runtime'))
        import probe_og_scene as probe
        seen=[]
        with patch.object(probe,'dump',side_effect=ValueError('serialization')):
            with patch.object(Path,'write_text',side_effect=OSError('unwritable')):
                with self.assertRaises(OSError):
                    probe.finalize_result_and_cleanup(ROOT,{'status':'failed'},lambda:seen.append('cleanup'))
        self.assertEqual(seen,['cleanup'])

if __name__=='__main__':
    unittest.main()
