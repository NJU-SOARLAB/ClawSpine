import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

from tools.self_evolution.controller import initialize
from tools.self_evolution.native_deployment import publish, source_hash


class NativeDeploymentTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.base=Path(self.temp.name);self.root=self.base/'run';self.source=self.base/'source'
        (self.source/'tools/self_evolution').mkdir(parents=True)
        (self.source/'tools/self_evolution/__init__.py').write_text('')
        (self.source/'tools/self_evolution/controller.py').write_text('REVISION="new"\n')
        initialize(self.root,{'id':'publication','agent_native':{'enabled':True,'goal':'test'}})
    def test_publication_captures_tests_and_switches_future_controller_only(self):
        original=(self.root/'evolution.json').read_text();before=(self.root/'state.sqlite').read_bytes()
        result=publish({'source':str(self.source),'run_root':str(self.root),
            'checks':[[sys.executable,'-c','import tools.self_evolution.controller as c;assert c.REVISION=="new"']]})
        receipt=result['runtime_deployment']
        self.assertEqual(receipt['source_sha256'],source_hash(self.source))
        self.assertEqual((Path(receipt['release'])/'tools/self_evolution/controller.py').read_text(),'REVISION="new"\n')
        self.assertEqual((self.root/'state.sqlite').read_bytes(),before)
        self.assertEqual(json.loads((self.root/'native-pending-deployment.json').read_text())['previous_config'],json.loads(original))
        self.assertTrue(result['restart_required'])
    def test_failed_check_retains_prior_config_and_no_pending_switch(self):
        original=(self.root/'evolution.json').read_text()
        with self.assertRaises(ValueError):publish({'source':str(self.source),'run_root':str(self.root),'checks':[[sys.executable,'-c','raise RuntimeError("broken")']]})
        self.assertEqual((self.root/'evolution.json').read_text(),original)
        self.assertFalse((self.root/'native-pending-deployment.json').exists())
    def test_publication_checks_resolve_captured_release_before_launcher_pythonpath(self):
        old=self.base/'old'
        (old/'tools/self_evolution').mkdir(parents=True)
        (old/'tools/self_evolution/__init__.py').write_text('')
        (old/'tools/self_evolution/controller.py').write_text('REVISION="old"\n')
        with patch.dict('os.environ',{'PYTHONPATH':str(old)}):
            result=publish({'source':str(self.source),'run_root':str(self.root),
                'checks':[[sys.executable,'-c','import os,tools.self_evolution.controller as c;assert c.REVISION=="new";assert os.path.dirname(c.__file__).startswith(os.getcwd())']]})
        self.assertEqual(result['runtime_deployment']['checks'][0]['returncode'],0)
    def test_shared_dependency_links_and_actual_import_checked_in_release(self):
        deps=self.base/'shared-deps';module=deps/'synthetic-runtime';module.mkdir(parents=True)
        (module/'package.json').write_text('{"name":"synthetic-runtime","type":"module","exports":"./index.js"}')
        (module/'index.js').write_text('export const working = true;')
        (self.source/'package.json').write_text('{"type":"module"}')
        (self.source/'node_modules').symlink_to(deps,target_is_directory=True)
        spec={'source':str(self.source),'run_root':str(self.root), 'runtime_imports':[{'root':'.','modules':['synthetic-runtime']}],
            'checks':[[sys.executable,'-c','import tools.self_evolution.controller']]}
        result=publish(spec)['runtime_deployment']
        link=Path(result['release'])/'node_modules'
        self.assertTrue(link.is_symlink());self.assertEqual(link.resolve(),deps.resolve())
        self.assertEqual(result['runtime_import_checks'][0]['imports'][0]['name'],'synthetic-runtime')
        original=(self.root/'evolution.json').read_text()
        (module/'index.js').write_text('throw new Error("broken dependency")')
        with self.assertRaises(ValueError):publish(spec)
        self.assertEqual((self.root/'evolution.json').read_text(),original)

    def test_revision_mismatch_fails_before_loading(self):
        with self.assertRaises(ValueError):publish({'source':str(self.source),'run_root':str(self.root),'source_sha256':'old', 'checks':[['true']]})

    def test_task_profile_activates_only_with_successful_publication_and_is_captured(self):
        from tools.self_evolution.tests.test_task_profile import write_profile_fixture
        from tools.self_evolution.task_profile import snapshot
        fixture = write_profile_fixture(self.base/'profile')
        path = self.root/'evolution.json';original = json.loads(path.read_text())
        original['search'] = fixture['search'];path.write_text(json.dumps(original))
        profile = snapshot(fixture);source_file = Path(fixture['task_profile_file'])
        spec = {'source':str(self.source),'run_root':str(self.root),
            'task_profile_file':str(source_file),'checks':[[sys.executable,'-c','raise RuntimeError("broken")']]}
        with self.assertRaises(ValueError):publish(spec)
        self.assertEqual(json.loads(path.read_text()),original)
        self.assertFalse((self.root/'task-profiles').exists())
        spec['checks'] = [[sys.executable,'-c','import tools.self_evolution.controller']]
        result = publish(spec);updated = json.loads(path.read_text())
        self.assertEqual({k:v for k,v in updated.items() if k not in {'task_profile_file','controller_command'}},
                         {k:v for k,v in original.items() if k!='controller_command'})
        captured = Path(updated['task_profile_file']);self.assertEqual(captured.read_bytes(),source_file.read_bytes())
        self.assertEqual(result['runtime_deployment']['task_profile']['sha256'],profile['sha256'])
        source_file.write_text('changed = true\n')
        self.assertEqual(snapshot(updated)['sha256'],profile['sha256'])
        self.assertEqual(json.loads((self.root/'native-pending-deployment.json').read_text())['previous_config'],original)

if __name__=='__main__':unittest.main()
