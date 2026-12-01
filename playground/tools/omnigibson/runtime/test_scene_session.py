"""CPU interface checks only; physical validity requires a native GPU run."""
import ast
import math
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import numpy as np
import og_scene_session as session
import probe_og_scene as probe


class SessionContracts(unittest.TestCase):
    def test_environment_config_matches_canary_exactly(self):
        source=Path(probe.__file__).read_text()
        tree=ast.parse(source)
        run=next(n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name=='run')
        config=next(n.value for n in run.body if isinstance(n,ast.Assign)
            and any(isinstance(t,ast.Name) and t.id=='config' for t in n.targets))
        actual=eval(compile(ast.Expression(config),'<actual-canary-config>','eval'),
            {'args':SimpleNamespace(scene='Rs_int'),'ROBOT_MODEL':probe.ROBOT_MODEL,
             'external_sensor_configs':probe.external_sensor_configs,'effort_controller_config':probe.effort_controller_config})
        self.assertEqual(session.environment_configuration('Rs_int'),actual)
        self.assertEqual(session.environment_configuration('Beechwood_0_int')['robots'],actual['robots'])

    def test_link_velocity_conversion_has_correct_rotation_and_cross_sign(self):
        # Local COM x=1, link yaw=90deg -> world COM offset y=1;
        # world omega z=2 gives COM velocity x=-2 for a stationary link origin.
        q=[0,0,math.sin(math.pi/4),math.cos(math.pi/4)]
        actual=session.link_origin_velocity([-2,0,0],[0,0,2],q,[1,0,0])
        np.testing.assert_allclose(actual,[0,0,0],atol=1e-14)

    def test_window_gate_precedes_native_imports_or_directory_creation(self):
        with patch.dict('os.environ',{'CLAWSPINE_OG_GPU_WINDOW':'denied'}):
            with self.assertRaisesRegex(RuntimeError,'GPU window'):
                session.SceneSession('Rs_int','/not-created')

    def test_scene_session_abi_and_pure_helpers_do_not_launch_app(self):
        import inspect
        import omnigibson as og
        names=['step','observe','capture','catalog','audit_snapshot','hold_action','native_joint_observation',
            'render_only','raycast_closest','set_physics_observer','close']
        for name in names:self.assertTrue(callable(getattr(session.SceneSession,name)))
        inspect.signature(session.SceneSession).bind('Rs_int','/tmp/example',robot_id='g1-sim',adapter_root='/frozen/g1-adapter')
        self.assertIsNone(og.sim);self.assertIsNone(og.app)

    def test_callback_error_aborts_control_block_not_standing_false_positive(self):
        instance=session.SceneSession.__new__(session.SceneSession)
        instance._assert_thread=lambda:None
        instance.np=np
        instance.physics_steps=instance.control_steps=instance.effort_applications=0
        instance.failures=probe.CallbackFailureLatch({})
        def swallowed_dispatch():
            def failed_callback():raise ValueError('real callback failure')
            instance.failures.wrap('pre-physics',failed_callback)()
        instance.og=SimpleNamespace(sim=SimpleNamespace(step=swallowed_dispatch))
        with self.assertRaisesRegex(RuntimeError,'real callback failure'):
            instance.step(np.zeros(50,dtype=np.float32))
        self.assertEqual(instance.effort_applications,0)

    def test_render_refuses_any_hidden_physics_advance(self):
        instance=session.SceneSession.__new__(session.SceneSession)
        instance._assert_thread=lambda:None
        instance.physics_steps=instance.control_steps=instance.effort_applications=0
        instance.failures=probe.CallbackFailureLatch({})
        sim=SimpleNamespace(current_time=1.0)
        def bad_render():sim.current_time+=.005
        sim.render=bad_render
        instance.og=SimpleNamespace(sim=sim)
        with self.assertRaisesRegex(RuntimeError,'advanced native physics'):instance.render_only()

    def test_observer_runs_once_per_actual_post_step(self):
        import io
        instance=session.SceneSession.__new__(session.SceneSession)
        instance.physics_steps=instance.control_steps=instance.effort_applications=0
        instance.phase='authoring';instance.control_source='native-hold';instance._trace=io.StringIO()
        instance.observe=lambda:{'joint_positions':np.array([.1])}
        instance.og=SimpleNamespace(sim=SimpleNamespace(current_time=1.0))
        seen=[];instance._observer=lambda:seen.append(instance.physics_steps)
        instance._after_step(.005);instance._after_step(.005)
        self.assertEqual(seen,[1,2])
        self.assertEqual(len(instance._trace.getvalue().splitlines()),2)

    def test_observer_view_excludes_robot_but_not_walls(self):
        calls=[]
        class Query:
            def raycast_all(self, **kwargs):
                calls.append(kwargs)
                kwargs['reportFn'](SimpleNamespace(rigid_body='/World/G1/torso'))
                if len(calls)==1:kwargs['reportFn'](SimpleNamespace(rigid_body='/World/wall'))
                return True
        selected=session.choose_observer_view(Query(),'/World/G1',[0,0,.78],0)
        self.assertEqual(selected['candidatesChecked'],2)
        self.assertFalse(selected['navigationWaypoint'])
        self.assertTrue(all(item['bothSides'] for item in calls))
        self.assertEqual(len(calls),4)

    def test_observer_never_labels_fully_occluded_view_as_clear(self):
        class Query:
            def raycast_all(self, **kwargs):
                kwargs['reportFn'](SimpleNamespace(rigid_body='/World/wall'))
                return True
        with self.assertRaisesRegex(RuntimeError,'not a robot control failure'):
            session.choose_observer_view(Query(),'/World/G1',[0,0,.78],0)


if __name__=='__main__':unittest.main()
