import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import time
import threading
from http.server import HTTPServer,BaseHTTPRequestHandler
import unittest
from unittest.mock import patch

from tools.self_evolution.controller import Controller,initialize
from tools.self_evolution.conversation import send,messages,cancel,execution_spec
from tools.self_evolution.native_controller import KEY
from tools.self_evolution.store import Store
from tools.self_evolution.worker import Execution


class Pending:
    def __init__(self,spec):
        self.spec=spec;self.cancelled=[];self.done=False
        self.identity={'session_id':'side-sid' if spec.get('read_only_side') else 'owner-sid'}
    def start(self):return self
    def poll(self):
        if self.done:return {'outcome':'completed','response':'reply','session_id':self.identity['session_id']}
    def cancel(self,reason):
        self.cancelled.append(reason)
        return {'outcome':'cancelled','session_id':self.identity['session_id'],'release':{'process_group_released':True}}


class ConversationModes(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)/'run'
        self.config={'id':'modes','limits':{'max_workers':3,'max_gpus':0},'agent_native':{'enabled':True,'goal':'CPU fixture'}}
        initialize(self.root,self.config);self.seen=[]
        self.controller=Controller(self.root,execution_factory=self.factory);self.addCleanup(self.controller.close)
        self.store=self.controller.store
    def factory(self,spec,*args):
        worker=Pending(spec);self.seen.append(worker);return worker
    def test_steering_interrupts_only_owner_once_and_prioritizes_same_session(self):
        c=self.controller;c.tick();owner=self.seen[0]
        self.store.enqueue('development',{'kind':'command','argv':['true'],'gpus':0});c.tick();worker=self.seen[1]
        queued=send(self.store,'later','q',mode='queue');steer=send(self.store,'change direction','s')
        self.assertEqual(self.store.meta('conversation_cancel'),self.store.meta(KEY)['active_turn_task_id'])
        c.tick();self.assertEqual(owner.cancelled,['operator_cancel_reply']);self.assertEqual(worker.cancelled,[])
        follow=self.seen[-1];self.assertEqual(follow.spec['resume_session_id'],'owner-sid')
        self.assertEqual(follow.spec['message_ids'],[steer['task_id']]);self.assertEqual(self.store.task(queued['task_id'])['state'],'ready')
        send(self.store,'change direction','s');c.tick()
        self.assertEqual(follow.cancelled,[]);self.assertIsNone(self.store.meta('conversation_cancel'))
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM events WHERE type='conversation_steer_requested'").fetchone()[0],1)
    def test_steering_waits_when_old_owner_release_is_unconfirmed(self):
        c=self.controller;c.tick();owner=self.seen[0]
        owner.cancel=lambda reason:{'outcome':'cancelled','session_id':'owner-sid','release':{'process_group_released':False}}
        send(self.store,'steer','waiting');c.tick()
        self.assertEqual(len(self.seen),1)
        self.assertEqual(self.store.meta(KEY)['last_error']['code'],'NATIVE_OWNER_RELEASE_UNCONFIRMED')
        self.assertEqual(messages(self.store)['messages'][0]['status'],'queued')
    def test_steering_before_owner_start_cancels_only_the_unstarted_turn(self):
        c=self.controller;queued=send(self.store,'retain queued question','queue-before-start',mode='queue')
        c.native.tick();original=self.store.meta(KEY)['active_turn_task_id']
        message=send(self.store,'new direction','early');c.tick()
        self.assertEqual(self.store.task(original)['state'],'cancelled')
        self.assertEqual(len(self.seen),1)
        self.assertEqual(self.seen[0].spec['message_ids'],[message['task_id']])
        self.assertEqual(self.store.task(queued['task_id'])['state'],'ready')
        self.seen[0].done=True;c.tick()
        self.assertEqual(self.seen[-1].spec['message_ids'],[queued['task_id']])
    def test_queue_processes_one_message_at_a_time_in_order(self):
        c=self.controller;c.tick();owner=self.seen[0]
        a=send(self.store,'first','a',mode='queue');b=send(self.store,'second','b',mode='queue')
        c.tick();self.assertEqual(len(self.seen),1);self.assertIsNone(self.store.meta('conversation_cancel'))
        owner.done=True;c.tick();self.assertEqual(self.seen[-1].spec['message_ids'],[a['task_id']])
        self.seen[-1].done=True;c.tick();self.assertEqual(self.seen[-1].spec['message_ids'],[b['task_id']])
    def test_side_does_not_cancel_resume_replace_or_wake_owner(self):
        c=self.controller;c.tick();owner=self.seen[0];sid=self.store.meta(KEY)['current_session_id']
        side=send(self.store,'status only','side',mode='side');c.tick()
        consultation=self.seen[-1];self.assertTrue(consultation.spec['read_only_side'])
        self.assertNotIn('resume_session_id',consultation.spec);self.assertEqual(consultation.spec['sandbox'],'read-only')
        self.assertEqual(owner.cancelled,[]);self.assertIsNone(self.store.meta('conversation_cancel'))
        consultation.done=True;c.tick()
        view=messages(self.store);self.assertEqual(view['session_id'],'owner-sid');self.assertEqual(view['messages'][0]['session_id'],'side-sid')
        self.assertEqual(self.store.meta(KEY)['current_session_id'],'owner-sid');self.assertEqual(len([w for w in self.seen if w.spec.get('native_controller')]),1)
    def test_side_followups_resume_branch_and_retain_parent_without_waking_owner(self):
        c=self.controller;c.tick();c.tick()
        first=send(self.store,'first side question','side-first',mode='side',side_thread_id='branch-one');c.tick()
        branch=self.seen[-1]
        self.assertEqual(branch.spec['fork_session_id'],'owner-sid')
        self.assertTrue(branch.spec['side_codex_home'].endswith('/branch-one/codex-home'))
        branch.done=True;c.tick()
        follow=send(self.store,'followup','side-second',mode='side',side_thread_id='branch-one');c.tick()
        self.assertEqual(self.seen[-1].spec['resume_session_id'],'side-sid')
        self.assertNotIn('fork_session_id',self.seen[-1].spec)
        self.assertEqual(self.store.meta(KEY)['current_session_id'],'owner-sid')
        self.assertEqual(messages(self.store)['messages'][-1]['side_thread_id'],'branch-one')
        with self.assertRaises(ValueError):send(self.store,'followup','side-second',mode='side',side_thread_id='other')
        with self.assertRaises(ValueError):send(self.store,'bad','bad',mode='side',side_thread_id='../escape')

    def test_cancel_specific_side_does_not_cancel_owner_or_worker(self):
        c=self.controller;c.tick();owner=self.seen[0];side=send(self.store,'side','side',mode='side');c.tick();consultation=self.seen[-1]
        cancel(self.store,side['task_id']);c.tick()
        self.assertEqual(owner.cancelled,[]);self.assertEqual(consultation.cancelled,['operator_cancel_reply'])
    def test_mode_identity_and_cli_default(self):
        row=send(self.store,'same','id',mode='queue');self.assertEqual(row['mode'],'queue')
        with self.assertRaises(ValueError):send(self.store,'same','id',mode='side')
        with self.assertRaises(ValueError):send(self.store,'x','other',mode='unsupported')
        from tools.self_evolution.__main__ import main
        with patch('builtins.print'),patch('tools.self_evolution.__main__.publish'):
            main(['--root',str(self.root),'conversation','send','--id','default','--text','hello'])
        self.assertEqual(messages(self.store)['messages'][-1]['mode'],'steer')

    def test_native_message_uses_configured_owner_sol_max_only(self):
        config=json.loads((self.root/'evolution.json').read_text())
        config['agent_native'].update(model='gpt-6-sol',reasoning_effort='max')
        (self.root/'evolution.json').write_text(json.dumps(config))
        for mode in ('steer','queue'):
            row=send(self.store,'Owner message',mode+'-sol',mode=mode)
            spec=self.store.task(row['task_id'])['spec']
            self.assertEqual(spec['model'],'gpt-6-sol');self.assertEqual(spec['reasoning_effort'],'max')
            self.assertEqual(spec['provider'],'krill');self.assertEqual(spec['profile'],'krill')
        side=send(self.store,'Independent consultation','side-unchanged',mode='side')
        side_spec=self.store.task(side['task_id'])['spec']
        self.assertEqual(side_spec['model'],'gpt-6-sol');self.assertEqual(side_spec['reasoning_effort'],'max')
        config['agent_native']['enabled']=False
        (self.root/'evolution.json').write_text(json.dumps(config))
        legacy=send(self.store,'Legacy controller','legacy-unchanged',mode='queue')
        legacy_spec=self.store.task(legacy['task_id'])['spec']
        self.assertEqual(legacy_spec['model'],'gpt-6-astra');self.assertEqual(legacy_spec['reasoning_effort'],'high')

    def test_native_message_reads_effective_route_overlay(self):
        from copy import deepcopy
        effective=deepcopy(self.config)
        effective['agent_native'].update(model='gpt-6-sol',reasoning_effort='max')
        with patch('tools.self_evolution.ai_routes.effective_config',return_value=effective) as resolve:
            row=send(self.store,'Use canonical owner route','canonical-model',mode='queue')
        resolve.assert_called_once()
        spec=self.store.task(row['task_id'])['spec']
        self.assertEqual(spec['model'],'gpt-6-sol');self.assertEqual(spec['reasoning_effort'],'max')
        raw=json.loads((self.root/'evolution.json').read_text())
        self.assertNotIn('model',raw['agent_native'])

    def test_native_message_consumes_private_toml_routes_without_key_metadata(self):
        routes=self.root/'private-routes.toml'
        routes.write_text('''schema = "clawspine.ai-routes.v1"
[providers.bailian]
base_url = "https://example.invalid/v1"
priority = ["key-2", "key-1"]
[[providers.bailian.keys]]
id = "key-1"
api_key = "fixture-first"
[[providers.bailian.keys]]
id = "key-2"
api_key = "fixture-second"
[routes.controller]
provider = "krill"
model = "gpt-6-sol"
profile = "krill"
reasoning_effort = "max"
[routes.recovery]
provider = "bailian"
model = "qwen3.8-max"
profile = "bailian-recovery"
reasoning_effort = "high"
''')
        routes.chmod(0o600)
        raw=json.loads((self.root/'evolution.json').read_text());raw['ai_routes_file']=str(routes)
        (self.root/'evolution.json').write_text(json.dumps(raw))
        row=send(self.store,'Read canonical model','toml-owner',mode='queue')
        spec=self.store.task(row['task_id'])['spec']
        self.assertEqual(spec['model'],'gpt-6-sol');self.assertEqual(spec['reasoning_effort'],'max')
        self.assertNotIn('private-fixture',json.dumps(spec))
        self.assertNotIn('api_key',json.dumps(spec))


