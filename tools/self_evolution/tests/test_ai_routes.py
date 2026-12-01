"""Private route/key configuration only. No network or provider requests."""
from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import tempfile
import unittest

from tools.self_evolution.ai_routes import SCHEMA, describe, effective_config, load_private, main, materialize, save_private, select_key, set_active


class AIRoutesTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name);self.path=self.root/'routes.json'
        self.config={'schema':SCHEMA,'providers':{'bailian-token-plan':{
            'base_url':'https://provider.example/compatible-mode/v1',
            'keys':[{'id':'key-1','api_key':'fixture-secret-one','source':'private source'},
                    {'id':'key-2','api_key':'fixture-secret-two'}], 'priority':['key-2','key-1']}},
            'routes':{'controller':{'provider':'krill','model':'gpt-6-astra','profile':'krill'},
                      'recovery':{'provider':'bailian-token-plan','model':'qwen3.8-max','reasoning_effort':'high'}},
            'selection':{}}
        self.save()

    def save(self):
        self.path.write_text(json.dumps(self.config));self.path.chmod(0o600)

    def test_priority_is_authoritative_and_active_metadata_does_not_reorder(self):
        self.config['selection']={'bailian-token-plan':{'qwen3.8-flash':{'active_key_id':'key-1'}}}
        selected=select_key(self.config,'bailian-token-plan','qwen3.8-flash')
        self.assertEqual(selected['key_id'],'key-2');self.assertEqual(selected['api_key'],'fixture-secret-two')
        self.assertEqual(selected['selection_reason'],'priority')

    def test_toml_roundtrip_selection_updates_stay_toml(self):
        target=self.root/'ai-routes.toml'
        self.config['selection']={'bailian-token-plan':{'qwen3.8-flash':{
            'unavailable':{'key-2':{'reason':'quota','retry_after':None}}}}}
        save_private(target,self.config)
        loaded=load_private(target)
        self.assertEqual(loaded['providers'],self.config['providers'])
        self.assertEqual(select_key(loaded,'bailian-token-plan','qwen3.8-flash')['key_id'],'key-1')
        set_active(target,'bailian-token-plan','qwen3.8-max','key-1','Operator choice')
        self.assertEqual(load_private(target)['selection']['bailian-token-plan']['qwen3.8-max']['override_key_id'],'key-1')
        self.assertTrue(target.read_text().startswith('"schema" = '))
        self.assertEqual(target.stat().st_mode&0o777,0o600)

    def test_effective_outer_routes_are_authoritative_secret_free_and_leave_actor_frozen(self):
        target=self.root/'ai-routes.toml'
        self.config['routes']['controller'].update(model='gpt-6-sol',reasoning_effort='max')
        self.config['routes']['recovery']['profile']='bailian-recovery'
        save_private(target,self.config)
        raw={'ai_routes_file':str(target),'agent_native':{'model':'stale-model','goal':'unchanged'},
             'tree_search':{'enabled':True,'implementation':{'model':'stale-implementation'}},
             'recovery_agent':{'enabled':True,'diagnostic':{'model':'stale-diagnostic'}},
             'search':{'scopes':{'navigation':{'model':'frozen-actor'}}}}
        result=effective_config(raw)
        self.assertEqual(result['agent_native']['model'],'gpt-6-sol')
        self.assertEqual(result['agent_native']['reasoning_effort'],'max')
        self.assertEqual(result['tree_search']['implementation']['model'],'gpt-6-sol')
        self.assertEqual(result['tree_search']['implementation']['reasoning_effort'],'max')
        self.assertEqual(result['recovery_agent']['diagnostic']['model'],'qwen3.8-max')
        self.assertEqual(result['search'],raw['search'])
        self.assertEqual(raw['agent_native']['model'],'stale-model')
        self.assertNotIn('fixture-secret',json.dumps(result))
        self.assertNotIn('providers',result)

    def test_explicit_unified_implementation_role_overrides_controller_fallback(self):
        self.config['routes']['controller'].update(model='controller-new',reasoning_effort='high')
        self.config['routes']['recovery']['profile']='bailian-recovery'
        self.config['routes']['implementation']={'provider':'krill','model':'implementation-new','profile':'krill','reasoning_effort':'high'}
        self.save()
        result=effective_config({'ai_routes_file':str(self.path),'tree_search':{'enabled':True,'implementation':{'model':'old'}}})
        self.assertEqual(result['tree_search']['implementation']['model'],'implementation-new')
        self.assertEqual(result['agent_native']['model'],'controller-new')

    def test_invalid_toml_error_does_not_echo_source(self):
        target=self.root/'broken.toml';target.write_text('api_key = "fake-unclosed');target.chmod(0o600)
        with self.assertRaises(ValueError) as error:load_private(target)
        self.assertNotIn('fake-unclosed',str(error.exception))

    def test_research_route_is_optional_separate_and_secret_free(self):
        self.config['routes']['controller'].update(model='gpt-6-sol',reasoning_effort='max')
        self.config['routes']['recovery']['profile']='bailian-recovery'
        target=self.root/'research-routes.toml';save_private(target,self.config)
        raw={'ai_routes_file':str(target),'research_agent':{'enabled':True,'execution':{'model':'old-model'}},
             'search':{'scopes':{'navigation':{'model':'frozen-qwen'}}}}
        self.assertEqual(effective_config(raw)['research_agent'],raw['research_agent'])
        self.config['routes']['research']={'provider':'krill','model':'gpt-6-astra','profile':'research-profile',
                                          'reasoning_effort':'low','api_key':'private-extra-value'}
        save_private(target,self.config,replace=True)
        result=effective_config(raw)
        self.assertEqual(result['research_agent']['execution'],{'provider':'krill','model':'gpt-6-astra',
            'profile':'research-profile','reasoning_effort':'low'})
        self.assertEqual(result['agent_native']['model'],'gpt-6-sol')
        self.assertEqual(result['recovery_agent']['diagnostic']['model'],'qwen3.8-max')
        self.assertEqual(result['search'],raw['search'])
        self.assertNotIn('private-extra-value',json.dumps(result));self.assertNotIn('fixture-secret',json.dumps(result))
        del self.config['routes']['research']['profile'];save_private(target,self.config,replace=True)
        with self.assertRaisesRegex(ValueError,'Outer AI route needs'):effective_config(raw)

    def test_controller_reload_reads_toml_and_keeps_queued_specs(self):
        from tools.self_evolution.controller import Controller, initialize
        target=self.root/'ai-routes.toml'
        self.config['routes']['controller']['reasoning_effort']='high'
        self.config['routes']['recovery']['profile']='bailian-recovery'
        save_private(target,self.config)
        run=self.root/'run'
        initialize(run,{'id':'toml-reload','limits':{'max_workers':2,'max_gpus':0},
                        'ai_routes_file':str(target),'agent_native':{'enabled':True}})
        controller=Controller(run);self.addCleanup(controller.close)
        task=controller.store.enqueue('controller',{'kind':'codex','model':'frozen-old'})
        self.config['routes']['controller'].update(model='gpt-6-sol',reasoning_effort='max')
        save_private(target,self.config,replace=True)
        controller.reload_config()
        self.assertEqual(controller.store.meta('native_controller')['execution']['model'],'gpt-6-sol')
        self.assertEqual(controller.config['agent_native']['reasoning_effort'],'max')
        self.assertEqual(controller.store.task(task)['spec']['model'],'frozen-old')

    def test_quota_availability_is_per_model_and_not_automatically_expired(self):
        self.config['selection']={'bailian-token-plan':{'qwen3.8-flash':{'active_key_id':'key-1',
            'unavailable':{'key-2':{'reason':'quota','observed_at':'2026-01-01','retry_after':0}}}}}
        self.assertEqual(select_key(self.config,'bailian-token-plan','qwen3.8-flash')['key_id'],'key-1')
        self.assertEqual(select_key(self.config,'bailian-token-plan','qwen3.8-max')['key_id'],'key-2')
        self.assertEqual(select_key(self.config,'bailian-token-plan','qwen3.8-max',skip_ids=['key-2'])['key_id'],'key-1')
        with self.assertRaisesRegex(ValueError,'Explicit key is unavailable'):
            select_key(self.config,'bailian-token-plan','qwen3.8-flash',key_id='key-2')

    def test_all_unavailable_error_contains_no_key_or_source(self):
        with self.assertRaises(ValueError) as error:
            select_key(self.config,'bailian-token-plan','qwen3.8-max',skip_ids=['key-1','key-2'])
        self.assertNotIn('fixture-secret',str(error.exception));self.assertNotIn('private source',str(error.exception))

    def test_duplicate_ids_and_malformed_priority_are_rejected(self):
        self.config['providers']['bailian-token-plan']['keys'][1]['id']='key-1';self.save()
        with self.assertRaisesRegex(ValueError,'Duplicate'):load_private(self.path)
        self.config['providers']['bailian-token-plan']['keys'][1]['id']='key-2'
        self.config['providers']['bailian-token-plan']['priority']=['key-1'];self.save()
        with self.assertRaisesRegex(ValueError,'priority'):load_private(self.path)

    def test_malformed_selection_and_credential_bearing_endpoint_are_rejected(self):
        self.config['selection']={'bailian-token-plan':{'model':{'active_key_id':['private-invalid-value']}}};self.save()
        with self.assertRaisesRegex(ValueError,'Unknown selected key'):load_private(self.path)
        self.config['selection']={}
        self.config['providers']['bailian-token-plan']['base_url']='https://name:fixture-secret@provider.example';self.save()
        with self.assertRaises(ValueError) as error:load_private(self.path)
        self.assertNotIn('fixture-secret',str(error.exception))

    def test_private_permissions_and_symlinks_are_required(self):
        self.path.chmod(0o644)
        with self.assertRaisesRegex(ValueError,'0600'):load_private(self.path)
        self.path.chmod(0o600);link=self.root/'link';link.symlink_to(self.path)
        with self.assertRaises(ValueError):load_private(link)
        self.assertEqual(load_private(self.path)['schema'],SCHEMA)

    def test_description_allowlists_public_metadata(self):
        self.config['routes']['recovery']['api_key']='accidental-extra-secret'
        self.config['selection']={'bailian-token-plan':{'qwen3.8-flash':{
            'unavailable':{'key-2':{'reason':'raw-provider-message-with-secret'}}}}}
        text=json.dumps(describe(self.config))
        for private in ['fixture-secret','private source','accidental-extra-secret','raw-provider-message-with-secret']:
            self.assertNotIn(private,text)
        self.assertIn('key-2',text);self.assertIn('qwen3.8-max',text)

    def test_materialize_is_atomic_private_and_refuses_unrequested_overwrite(self):
        output=self.root/'chosen.key'
        receipt=materialize(self.config,'bailian-token-plan','qwen3.8-max',output)
        self.assertEqual(output.read_text(),'fixture-secret-two\n');self.assertEqual(output.stat().st_mode&0o777,0o600)
        self.assertNotIn('fixture-secret',json.dumps(receipt))
        with self.assertRaises(FileExistsError):materialize(self.config,'bailian-token-plan','qwen3.8-max',output,key_id='key-1')
        self.assertEqual(output.read_text(),'fixture-secret-two\n')
        materialize(self.config,'bailian-token-plan','qwen3.8-max',output,key_id='key-1',replace=True)
        self.assertEqual(output.read_text(),'fixture-secret-one\n')
        self.assertEqual(list(self.root.glob('.chosen.key.*')),[])
        link=self.root/'linked.key';link.symlink_to(output)
        with self.assertRaises(ValueError):materialize(self.config,'bailian-token-plan','qwen3.8-max',link,replace=True)
        self.assertEqual(output.read_text(),'fixture-secret-one\n')

    def test_set_active_is_explicit_model_override_without_priority_or_other_route_change(self):
        before=self.path.read_text()
        result=set_active(self.path,'bailian-token-plan','qwen3.8-flash','key-1','Known operator selection')
        config=load_private(self.path)
        self.assertEqual(config['providers'],json.loads(before)['providers'])
        self.assertEqual(config['routes'],json.loads(before)['routes'])
        self.assertEqual(select_key(config,'bailian-token-plan','qwen3.8-flash')['key_id'],'key-1')
        self.assertEqual(select_key(config,'bailian-token-plan','qwen3.8-max')['key_id'],'key-2')
        self.assertEqual(result['selection_reason'],'operator_override');self.assertEqual(self.path.stat().st_mode&0o777,0o600)

    def test_cli_never_outputs_credentials_and_does_not_replace_its_config(self):
        out=StringIO()
        with redirect_stdout(out):code=main(['--config',str(self.path),'describe'])
        self.assertEqual(code,0);self.assertNotIn('fixture-secret',out.getvalue())
        before=self.path.read_bytes();out=StringIO()
        with redirect_stdout(out):code=main(['--config',str(self.path),'materialize','--provider','bailian-token-plan',
            '--model','qwen3.8-max','--output',str(self.root/'unused'/'..'/self.path.name),'--replace'])
        self.assertEqual(code,1);self.assertEqual(self.path.read_bytes(),before)
        self.path.write_text('{"api_key":"private-invalid-json"');out=StringIO()
        with redirect_stdout(out):code=main(['--config',str(self.path),'describe'])
        self.assertEqual(code,1);self.assertNotIn('private-invalid-json',out.getvalue())


if __name__=='__main__':unittest.main()
