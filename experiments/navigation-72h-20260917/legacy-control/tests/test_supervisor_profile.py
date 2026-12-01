"""Focused CLI profile, no-fallback and SID tests; child is a local fake event source."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

CONTROL=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(CONTROL))
spec=importlib.util.spec_from_file_location('supervisor_profile_test_target',CONTROL/'supervisor.py')
sv=importlib.util.module_from_spec(spec);spec.loader.exec_module(sv)
SID='01a0b26e-cc24-71f1-b23e-7291fb429e9d'
PROFILE='''model="gpt-6-astra"
model_provider="krill"
model_reasoning_effort="high"
[model_providers.krill]
base_url="https://api.krill-code.net/codex/v1"
wire_api="responses"
api_key="TEST_PLACEHOLDER"
'''.replace('TEST_PLACEHOLDER', 'private-test-value-never-output')

class ProfileTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup)
        self.root=Path(temp.name);self.home=self.root/'codex';self.home.mkdir()
        (self.home/'krill.config.toml').write_text(PROFILE)
        for key,value in [('ROOT',self.root),('CODEX_HOME',self.home)]:
            p=patch.object(sv,key,value);p.start();self.addCleanup(p.stop)
        p=patch.dict(os.environ,{'CODEX_HOME':str(self.home)});p.start();self.addCleanup(p.stop)
        self.cfg={'mode':'autonomous','profile':'krill','model_provider':'krill','model':'gpt-6-astra','reasoning_effort':'medium','session_strategy':'persistent-per-stage'}
        for name in ['control','reports','results/events']:(self.root/name).mkdir(parents=True,exist_ok=True)
        sv.save(self.root/'control/supervisor.json',self.cfg)
        sv.save(self.root/'run.json',{'run_id':'test','stage_id':'baseline','phase':'baseline','deadline':'2099-01-01T00:00:00Z','t0':'2026-01-01T00:00:00Z','limits':{'max_gpu_hours':576}})
        self.sessions={'preflight':{'session_id':'old-preflight','historical':'unchanged'},'baseline':{'session_id':SID,'created_at':'2026-09-18T02:53:20Z','retained_extra':'keep'}}
        sv.save(self.root/'control/phase-sessions.json',self.sessions)
        sv.save(self.root/'control/jobs.json',{'jobs':[]})

    def test_both_new_and_resume_have_global_profile_and_medium_override(self):
        for sid in [None,SID]:
            args=sv.codex_command(self.cfg,self.root/'work',sid)
            self.assertEqual(args[:4],['/home/user/.local/bin/codex','--profile','krill','exec'])
            self.assertIn('model_reasoning_effort="medium"',args)
            self.assertIn('model_provider="krill"',args)
            self.assertIn('model_auto_compact_token_limit=180000',args)
            self.assertIn('tool_output_token_limit=6000',args)
            self.assertEqual(args[args.index('-m')+1],'gpt-6-astra')
            if sid:self.assertEqual(args[-3:],['resume',SID,'-'])
            else:self.assertNotIn('resume',args);self.assertIn('-C',args)

    def test_missing_effort_defaults_high_and_budget_applies_to_both_paths(self):
        cfg={k:v for k,v in self.cfg.items() if k!='reasoning_effort'}
        for sid in [None,SID]:
            args=sv.codex_command(cfg,self.root/'work',sid)
            self.assertIn('model_reasoning_effort="high"',args)
            self.assertIn('model_auto_compact_token_limit=180000',args)
            self.assertIn('tool_output_token_limit=6000',args)

    def test_explicit_budget_override_is_forwarded_without_changing_sid(self):
        args=sv.codex_command({**self.cfg,'model_auto_compact_token_limit':160000,'tool_output_token_limit':4000},self.root/'work',SID)
        self.assertIn('model_auto_compact_token_limit=160000',args)
        self.assertIn('tool_output_token_limit=4000',args)
        self.assertEqual(args[-3:],['resume',SID,'-'])

    def test_missing_profile_and_path_traversal_refuse_no_default(self):
        for value in [None,'','../krill','unconfigured']:
            with self.subTest(value=value),self.assertRaises(sv.CodexProfileError):
                sv.codex_command({**self.cfg,'profile':value},self.root/'work',SID)

    def test_invalid_profile_parse_never_echoes_secret(self):
        (self.home/'krill.config.toml').write_text('model_provider="private-test-value-never-output')
        with self.assertRaises(sv.CodexProfileError) as caught:sv.profile_metadata(self.cfg)
        self.assertNotIn('private-test-value',str(caught.exception))

    def test_wrong_provider_model_protocol_rejected(self):
        for old,new in [('model_provider="krill"','model_provider="openai"'),('model="gpt-6-astra"','model="other"'),('wire_api="responses"','wire_api="chat"')]:
            (self.home/'krill.config.toml').write_text(PROFILE.replace(old,new))
            with self.subTest(new=new),self.assertRaises(sv.CodexProfileError):sv.profile_metadata(self.cfg)

    def test_metadata_allowlist_and_home_switch_rejected(self):
        metadata=sv.profile_metadata(self.cfg)
        self.assertEqual(metadata['profile'],'krill');self.assertEqual(metadata['model_provider'],'krill')
        self.assertNotIn('api_key',metadata);self.assertNotIn('private-test-value',json.dumps(metadata))
        with patch.dict(os.environ,{'CODEX_HOME':'/another/session/store'}),self.assertRaises(sv.CodexProfileError):sv.profile_metadata(self.cfg)

    def test_invalid_profile_stops_scheduling_without_consuming_request_or_cli(self):
        (self.home/'krill.config.toml').unlink()
        sv.save(self.root/'control/review-request.json',{'event_id':'only-one','reason':'authorized work'})
        before=(self.root/'control/phase-sessions.json').read_bytes()
        with patch.object(sv,'review') as review,patch.object(sv.subprocess,'Popen') as spawn:
            self.assertFalse(sv.tick());review.assert_not_called();spawn.assert_not_called()
        self.assertFalse((self.root/'control/review-request-consumed.json').exists())
        self.assertEqual(sv.read(self.root/'control/supervisor.json')['mode'],'waiting_for_profile')
        self.assertEqual((self.root/'control/phase-sessions.json').read_bytes(),before)

    def fake_review(self,terminal):
        events=[{'type':'thread.started','thread_id':SID},{'type':'turn.started'},terminal]
        command='import json,sys;sys.stdin.read();events='+repr(events)+';[print(json.dumps(e),flush=True) for e in events]'
        original=subprocess.Popen;launches=[]
        def fake(args,**kwargs):
            launches.append({'argv':args,'env':kwargs['env']})
            return original([sys.executable,'-c',command],**kwargs)
        with patch.object(sv.subprocess,'Popen',side_effect=fake):state=sv.review('test profile continuation')
        return state,launches

    def test_resume_preserves_mapping_adds_truthful_metadata_to_all_current_records(self):
        before_home=os.environ.get('HOME')
        state,launches=self.fake_review({'type':'turn.completed','usage':{'input_tokens':10,'output_tokens':2}})
        self.assertEqual(len(launches),1);self.assertEqual(launches[0]['env']['HOME'],before_home)
        self.assertEqual(launches[0]['env']['CODEX_HOME'],str(self.home))
        self.assertEqual(state['session_id'],SID);self.assertEqual(state['profile'],'krill')
        sessions=sv.read(self.root/'control/phase-sessions.json')
        self.assertEqual(sessions['preflight'],self.sessions['preflight'])
        self.assertEqual({k:v['session_id'] for k,v in sessions.items()},{k:v['session_id'] for k,v in self.sessions.items()})
        self.assertEqual(sessions['baseline']['created_at'],self.sessions['baseline']['created_at'])
        self.assertEqual(sessions['baseline']['retained_extra'],'keep')
        for obj in [sessions['baseline'],sv.read(self.root/'control/active-review.json'),sv.read(self.root/'control/reviews'/state['review_id']/'execution.json')]:
            self.assertEqual(obj['profile'],'krill');self.assertEqual(obj['model_provider'],'krill')
            self.assertEqual(obj['reasoning_effort'],'high')

    def test_backend_failure_has_one_profile_attempt_and_blocks_without_fallback(self):
        state,launches=self.fake_review({'type':'turn.failed','error':{'message':'krill backend unavailable'}})
        self.assertEqual(len(launches),1);self.assertEqual(launches[0]['argv'][1:3],['--profile','krill'])
        self.assertEqual(state['status'],'failed');self.assertIsNone(state['next_review_at'])
        self.assertEqual(sv.read(self.root/'control/supervisor.json')['mode'],'waiting_for_profile')
        with patch.object(sv,'review') as again:sv.tick();again.assert_not_called()

    def test_launch_failure_blocks_without_attempting_default(self):
        with patch.object(sv.subprocess,'Popen',side_effect=OSError('unavailable')) as spawn:
            state=sv.review('test launch failure');self.assertEqual(spawn.call_count,1)
        self.assertEqual(state['failure_kind'],'profile_launch')
        self.assertEqual(sv.read(self.root/'control/supervisor.json')['mode'],'waiting_for_profile')

if __name__=='__main__':unittest.main()