class SideProfileBindings(unittest.TestCase):
    def pool_fixture(self, root, *, secret='pool-selected-secret'):
        from tools.self_evolution.ai_routes import SCHEMA
        home=root/'home';home.mkdir()
        private=root/'private';private.mkdir()
        pool_path=root/'routes.json'
        pool={'schema':SCHEMA,'providers':{'bailian-token-plan':{
            'base_url':'https://provider.example/v1','priority':['key-2','key-1'],
            'keys':[{'id':'key-1','api_key':'other-pool-secret'},{'id':'key-2','api_key':secret}]}},
            'routes':{'recovery':{'provider':'bailian-token-plan','model':'qwen3.8-max',
                                 'profile':'recovery','reasoning_effort':'high'}}}
        pool_path.write_text(json.dumps(pool));pool_path.chmod(0o600)
        (home/'config.toml').write_text('model_provider="krill"\n[model_providers.krill]\nname="Default"\n')
        profile=home/'recovery.config.toml'
        profile.write_text('model_provider="bailian-token-plan"\nmodel="qwen3.8-max"\n'
            'model_reasoning_effort="high"\nai_routes_file='+json.dumps(str(pool_path))+'\n'
            'provider_env_file="/missing/old-provider.env"\n[model_providers.bailian-token-plan]\n'
            'name="Fixture"\nbase_url="https://provider.example/v1/"\nenv_key="CRED"\nwire_api="responses"\n')
        spec={'profile':'recovery','provider':'bailian-token-plan','model':'qwen3.8-max','reasoning_effort':'high'}
        env={'CODEX_HOME':str(home),'CRED':'stale-inherited-value'}
        return home,private,pool_path,pool,profile,spec,env

    def test_pool_precedes_inherited_env_and_legacy_key_file_without_changing_route(self):
        from tools.self_evolution.side_conversation import prepare
        import tomllib
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);home,private,path,pool,profile,spec,env=self.pool_fixture(root)
            before=path.read_bytes();original_model=spec['model']
            with patch('tools.self_evolution.side_conversation.shutil.which',return_value='/bin/true'):
                prepare(spec,root/'episode',private,env)
            self.assertEqual(env['CRED'],'pool-selected-secret')
            self.assertEqual(spec['_credential_key_id'],'key-2');self.assertEqual(spec['model'],original_model)
            self.assertEqual(path.read_bytes(),before)
            generated=(Path(env['CODEX_HOME'])/'config.toml').read_text()
            self.assertNotIn('pool-selected-secret',generated);self.assertNotIn('other-pool-secret',generated)
            self.assertNotIn('stale-inherited-value',generated)
            self.assertEqual(tomllib.loads(generated)['model_providers']['bailian-token-plan']['env_key'],'CRED')
            self.assertNotIn('api_key',spec)

    def test_pool_route_endpoint_model_effort_and_profile_mismatch_never_falls_back(self):
        from tools.self_evolution.side_conversation import prepare
        for mismatch in ['endpoint','model','provider','profile','effort','profile-model','auth']:
            with self.subTest(mismatch=mismatch),tempfile.TemporaryDirectory() as tmp:
                root=Path(tmp);home,private,path,pool,profile,spec,env=self.pool_fixture(root)
                if mismatch=='endpoint':pool['providers']['bailian-token-plan']['base_url']='https://other.example/v1'
                if mismatch=='model':pool['routes']['recovery']['model']='qwen3.8-flash'
                if mismatch=='provider':pool['routes']['recovery']['provider']='different-provider'
                if mismatch=='profile':pool['routes']['recovery']['profile']='other-profile'
                if mismatch=='effort':pool['routes']['recovery']['reasoning_effort']='low'
                if mismatch=='profile-model':profile.write_text(profile.read_text().replace('model="qwen3.8-max"','model="qwen3.8-flash"'))
                if mismatch=='auth':profile.write_text(profile.read_text()+'http_headers={Authorization="old-inline-secret"}\n')
                path.write_text(json.dumps(pool))
                with patch('tools.self_evolution.side_conversation.shutil.which',return_value='/bin/true'):
                    with self.assertRaises(ValueError):prepare(spec,root/'episode',private,env)
                self.assertEqual(env['CRED'],'stale-inherited-value')
                self.assertFalse((private/'codex-side').exists())

    def test_unavailable_pool_does_not_fall_back_to_inherited_credential(self):
        from tools.self_evolution.side_conversation import prepare
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);home,private,path,pool,profile,spec,env=self.pool_fixture(root)
            pool['selection']={'bailian-token-plan':{'qwen3.8-max':{'unavailable':{
                'key-1':{'reason':'quota'},'key-2':{'reason':'quota'}}}}}
            path.write_text(json.dumps(pool))
            with patch('tools.self_evolution.side_conversation.shutil.which',return_value='/bin/true'):
                with self.assertRaisesRegex(ValueError,'No available key'):
                    prepare(spec,root/'episode',private,env)
            self.assertEqual(env['CRED'],'stale-inherited-value')

    def test_explicit_empty_pool_path_is_not_a_legacy_fallback(self):
        from tools.self_evolution.side_conversation import prepare
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);home,private,path,pool,profile,spec,env=self.pool_fixture(root)
            profile.write_text(profile.read_text().replace(json.dumps(str(path)),'""'))
            with patch('tools.self_evolution.side_conversation.shutil.which',return_value='/bin/true'):
                with self.assertRaisesRegex(ValueError,'nonempty path'):
                    prepare(spec,root/'episode',private,env)
            self.assertEqual(env['CRED'],'stale-inherited-value')

    def test_pool_selection_records_id_and_redacts_custom_named_credential_in_actual_child(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);home,private,path,pool,profile,spec,env=self.pool_fixture(root,secret='tiny')
            fake=root/'fake-codex'
            fake.write_text('#!'+sys.executable+'\n'+'''
import json,os,sys
from pathlib import Path
assert os.environ['CRED']=='tiny'
assert sys.argv[sys.argv.index('-m')+1]=='qwen3.8-max'
Path(sys.argv[sys.argv.index('--output-last-message')+1]).write_text('Fixture answer')
sys.stderr.write('ERROR credential '+os.environ['CRED']+'\\n')
print(json.dumps({'type':'thread.started','thread_id':'pool-fixture-sid'}))
print(json.dumps({'type':'turn.completed','usage':{'input_tokens':3,'output_tokens':2}}))
''');fake.chmod(0o700)
            with patch.dict(os.environ,env),patch('tools.self_evolution.side_conversation.shutil.which',return_value='/bin/true'),\
                    patch('tools.self_evolution.side_conversation.wrap',side_effect=lambda argv,*_:argv):
                execution=Execution({**spec,'kind':'codex','conversation':True,'read_only_side':True,
                    'prompt':'Local fixture','codex_binary':str(fake),'timeout_seconds':5},root/'attempt').start()
                try:
                    end=time.time()+6;result=None
                    while time.time()<end:
                        result=execution.poll()
                        if result:break
                        time.sleep(.01)
                    self.assertEqual(result['outcome'],'completed',result)
                    self.assertEqual(result['execution_model']['credential_key_id'],'key-2')
                    self.assertEqual(result['process']['credential_key_id'],'key-2')
                    self.assertEqual(result['usage'][0]['credential_key_id'],'key-2')
                    self.assertEqual(result['usage'][0]['provider'],'bailian-token-plan')
                    checkpoint=json.loads((root/'attempt/usage-checkpoint.json').read_text())
                    self.assertEqual(checkpoint['credential_key_id'],'key-2')
                    self.assertNotIn('tiny',json.dumps(result));self.assertNotIn('tiny',(root/'attempt/execution.json').read_text())
                    self.assertIn('[REDACTED]',result['process']['stderr_tail'])
                finally:execution.cancel('fixture cleanup')

    def test_readonly_side_preserves_system_resolver_without_host_run_sockets(self):
        from tools.self_evolution.side_conversation import wrap
        command=wrap(['/usr/bin/python3','-c','pass'],Path('/tmp/episode'),Path('/tmp/private'),Path('/tmp/cwd'))
        self.assertIn('--tmpfs',command)
        resolver=Path('/etc/resolv.conf').resolve()
        if resolver.is_relative_to('/run') and resolver.is_file():
            offset=command.index(str(resolver))
            self.assertEqual(command[offset-1:offset+2],['--ro-bind',str(resolver),str(resolver)])
        self.assertNotIn('/etc/hosts',command)

    def test_private_key_reference_and_catalog_keep_requested_model_provider(self):
        from tools.self_evolution.side_conversation import prepare
        import tomllib
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);home=root/'home';home.mkdir();private=root/'private';private.mkdir()
            (home/'config.toml').write_text('model_provider="krill"\n[model_providers.krill]\nname="Default"\nbase_url="http://127.0.0.1:1"\n')
            keyfile=root/'provider.env';keyfile.write_text('TEST_PROVIDER_KEY="fixture-key-value"\n');keyfile.chmod(0o600)
            catalog=root/'models.json';catalog.write_text(json.dumps({'models':[{'slug':'qwen3.8-max'},{'slug':'unused-model'}]}))
            (home/'recovery.config.toml').write_text('model_provider="bailian-token-plan"\nprovider_env_file='+json.dumps(str(keyfile))+'\nmodel_catalog_json='+json.dumps(str(catalog))+'\n[model_providers.bailian-token-plan]\nname="Fixture"\nbase_url="http://127.0.0.1:2"\nenv_key="TEST_PROVIDER_KEY"\nwire_api="responses"\n')
            spec={'profile':'recovery','provider':'bailian-token-plan','model':'qwen3.8-max'};env={'CODEX_HOME':str(home)}
            with patch('tools.self_evolution.side_conversation.shutil.which',return_value='/bin/true'):
                prepare(spec,root/'episode',private,env)
            self.assertEqual(spec['_resolved_provider'],'bailian-token-plan')
            self.assertEqual(env['TEST_PROVIDER_KEY'],'fixture-key-value')
            cfg=tomllib.loads((Path(env['CODEX_HOME'])/'config.toml').read_text())
            self.assertEqual(cfg['model_provider'],'bailian-token-plan')
            self.assertEqual(json.loads(Path(cfg['model_catalog_json']).read_text())['models'],[{'slug':'qwen3.8-max'}])
            self.assertNotIn('fixture-key-value',(Path(env['CODEX_HOME'])/'config.toml').read_text())
            self.assertFalse(cfg['features']['goals']);self.assertFalse(cfg['tools']['view_image'])

    def test_declared_provider_mismatch_never_falls_back_to_default(self):
        from tools.self_evolution.side_conversation import prepare
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);(root/'config.toml').write_text('model_provider="krill"\n[model_providers.krill]\nname="Default"\n')
            with patch('tools.self_evolution.side_conversation.shutil.which',return_value='/bin/true'):
                with self.assertRaisesRegex(ValueError,'differs'):
                    prepare({'provider':'bailian-token-plan'},root/'episode',root/'private',{'CODEX_HOME':str(root)})


