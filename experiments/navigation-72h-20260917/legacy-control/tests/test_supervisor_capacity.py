"""Quota events and deterministic gates: no Codex/model or scheduler calls."""
import importlib.util
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

CONTROL=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(CONTROL))
spec=importlib.util.spec_from_file_location('supervisor_capacity_test_target',CONTROL/'supervisor.py')
sv=importlib.util.module_from_spec(spec);spec.loader.exec_module(sv)
QUOTA="You've hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at Sep 21st, 2026 1:57 PM."

class CapacityTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name)
        self.root_patch=patch.object(sv,'ROOT',self.root);self.root_patch.start()
        # Capacity tests isolate quota scheduling; profile construction has its own suite.
        self.profile_patch=patch.object(sv,'profile_metadata',return_value={'profile':'krill','model_provider':'krill'})
        self.profile_patch.start();self.addCleanup(self.profile_patch.stop)
        for name in ['control','reports']:(self.root/name).mkdir()
        self.run={'run_id':'test-run','status':'preflight','phase':'preflight','t0':'2026-01-01T00:00:00+00:00','deadline':'2099-01-01T00:00:00+00:00','limits':{'max_gpu_hours':576},'monitoring':{}}
        sv.save(self.root/'run.json',self.run)
        sv.save(self.root/'control/jobs.json',{'jobs':[]})
        sv.save(self.root/'control/supervisor.json',{'mode':'autonomous','model':'gpt-6-astra','reasoning_effort':'ultra'})
        self.state={'review_id':'review-test-01','status':'failed','model':'gpt-6-astra','session_id':'existing-session','ended_at':sv.now(),'failure':None,'next_review_at':sv.now()}
        sv.save(self.root/'control/active-review.json',self.state)
        self.error=sv.cli_failure({'type':'turn.failed','error':{'message':QUOTA}})
    def tearDown(self):self.root_patch.stop();self.tmp.cleanup()
    def block(self):return sv.record_capacity_wait(self.state,self.error,sv.read(self.root/'control/supervisor.json'))
    def test_recorded_error_exact_case_extracts_reset(self):
        self.assertEqual(self.error['kind'],'capacity_exhausted')
        self.assertEqual(self.error['reset_text'],'Sep 21st, 2026 1:57 PM')
        self.assertIsNone(sv.cli_failure({'type':'error','message':'Reconnecting... 2/5 (request timed out)'}))
        regular=sv.cli_failure({'type':'turn.failed','error':{'message':'connection terminated'}})
        self.assertEqual(regular['kind'],'cli_turn_failed')
    def test_error_brief_removes_secrets(self):
        error=sv.cli_failure({'type':'turn.failed','error':{'message':QUOTA+' Bearer privatecredential'}})
        self.assertNotIn('privatecredential',error['message'])
    def test_block_preserves_experiment_and_watchdog_no_models_or_jobs(self):
        self.block();sv.save(self.root/'control/review-request.json',{'event_id':'new-event','reason':'more work'})
        with patch.object(sv,'review') as review,patch.object(sv,'stop_owned_jobs') as stop:
            self.assertTrue(sv.tick());self.assertTrue(sv.tick());review.assert_not_called();stop.assert_not_called()
        self.assertTrue((self.root/'reports/watchdog.json').exists())
        self.assertFalse((self.root/'control/review-request-consumed.json').exists())
        actual=sv.read(self.root/'run.json');self.assertEqual(actual['status'],'preflight');self.assertEqual(actual['monitoring']['status'],'waiting_for_capacity');self.assertIsNone(actual['monitoring']['next_review_at'])
        self.assertEqual(sv.read(self.root/'control/supervisor.json')['mode'],'waiting_for_capacity')
    def test_explicit_resume_preserves_model_and_session(self):
        self.block();cfg=sv.read(self.root/'control/supervisor.json');cfg['capacity_resume_request_id']='capacity-confirmed-01';sv.save(self.root/'control/supervisor.json',cfg)
        with patch.object(sv,'review',return_value={}) as review:
            self.assertTrue(sv.tick());review.assert_called_once()
        self.assertFalse(sv.read(self.root/'control/codex-capacity.json')['active'])
        self.assertEqual(sv.read(self.root/'control/supervisor.json')['model'],'gpt-6-astra')
        self.assertEqual(sv.read(self.root/'control/active-review.json')['session_id'],'existing-session')
        new_block=sv.record_capacity_wait({**self.state,'review_id':'review-test-02'},self.error,sv.read(self.root/'control/supervisor.json'))
        self.assertFalse(sv.capacity_resume_requested(new_block,sv.read(self.root/'control/supervisor.json')))
    def test_schedule_requires_explicit_due_time_and_never_parses_provider_text(self):
        block=self.block();when=time.time()+300
        cfg={'capacity_resume_at':sv.datetime.fromtimestamp(when,sv.timezone.utc).isoformat()}
        self.assertFalse(sv.capacity_resume_requested(block,cfg,current=when-1))
        self.assertTrue(sv.capacity_resume_requested(block,cfg,current=when+1))
        self.assertFalse(sv.capacity_resume_requested(block,{'capacity_resume_at':'Sep 21st, 2026 1:57 PM'}))
        self.assertFalse(sv.capacity_resume_requested(block,{'capacity_resume_at':'2000-01-01T00:00:00Z'}))
    def test_deadline_watchdog_operates_while_capacity_blocked(self):
        self.block();run=sv.read(self.root/'run.json');run['deadline']='2000-01-01T00:00:00Z';sv.save(self.root/'run.json',run)
        with patch.object(sv,'review') as review,patch.object(sv,'stop_owned_jobs') as stop:
            self.assertFalse(sv.tick());review.assert_not_called();stop.assert_called_once_with('deadline')
    def test_terminal_observation_caps_conservative_hours_without_inventing_finish(self):
        job={'status':'SUCCEEDED','submitted_at':'2026-01-01T00:00:00Z','terminal_observed_at':'2026-01-01T01:00:00Z','gpus':1}
        self.assertEqual(sv.allocated_hours([job],sv.epoch('2026-01-02T00:00:00Z')),1.0)
        self.assertNotIn('ended_at',job)
    def test_migrate_old_failure_null_from_recorded_events_without_a_model_call(self):
        folder=self.root/'control/reviews'/self.state['review_id'];folder.mkdir(parents=True)
        (folder/'events.full.jsonl').write_text(json.dumps({'type':'turn.failed','error':{'message':QUOTA}})+'\n')
        sv.save(folder/'completion.json',self.state)
        with patch.object(sv,'review') as review:
            self.assertTrue(sv.tick());review.assert_not_called()
        completion=sv.read(folder/'completion.json');self.assertEqual(completion['failure_kind'],'capacity_exhausted');self.assertEqual(completion['status'],'failed');self.assertIsNone(completion['next_review_at'])
        public=sv.read(self.root/'reports/codex-capacity.json');self.assertEqual(public['status'],'waiting_for_capacity')
        event_count=len((folder/'events.full.jsonl').read_text().splitlines());sv.tick(allow_review=False)
        self.assertEqual(len((folder/'events.full.jsonl').read_text().splitlines()),event_count)

if __name__=='__main__':unittest.main()
