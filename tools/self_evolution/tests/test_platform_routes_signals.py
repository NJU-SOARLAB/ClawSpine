"""Local fake CLI dispatch and real SIGTERM regression; no provider or GPU."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

from tools.self_evolution.controller import Controller, initialize, routed_spec
from tools.self_evolution.store import Store
from tools.self_evolution.worker import Execution


class PlatformRoutesSignalsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.route = dict(provider='fixture-provider', profile='fixture-profile', model='configured-model', reasoning_effort='max')
        self.config = dict(id='platform-fixture', limits=dict(max_workers=2, max_gpus=0),
                           tree_search=dict(implementation=self.route))

    def test_controller_and_cli_enqueue_reach_real_local_process_argv(self):
        run = self.root/'run'; initialize(run, self.config)
        fake = self.root/'fake-codex'
        fake.write_text('#!'+sys.executable+'\n'+'''
import json,os,sys
from pathlib import Path
sys.stdin.read()
assert sys.argv[sys.argv.index('-m')+1]=='configured-model'
assert sys.argv[sys.argv.index('-p')+1]=='fixture-profile'
assert 'model_reasoning_effort="max"' in sys.argv
Path(os.environ['SELF_EVOLUTION_RESULT_FILE']).write_text(json.dumps({'outcome':'completed','evaluations':[],'usage':[],'artifacts':{},'release':{}}))
'''); fake.chmod(0o700)
        spec = dict(kind='codex', prompt='Local route fixture', codex_binary=str(fake), cwd=str(self.root))
        controller = Controller(run)
        try:
            task_id = controller.enqueue('repair', spec)
            bound = controller.store.task(task_id)['spec']
        finally: controller.close()
        source = self.root/'spec.json'; source.write_text(json.dumps(spec))
        result = subprocess.run([sys.executable, '-m', 'tools.self_evolution', '--root', str(run),
                                 'enqueue', '--kind', 'proposal', '--spec', str(source), '--max-attempts', '1'],
                                capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        store = Store(run)
        try: cli_bound = store.task(result.stdout.strip())['spec']
        finally: store.close()
        for index, item in enumerate((bound, cli_bound)):
            self.assertEqual({k:item[k] for k in self.route}, self.route)
            execution = Execution(item, self.root/('attempt'+str(index))).start()
            deadline = time.monotonic()+5
            response = None
            while response is None and time.monotonic()<deadline:
                response=execution.poll(); time.sleep(.01)
            if response is None:execution.cancel('test_timeout')
            self.assertIsNotNone(response)
            self.assertEqual(response['outcome'], 'completed', response)
            self.assertEqual(execution._provider, 'fixture-provider')
            self.assertEqual(execution._model, 'configured-model')

    def test_explicit_route_wins_without_mutating_input_or_defaults(self):
        explicit = dict(kind='codex', **{**self.route, 'model':'explicit-model'})
        before = dict(explicit)
        routed = routed_spec('repair', explicit, self.config)
        self.assertEqual(routed['model'], 'explicit-model'); self.assertEqual(explicit,before)
        legacy=routed_spec('repair', dict(kind='codex'), {})
        self.assertEqual(legacy['model'],'gpt-6-astra'); self.assertEqual(legacy['reasoning_effort'],'high')
        ordinary=Execution(dict(kind='codex', prompt='Fixture'), self.root/'legacy')
        ordinary._result_file=self.root/'result.json'
        argv=ordinary._command(); self.assertEqual(argv[argv.index('-m')+1],'gpt-6-astra')
        for special in ('native_controller','native_research','tree_proposal_id','read_only_side'):
            special_spec=dict(kind='codex', prompt='Fixture', **self.route, **{special:True})
            if special=='native_research':special_spec['final_response_file']=True
            if special=='read_only_side':special_spec['conversation']=True
            instance=Execution(special_spec,self.root/special); instance._result_file=self.root/'result.json'
            argv=instance._command()
            self.assertEqual(argv[argv.index('-m')+1],self.route['model'])
            if special=='read_only_side':
                self.assertIn('features.shell_tool=false',argv)
                self.assertIn('sandbox_mode="read-only"',argv)

    def test_malformed_route_fails_without_echoing_values(self):
        for bad in ('', None, 'bad\nPRIVATE_ROUTE_VALUE'):
            with self.assertRaisesRegex(ValueError,'nonempty') as error:
                routed_spec('repair', dict(kind='codex',model=bad),self.config)
            self.assertNotIn('PRIVATE_ROUTE_VALUE',str(error.exception))
        with self.assertRaisesRegex(ValueError,'needs provider'):
            routed_spec('repair', dict(kind='codex'),dict(tree_search=dict(implementation=dict(model='partial'))))
        worker=Execution(dict(kind='codex',prompt='Fixture',profile=''),self.root/'bad')
        worker._result_file=self.root/'result.json'
        with self.assertRaisesRegex(ValueError,'provider and profile'):worker._command()

    def test_real_sigterm_during_projection_lock_defers_stop_to_main_loop(self):
        script = r'''
import json,os,signal,sys
from pathlib import Path
from tools.self_evolution.controller import Controller,initialize
from tools.self_evolution import __main__ as cli,project
from tools.self_evolution.store import Store
root=Path(sys.argv[1]);initialize(root,{'id':'signal-fixture','limits':{'max_workers':1,'max_gpus':0}})
c=Controller(root);c.recover=lambda:None
original=project._publish; observed=[]; sent=[False]
def locked_publish(store,config):
    if not sent[0]:
        sent[0]=True
        os.kill(os.getpid(),signal.SIGTERM)
        # Running under project.publish's real flock. stop/publish here would hang.
        assert c.pending_stop_reason=='signal'
        assert store.meta('status')!='stopped'
        observed.append('handler_returned_while_projection_locked')
    return original(store,config)
project._publish=locked_publish
c.tick=lambda: bool(project.publish(c.store,c.config))
cli.Controller=lambda *a,**k:c
assert cli.main(['--root',str(root),'run','--until-idle'])==0
store=Store(root)
assert store.meta('status')=='stopped'
assert not json.loads((root/'controller-service.json').read_text())['active']
store.close()
print(json.dumps({'checks':observed,'stopped':True}))
'''
        process = subprocess.run([sys.executable,'-c',script,str(self.root/'signal-run')],
                                 capture_output=True,text=True,timeout=8)
        self.assertEqual(process.returncode,0,process.stderr)
        self.assertIn('handler_returned_while_projection_locked',process.stdout)