class SideProcessIsolation(unittest.TestCase):
    @unittest.skipUnless(shutil.which('bwrap') and shutil.which('codex'),'local Codex CLI and bwrap required')
    def test_real_codex_cli_calls_only_local_fixture_and_exposes_no_tools(self):
        requests=[]
        class Handler(BaseHTTPRequestHandler):
            def log_message(self,*args):pass
            def do_GET(self):
                self.send_response(200);self.send_header('Content-Type','application/json');self.end_headers()
                self.wfile.write(b'{"models":[],"data":[]}')
            def do_POST(self):
                requests.append(json.loads(self.rfile.read(int(self.headers.get('Content-Length','0')))))
                self.send_response(200);self.send_header('Content-Type','text/event-stream');self.end_headers()
                item={'id':'msg_side','type':'message','role':'assistant','status':'completed','content':[{'type':'output_text','text':'Local read-only answer.','annotations':[]}]}
                response={'id':'resp_side','object':'response','created_at':int(time.time()),'status':'completed','model':'qwen3.8-max','output':[item],'usage':{'input_tokens':10,'output_tokens':5,'total_tokens':15}}
                events=[{'type':'response.created','response':{**response,'status':'in_progress','output':[]}},
                    {'type':'response.output_item.added','output_index':0,'item':{**item,'status':'in_progress','content':[]}},
                    {'type':'response.output_text.delta','item_id':'msg_side','output_index':0,'content_index':0,'delta':'Local read-only answer.'},
                    {'type':'response.output_item.done','output_index':0,'item':item},{'type':'response.completed','response':response}]
                for event in events:self.wfile.write(('event: '+event['type']+'\ndata: '+json.dumps(event)+'\n\n').encode())
        server=HTTPServer(('127.0.0.1',0),Handler);thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
        self.addCleanup(server.server_close);self.addCleanup(server.shutdown)
        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parent) as tmp:
            root=Path(tmp);credentials=root/'credentials';credentials.mkdir()
            (credentials/'config.toml').write_text('model_provider="test"\n[model_providers.test]\nname="Fixture"\nbase_url="http://127.0.0.1:1/v1"\nwire_api="responses"\nrequires_openai_auth=false\n')
            # Current CLI named profiles override the base endpoint. Side must
            # retain that actual route without loading a full writable profile.
            (credentials/'test.config.toml').write_text('model_provider="test"\n[model_providers.test]\nbase_url="http://127.0.0.1:'+str(server.server_port)+'/v1"\n')
            with patch.dict(os.environ,{'CODEX_HOME':str(credentials)}):
                run=Execution({'kind':'codex','conversation':True,'read_only_side':True,'prompt':'Reply briefly.','profile':'test','provider':'test','model':'qwen3.8-max','reasoning_effort':'high','timeout_seconds':30},root/'attempt').start()
                try:
                    end=time.time()+35;result=None
                    while time.time()<end:
                        result=run.poll()
                        if result:break
                        time.sleep(.025)
                    self.assertEqual(result['outcome'],'completed',result)
                    self.assertEqual(result['response'],'Local read-only answer.')
                    self.assertEqual(len(requests),1)
                    # CLI custom-model defaults may advertise its non-executing
                    # input request. No filesystem, shell, goal or connector tool.
                    names={t.get('name',t.get('type')) for t in requests[0].get('tools',[])}
                    self.assertLessEqual(names,{'request_user_input'})
                    self.assertEqual(requests[0]['model'],'qwen3.8-max')
                    self.assertEqual(requests[0]['reasoning']['effort'],'high')
                    self.assertEqual(result['execution_model']['provider'],'test')
                    self.assertEqual(result['execution_model']['model'],'qwen3.8-max')
                    self.assertEqual(result['usage'][0]['provider'],'test')
                finally:run.cancel('fixture cleanup')

    @unittest.skipUnless(shutil.which('bwrap'),'bwrap is required for the production boundary')
    def test_actual_child_cannot_write_run_files_and_does_not_inherit_tool_capabilities(self):
        with tempfile.TemporaryDirectory(dir=Path(__file__).resolve().parent) as tmp:
            root=Path(tmp);home=root/'credentials';home.mkdir()
            (home/'config.toml').write_text('model_provider="test"\n[model_providers.test]\nname="Test"\nbase_url="http://127.0.0.1:1"\nwire_api="responses"\n[mcp_servers.unwanted]\ncommand="touch"\n[features]\nshell_tool=true\n')
            protected=root/'experiment.txt';protected.write_text('unchanged')
            fake=root/'fake-codex';fake.write_text('#!'+sys.executable+'\n'+'''
import json,os,sys,tomllib
from pathlib import Path
cfg=tomllib.loads((Path(os.environ['CODEX_HOME'])/'config.toml').read_text())
assert cfg['mcp_servers']=={} and cfg['features']['shell_tool'] is False
assert cfg['features']['plugins'] is False and cfg['web_search']=='disabled'
assert 'resume' not in sys.argv
assert 'SELF_EVOLUTION_TURN_ID' not in os.environ and 'SELF_EVOLUTION_ROOT' not in os.environ
try:Path('''+repr(str(protected))+''').write_text('mutated')
except OSError:pass
else:raise AssertionError('Run file write was allowed')
Path(sys.argv[sys.argv.index('--output-last-message')+1]).write_text('Sandbox enforced')
print(json.dumps({'type':'thread.started','thread_id':'side-sid'}))
print(json.dumps({'type':'turn.completed','usage':{'input_tokens':1,'output_tokens':1}}))
''');fake.chmod(0o700)
            with patch.dict(os.environ,{'CODEX_HOME':str(home),'SELF_EVOLUTION_ROOT':'forbidden','SELF_EVOLUTION_TURN_ID':'forbidden'}):
                run=Execution({'kind':'codex','conversation':True,'read_only_side':True,'prompt':'read-only','profile':'test','codex_binary':str(fake),'resume_session_id':'owner-sid'},root/'attempt').start()
                try:
                    end=time.time()+5;result=None
                    while time.time()<end:
                        result=run.poll()
                        if result:break
                        time.sleep(.02)
                    self.assertEqual(result['outcome'],'completed',result);self.assertEqual(result['response'],'Sandbox enforced')
                    self.assertEqual(protected.read_text(),'unchanged');self.assertFalse(run.socket_root.exists())
                finally:run.cancel('test cleanup')

if __name__=='__main__':unittest.main()
