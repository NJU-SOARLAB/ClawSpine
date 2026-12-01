"""Outer task profiles in actual local CLI stdin and durable job specifications."""
from copy import deepcopy
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest

from tools.self_evolution.ai_routes import toml_text
from tools.self_evolution.controller import Controller, initialize
from tools.self_evolution.conversation import send
from tools.self_evolution.native_controller import KEY, ROLE
from tools.self_evolution.research import enqueue
from tools.self_evolution.store import Store
from tools.self_evolution.task_profile import render, snapshot, tomllib
from tools.self_evolution.tests import test_shared_tree as tree_fixtures
from tools.self_evolution.tests.test_task_profile import fixture_profile
from tools.self_evolution import tree_search
from tools.self_evolution.worker import Execution


class TaskProfilePromptTests(unittest.TestCase):
    def setUp(self):
        # Proposal execution intentionally overlays /tmp in its real bwrap
        # sandbox. Keep this test's fake executable outside that hidden mount.
        temporary=tempfile.TemporaryDirectory(dir='/var/tmp');self.addCleanup(temporary.cleanup)
        self.base=Path(temporary.name);self.root=self.base/'run'
        self.expected=self.base/'expected.json'
        self.fake=self.base/'codex'
        source=Path(__file__).resolve().parents[3]
        self.fake.write_text('#!'+sys.executable+'\n'+f'''import argparse,hashlib,json,os,sys
from pathlib import Path
sys.path.insert(0,{str(source)!r})
expected=json.loads(Path({str(self.expected)!r}).read_text())
prompt=sys.stdin.read()
assert prompt.count(expected['rendered'])==1, 'actual stdin must contain one frozen profile'
assert expected['sha256'] in prompt, 'actual stdin must identify the bound profile'
proof=Path(os.environ['SELF_EVOLUTION_EPISODE_DIR'])/'profile-prompt-proof.json'
proof.write_text(json.dumps({{'profile_sha256':expected['sha256'], 'profile_occurrences':prompt.count(expected['rendered']),
    'prompt_sha256':hashlib.sha256(prompt.encode()).hexdigest(), 'resumed':'resume' in sys.argv}}))
result=expected['result']
result.setdefault('artifacts',{{}})['profile_prompt_proof']=str(proof)
if expected.get('owner'):
    from tools.self_evolution.store import Store
    from tools.self_evolution.native_tools import run
    store=Store(os.environ['SELF_EVOLUTION_ROOT'])
    run(store,argparse.Namespace(native_command='wait',turn=os.environ['SELF_EVOLUTION_TURN_ID'],task=[],
        reason='Profile fixture finished',seconds=None,wait_for='operator',scope='profile-fixture',needed_action='Next test message'))
    store.close()
if 'candidate' in result:
    (Path(result['candidate']['artifact'])/'profile-fixture.txt').write_text('CPU implementation fixture only')
Path(sys.argv[sys.argv.index('--output-last-message')+1]).write_text(json.dumps(result))
print(json.dumps({{'type':'thread.started','thread_id':'profile-fixture-session'}}))
print(json.dumps({{'type':'turn.completed','usage':{{'input_tokens':2,'output_tokens':1}}}}))
''')
        self.fake.chmod(0o700)
        self.cfg={'id':'profile-prompts','deadline':time.time()+600,
            'limits':{'max_workers':2,'max_gpus':0,'resource_classes':{'implementation':2,'cpu':2}},
            'agent_native':{'enabled':True,'goal':'Test the bound outer task','provider':'fixture','profile':'fixture',
                'model':'outer-fixture','reasoning_effort':'low','workspace':str(source),'codex_binary':str(self.fake)},
            'research_agent':{'enabled':True,'execution':{'provider':'fixture','profile':'fixture','model':'outer-fixture','reasoning_effort':'low'}},
            'algorithm':{'mode':'shared','required_scopes':['a','b'],'common_runtime_sha256':'fixture','baseline_candidate_id':'B0'},
            'tree_search':{'enabled':True,'initial_batch_size':1,'batch_size':1},
            'search':{'enabled':False,'scopes':{key:{'model':'actor-fixture','benchmark':key,
                'episodes':[{'episode_id':key+'-dev','instruction':'Public fixture task'}],
                'selection':{'episodes':[{'episode_id':key+'-selection','instruction':'Sealed fixture task'}]},
                'executor':{'kind':'command','argv':['true'],'gpus':0,'timeout_seconds':5}}
                for key in ('a','b')}}}
        self.profile_path=fixture_profile(self.base/'profile',self.cfg)
        initialize(self.root,self.cfg)
        self.store=Store(self.root);self.addCleanup(self.store.close)
        self.src=self.base/'source';self.src.mkdir();(self.src/'prompt.md').write_text('Frozen robot prompt fixture')
        self.store.add_candidate('B0',self.src);tree_search.ensure_schema(self.store)

    def update_profile(self):
        profile=tomllib.loads(self.profile_path.read_text())
        profile['meta_instruction']+='\nInvestigate the updated outer objective.'
        self.profile_path.write_text(toml_text(profile))

    def expected_cli(self, profile, result=None, owner=False):
        self.expected.write_text(json.dumps({'rendered':render(profile),'sha256':profile['sha256'],
            'result':result or {'outcome':'completed'},'owner':owner}))

    def wait(self, execution):
        deadline=time.monotonic()+10
        while time.monotonic()<deadline:
            result=execution.poll()
            if result is not None:return result
            time.sleep(.01)
        execution.cancel('fixture deadline');self.fail('Fake CLI did not finish')

    def test_research_and_implementation_frozen_profiles_reach_cli_and_job_receipts(self):
        _,proposals=tree_fixtures.TreeTests.research(self)
        implementation=tree_search.implement(self.store,self.cfg,proposals[0])
        research=enqueue(self.store,self.cfg,'Investigate this task','bound-research')
        captured=snapshot(self.cfg)
        facts=json.loads(Path(research['facts_file']).read_text())
        self.assertEqual(facts['task_objective'],captured['meta_instruction'])
        self.assertEqual(set(facts['task_context']),{'a','b'})
        self.update_profile()  # Already queued CPU tasks keep their original snapshot.
        controller=Controller(self.root);self.addCleanup(controller.close)
        for identifier in (research['task_id'],implementation['task_id']):
            task=controller.store.claim(controller.owner,controller.config['limits'])
            self.assertEqual(task['id'],identifier)
            spec=controller._spec(task)
            self.assertEqual(spec['task_profile'],captured)
            job=self.root/'attempts'/task['attempt_id']/'job.json'
            self.assertEqual(json.loads(job.read_text())['task_profile'],captured)
            if task['kind']=='research':
                child_result={'outcome':'completed','research_review':{'summary':'Fixture research','findings':[],
                    'proposals':[],'memory':{'status':'not_configured','receipts':[],'limitations':[]}}}
            else:child_result={'outcome':'completed','candidate':{'artifact':spec['cwd'],'proposal':'Local implementation fixture'}}
            self.expected_cli(captured,child_result)
            result=self.wait(Execution(spec,job.parent).start())
            self.assertEqual(result['outcome'],'completed',result)
            proof=json.loads(Path(result['artifacts']['profile_prompt_proof']).read_text())
            self.assertEqual(proof['profile_sha256'],captured['sha256'])
            self.assertEqual(proof['profile_occurrences'],1)
            controller._complete(task,result)
        self.assertEqual((self.src/'prompt.md').read_text(),'Frozen robot prompt fixture')
        self.assertEqual(tree_search.proposals(controller.store)[0]['state'],'materialized')

    def test_resumed_controller_launch_gets_changed_profile_and_instruction_revision(self):
        controller=Controller(self.root);self.addCleanup(controller.close)
        profiles=[];revisions=[]
        for number in range(3):
            if number==2:self.update_profile()
            profile=snapshot(controller.config);profiles.append(profile)
            self.expected_cli(profile,owner=True)
            if number:send(controller.store,'Continue outer task','profile-turn-'+str(number))
            deadline=time.monotonic()+10
            while time.monotonic()<deadline:
                controller.tick()
                if controller.store.meta(KEY)['status']=='waiting':break
                time.sleep(.01)
            self.assertEqual(controller.store.meta(KEY)['status'],'waiting')
            tasks=[task for task in controller.store.tasks() if task['kind']=='controller']
            task=tasks[-1];job=self.root/'attempts'/f"{task['id']}-{task['attempts']}"/'job.json'
            spec=json.loads(job.read_text())
            self.assertEqual(spec['task_profile'],profile)
            self.assertEqual(spec['prompt'].count(render(profile)),1)
            self.assertEqual(ROLE in spec['prompt'],number!=1)
            revisions.append(controller.store.meta(KEY)['delivered_instruction_context']['revision'])
            execution=json.loads((job.parent/'execution.json').read_text())
            proof_path=job.parent/'episode'/'profile-prompt-proof.json'
            if not proof_path.exists():proof_path=Path(execution['episode_dir'])/'profile-prompt-proof.json'
            self.assertEqual(json.loads(proof_path.read_text())['resumed'],number>0)
        self.assertEqual(revisions[0],revisions[1]);self.assertNotEqual(revisions[1],revisions[2])
        self.assertEqual(controller.store.meta(KEY)['current_session_id'],'profile-fixture-session')
        self.assertNotEqual(profiles[1]['sha256'],profiles[2]['sha256'])

    def test_explicit_missing_and_mismatched_profiles_cannot_silently_enqueue(self):
        _,proposals=tree_fixtures.TreeTests.research(self)
        before=[task['id'] for task in self.store.tasks()]
        invalid=deepcopy(self.cfg);invalid['task_profile_file']=str(self.base/'missing.toml')
        with self.assertRaisesRegex(ValueError,'Cannot read task profile'):enqueue(self.store,invalid,'Research','bad-profile')
        with self.assertRaisesRegex(ValueError,'Cannot read task profile'):tree_search.implement(self.store,invalid,proposals[0])
        profile=tomllib.loads(self.profile_path.read_text());profile['benchmarks'][0]['id']='different'
        self.profile_path.write_text(toml_text(profile))
        with self.assertRaisesRegex(ValueError,'do not match'):enqueue(self.store,self.cfg,'Research','mismatched-profile')
        with self.assertRaisesRegex(ValueError,'do not match'):tree_search.implement(self.store,self.cfg,proposals[0])
        self.assertEqual([task['id'] for task in self.store.tasks()],before)


if __name__=='__main__':unittest.main()
