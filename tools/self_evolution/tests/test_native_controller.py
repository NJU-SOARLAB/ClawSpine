import argparse
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from tools.self_evolution.controller import Controller, initialize
from tools.self_evolution.conversation import send, messages, cancel
from tools.self_evolution.native_controller import KEY, ROLE
from tools.self_evolution.native_tools import run as tool
from tools.self_evolution.store import Store


class FakeTurn:
    identity = {'session_id':'native-sid'}
    def __init__(self, spec, root, handoff=True, fail=False):
        self.spec, self.root, self.handoff, self.fail = spec, root, handoff, fail
    def start(self):return self
    def poll(self):
        if self.handoff:
            store=Store(self.root)
            tool(store,argparse.Namespace(native_command='wait',turn=self.spec['turn_task_id'],task=[],reason='waiting for results',seconds=None,
                                          wait_for='operator',scope='test-fixture',needed_action='Send next fixture input'))
            store.close()
        return {'outcome':'infra_error' if self.fail else 'completed','response':'reply','session_id':'native-sid',
            **({'failure':{'code':'NATIVE_FAIL','message':'first error'}} if self.fail else {})}
    def cancel(self,reason):return {'outcome':'cancelled','failure':{'code':'CANCEL','message':reason},'session_id':'native-sid'}


class NativeControllerTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name)/'run'
        self.cfg={'id':'native-cpu', 'limits':{'max_workers':2,'max_gpus':0},
            'agent_native':{'enabled':True,'goal':'CPU proof','workspace':str(Path(__file__).resolve().parents[3])}}
        initialize(self.root,self.cfg)
    def controller(self, factory=None, **kw):
        c=Controller(self.root, execution_factory=factory or (lambda spec,*_:FakeTurn(spec,self.root)), **kw)
        self.addCleanup(c.close);return c
    def test_single_owner_resume_and_legacy_decisions_disabled(self):
        seen=[]
        c=self.controller(lambda spec,*_:(seen.append(spec) or FakeTurn(spec,self.root)))
        with patch.object(c,'plan',side_effect=AssertionError),patch.object(c,'repair',side_effect=AssertionError),patch.object(c,'selection',side_effect=AssertionError):
            c.tick();c.tick();c.tick()
        self.assertEqual(len(seen),1)
        state=c.store.meta(KEY);self.assertEqual(state['current_session_id'],'native-sid')
        send(c.store,'follow-up','one');send(c.store,'follow-up','one')
        c.tick();c.tick()
        self.assertEqual(len(seen),2);self.assertEqual(seen[1]['resume_session_id'],'native-sid')
        view=messages(c.store);self.assertEqual(view['messages'][0]['response'],'reply')
        self.assertEqual(view['controller_id'],state['controller_id'])

    def test_each_owner_turn_receives_all_benchmark_progress(self):
        c=self.controller()
        c.config.setdefault('search', {})['scopes']={'old-benchmark':{'model':'qwen'},'busy-benchmark':{'model':'qwen'}}
        for i in range(25):
            tid=c.store.enqueue('analysis',{'kind':'command','argv':['true']},scope='busy-benchmark')
            c.store.db.execute("UPDATE tasks SET state='done' WHERE id=?",(tid,))
        c.native.tick()
        task=c.store.task(c.store.meta(KEY)['active_turn_task_id'])
        spec=c.native.execution_spec(task)
        facts=json.loads((self.root/'controller-context'/(task['id']+'.json')).read_text())
        self.assertTrue(facts['task_digest_truncated'])
        rows={row['scope']:row for row in facts['benchmark_progress']['scopes']}
        self.assertEqual(set(rows),{'old-benchmark','busy-benchmark'})
        self.assertIsNone(rows['old-benchmark']['last_measurement_at'])
        self.assertFalse(rows['old-benchmark']['has_active_work'])
        self.assertIn('benchmark_progress',spec['prompt'])

    def test_configured_owner_model_is_projected_enqueued_and_resumed(self):
        from tools.self_evolution.native_controller import projection
        self.cfg['agent_native'].update(model='gpt-6-sol',reasoning_effort='max')
        (self.root/'evolution.json').write_text(json.dumps({**json.loads((self.root/'evolution.json').read_text()),
                                                       'agent_native':self.cfg['agent_native']}))
        seen=[]
        c=self.controller(lambda spec,*_:(seen.append(spec) or FakeTurn(spec,self.root)))
        expected={'profile':'krill','provider':'krill','model':'gpt-6-sol','reasoning_effort':'max'}
        self.assertEqual(projection(c.store)['execution'],expected)
        c.tick();c.tick();send(c.store,'Follow-up in the same session','configured-model');c.tick();c.tick()
        self.assertEqual(len(seen),2)
        for spec in seen:
            self.assertEqual(spec['model'],'gpt-6-sol');self.assertEqual(spec['reasoning_effort'],'max')
            self.assertEqual(spec['provider'],'krill');self.assertTrue(spec['native_controller'])
        self.assertEqual(seen[1]['resume_session_id'],'native-sid')
        for task in c.store.tasks():
            if task['kind']=='controller':self.assertEqual(task['spec']['model'],'gpt-6-sol')


    def test_route_refresh_keeps_existing_owner_job_frozen(self):
        seen=[];c=self.controller(lambda spec,*_:(seen.append(spec) or FakeTurn(spec,self.root)))
        c.tick();active=c.store.meta(KEY)['active_turn_task_id']
        self.assertEqual(c.store.task(active)['spec']['model'],'gpt-6-astra')
        c.config['agent_native'].update(model='gpt-6-sol',reasoning_effort='max')
        self.assertTrue(c.native.refresh_execution());self.assertFalse(c.native.refresh_execution())
        self.assertEqual(c.store.meta(KEY)['execution']['model'],'gpt-6-sol')
        self.assertEqual(c.store.meta(KEY)['execution']['reasoning_effort'],'max')
        self.assertEqual(c.store.task(active)['spec']['model'],'gpt-6-astra')
        self.assertEqual(seen[0]['model'],'gpt-6-astra')
        c.tick();send(c.store,'Use the new configured owner route','new-route');c.tick()
        self.assertEqual(seen[-1]['model'],'gpt-6-sol');self.assertEqual(seen[-1]['reasoning_effort'],'max')
    def test_missing_handoff_retains_cursor_backs_off_then_new_message_recovers(self):
        c=self.controller(lambda spec,*_:FakeTurn(spec,self.root,handoff=False))
        c.tick();c.tick();state=c.store.meta(KEY)
        self.assertEqual(state['status'],'recovering');self.assertEqual(state['handled_event_id'],0)
        count=len(c.store.tasks());c.tick();self.assertEqual(len(c.store.tasks()),count)
        for _ in range(2):
            state=c.store.meta(KEY);state['next_wake_at']=0;c.store.set_meta(KEY,state)
            c.tick();c.tick()
        self.assertEqual(c.store.meta(KEY)['status'],'blocked')
        count=len(c.store.tasks());c.tick();self.assertEqual(len(c.store.tasks()),count)
        send(c.store,'new evidence','recovery');c.tick()
        self.assertEqual(c.store.meta(KEY)['status'],'running')

    def test_provider_refusal_blocks_auto_retry_but_delivers_one_explicit_message(self):
        seen=[]
        issue={'code':'CODEX_POLICY_BLOCK','message':'Provider refused this request',
               'retryable':False,'requires_external_resolution':True,'provider_code':'cyber_policy'}
        class RefusedTurn(FakeTurn):
            def poll(self):
                return {'outcome':'external_blocked','failure':issue,'session_id':'refused-sid',
                        'release':{'process_group_released':True}}
        c=self.controller(lambda spec,*_:(seen.append(spec) or RefusedTurn(spec,self.root)))
        c.tick();c.tick()
        state=c.store.meta(KEY)
        self.assertEqual(state['status'],'blocked')
        self.assertEqual(state['last_error'],issue)
        self.assertIsNone(state['next_wake_at'])
        c.store.event('native_wake',reason='unrelated worker completion')
        for _ in range(3):c.tick()
        self.assertEqual(len(seen),1)
        send(c.store,'One authorized same-session continuation','after-refusal')
        c.tick();c.tick()
        self.assertEqual(len(seen),2)
        self.assertEqual(seen[1]['resume_session_id'],'refused-sid')
        self.assertIn('Provider refused this request',seen[1]['prompt'])
        self.assertEqual(c.store.db.execute("SELECT COUNT(*) FROM events WHERE type='operator_retry_requested'").fetchone()[0],1)
        c.store.event('native_wake',reason='another unrelated event')
        for _ in range(3):c.tick()
        self.assertEqual(len(seen),2)
        self.assertEqual(c.store.meta(KEY)['last_error'],issue)
        self.assertEqual(c.store.meta(KEY)['current_session_id'],'refused-sid')

    def test_resume_delivers_instructions_once_per_session_revision(self):
        seen=[]
        c=self.controller(lambda spec,*_:(seen.append(spec) or FakeTurn(spec,self.root)))
        instructions='Stable experiment instructions with detailed retained context.' * 50
        c.config['agent_native']['instructions']=instructions
        c.config['deadline']='2030-01-01T00:00:00Z'
        c.tick();c.tick()
        self.assertIn(ROLE,seen[0]['prompt']);self.assertIn(instructions,seen[0]['prompt'])
        send(c.store,'Continue from the new evidence','delta-one');c.tick();c.tick()
        self.assertEqual(seen[1]['resume_session_id'],'native-sid')
        self.assertNotIn(instructions,seen[1]['prompt']);self.assertNotIn(ROLE,seen[1]['prompt'])
        self.assertIn('Continue from the new evidence',seen[1]['prompt'])
        self.assertIn('2030-01-01T00:00:00Z',seen[1]['prompt'])
        self.assertIn('CPU proof',seen[1]['prompt'])
        self.assertIn('evolution.json',seen[1]['prompt'])
        c.config['agent_native']['instructions']=instructions+' Revised observation interface.'
        send(c.store,'Use updated configuration','delta-two');c.tick();c.tick()
        self.assertIn('Revised observation interface.',seen[2]['prompt'])
        send(c.store,'Continue again','delta-three');c.tick();c.tick()
        self.assertNotIn(instructions,seen[3]['prompt'])
        self.assertEqual(c.store.meta(KEY)['previous_session_ids'],[])

    def test_explicit_provider_retry_cannot_fall_back_into_automatic_recovery(self):
        for label, retry_result in [
            ('transport', {'outcome':'infra_error','failure':{'code':'CODEX_ERROR','message':'network disconnected','retryable':True}}),
            ('no-handoff', {'outcome':'completed','response':'No persisted work'}),
        ]:
            with self.subTest(case=label):
                root=Path(self.temp.name)/label;initialize(root,self.cfg)
                refusal={'code':'CODEX_POLICY_BLOCK','message':'Provider policy refused request',
                         'requires_external_resolution':True,'retryable':False}
                seen=[]
                class ResultTurn:
                    identity={'session_id':'original-sid'}
                    def __init__(self,result):self.result=result
                    def start(self):return self
                    def poll(self):return {**self.result,'session_id':'original-sid','release':{'process_group_released':True}}
                def factory(spec,*_):
                    seen.append(spec)
                    return ResultTurn({'outcome':'external_blocked','failure':refusal} if len(seen)==1 else retry_result)
                c=Controller(root,execution_factory=factory);self.addCleanup(c.close)
                c.tick();c.tick();send(c.store,'One explicit retry','once');c.tick();c.tick()
                self.assertEqual(len(seen),2)
                self.assertEqual(c.store.meta(KEY)['status'],'blocked')
                self.assertEqual(c.store.meta(KEY)['last_error']['provider_refusal'],refusal)
                c.store.event('native_wake',reason='unrelated notification')
                for _ in range(3):c.tick()
                self.assertEqual(len(seen),2)
    def test_cancel_reply_does_not_stop_campaign(self):
        c=self.controller();send(c.store,'hi','m');c.tick()
        self.assertEqual(cancel(c.store)['status'],'cancel_requested');c.tick()
        self.assertNotEqual(c.store.meta('status'),'stopped')
        self.assertEqual(c.store.meta(KEY)['status'],'interrupted')
        self.assertEqual(messages(c.store)['messages'][0]['status'],'error')
    def test_stopped_run_only_explicit_chat_wakes_owner(self):
        c=self.controller(conversation_only=True);c.store.stop('user');c.tick()
        self.assertEqual(len(c.store.tasks()),0)
        send(c.store,'status only','ask');c.tick();c.tick()
        self.assertEqual(messages(c.store)['messages'][0]['status'],'delivered')
        self.assertEqual(c.store.meta('status'),'stopped')
    def test_recovery_retains_session_checkpoint_and_does_not_relaunch_remote(self):
        c=self.controller();send(c.store,'persist over restart','recover-message');c.tick();task=next(t for t in c.store.tasks() if t['kind']=='controller')
        attempt=c.store.root/'attempts'/f"{task['id']}-1";attempt.mkdir(parents=True,exist_ok=True)
        (attempt/'usage-checkpoint.json').write_text(json.dumps({'source':'turn','provider':'krill','model':'gpt-6-astra','usage':{},'session_id':'saved-sid'}))
        c.running.clear();c.close();self._cleanups.pop()
        again=self.controller();again.recover()
        self.assertEqual(again.store.meta(KEY)['current_session_id'],'saved-sid')
        self.assertEqual(again.store.meta(KEY)['status'],'blocked')
        self.assertEqual(again.store.meta(KEY)['last_error']['code'],'NATIVE_OWNER_RELEASE_UNCONFIRMED')
        send(again.store,'new message cannot authorize two owners','keep-single')
        before=len(again.store.tasks());again.tick()
        self.assertEqual(len(again.store.tasks()),before)
    def test_real_cli_process_dispatches_worker_then_resumes_on_result(self):
        fake=Path(self.temp.name)/'codex'
        source=Path(__file__).resolve().parents[3]
        fake.write_text('#!'+sys.executable+'\n'+'''import json,os,subprocess,sys
from pathlib import Path
root=Path(os.environ['SELF_EVOLUTION_ROOT']);turn=os.environ['SELF_EVOLUTION_TURN_ID']
prompt=sys.stdin.read()
cmd=[sys.executable,'-m','tools.self_evolution','--root',str(root)]
if 'resume' not in sys.argv:
    spec=root/'cpu.json'
    spec.write_text(json.dumps({'kind':'command','argv':[sys.executable,'-c',"import json,os;open(os.environ['SELF_EVOLUTION_RESULT_FILE'],'w').write(json.dumps({'outcome':'completed','artifacts':{'proof':'cpu executed'}}))"],'gpus':0}))
    subprocess.run(cmd+['enqueue','--kind','development','--spec',str(spec),'--key','cpu-proof'],check=True,stdout=subprocess.DEVNULL)
    subprocess.run(cmd+['native-tools','wait','--turn',turn,'--reason','CPU task completion'],check=True,stdout=subprocess.DEVNULL)
else:
    subprocess.run(cmd+['native-tools','complete','--turn',turn,'--reason','CPU result observed'],check=True,stdout=subprocess.DEVNULL)
Path(sys.argv[sys.argv.index('--output-last-message')+1]).write_text('CPU dispatched' if 'resume' not in sys.argv else 'CPU result observed')
print(json.dumps({'type':'thread.started','thread_id':'real-sid'}))
print(json.dumps({'type':'turn.completed','usage':{'input_tokens':10,'output_tokens':3}}))
''');fake.chmod(0o700)
        config=json.loads((self.root/'evolution.json').read_text());config['agent_native']['codex_binary']=str(fake)
        (self.root/'evolution.json').write_text(json.dumps(config))
        from tools.self_evolution.controller import execution_factory
        c=self.controller(execution_factory)
        end=time.time()+10
        while time.time()<end:
            c.tick()
            if c.store.meta(KEY)['status']=='complete':break
            time.sleep(.025)
        self.assertEqual(c.store.meta(KEY)['status'],'complete')
        turns=[t for t in c.store.tasks() if t['kind']=='controller'];self.assertEqual(len(turns),2)
        workers=[t for t in c.store.tasks() if t['kind']=='development'];self.assertEqual(len(workers),1)
        self.assertEqual(workers[0]['result']['artifacts']['proof'],'cpu executed')
        self.assertEqual(c.store.meta(KEY)['current_session_id'],'real-sid')
        c.tick();self.assertEqual(len(c.store.tasks()),3)
    def test_memory_projection_is_cached_and_failure_does_not_break_dashboard(self):
        from tools.self_evolution.project import snapshot, _MEMORY_STATUS_CACHE
        _MEMORY_STATUS_CACHE.clear()
        c=self.controller();c.config['memory']={'config_file':str(self.root/'missing-memory.json')}
        failed=snapshot(c.store,c.config)
        self.assertFalse(failed['memory']['service']['available'])
        self.assertIn('tasks',failed)
        _MEMORY_STATUS_CACHE.clear()
        memory_config=self.root/'memory.json';memory_config.write_text('{"state_dir":"/unused"}')
        c.config['memory']={'config_file':str(memory_config)}
        with patch('tools.self_evolution.memory_accounting.status_snapshot',return_value={'backend':'hindsight','service':{'available':True}}) as status:
            one=snapshot(c.store,c.config);two=snapshot(c.store,c.config)
            self.assertEqual(status.call_count,1);self.assertEqual(one['snapshot_id'],two['snapshot_id'])
            self.assertTrue(one['memory']['service']['available'])
        _MEMORY_STATUS_CACHE.clear()

    def test_dashboard_regression_transition_notifies_once(self):
        c=self.controller();c.tick();c.tick()
        directory=self.root/'reports/dashboard-health';directory.mkdir()
        evidence=directory/'api.json'
        incident={'id':'regression-1','fingerprint':'hash','status':'open','failures':[{'id':'chat','reason':'offline'}]}
        evidence.write_text(json.dumps({'incident':incident}))
        c.native.dashboard_events();c.native.dashboard_events()
        events=list(c.store.db.execute("SELECT detail FROM events WHERE type='dashboard_incident'"))
        self.assertEqual(len(events),1)
        incident['status']='resolved';evidence.write_text(json.dumps({'incident':incident}))
        c.native.dashboard_events()
        self.assertEqual(c.store.db.execute("SELECT COUNT(*) FROM events WHERE type='dashboard_incident'").fetchone()[0],2)

    def test_routine_integrity_does_not_wake_waiting_or_complete_owner(self):
        c=self.controller();c.tick();c.tick()
        before=len([t for t in c.store.tasks() if t['kind']=='controller'])
        tid=c.store.enqueue('integrity', {'kind':'command','argv':['true'],'gpus':0})
        task=c.store.claim('manual',c.config['limits'])
        c.store.finish(tid,task['attempt_id'],{'outcome':'completed'})
        c.tick()
        self.assertEqual(len([t for t in c.store.tasks() if t['kind']=='controller']),before)
        state=c.store.meta(KEY);state['wait']={'mode':'wait','task_ids':[tid]};c.store.set_meta(KEY,state)
        c.tick()
        self.assertEqual(len([t for t in c.store.tasks() if t['kind']=='controller']),before+1)

    def test_deployment_waits_until_owner_releases_turn(self):
        c=self.controller();c.tick()
        tid=c.store.enqueue('deployment',{'kind':'command','native_deployment':True,'argv':['true'],'require_result':False},max_attempts=1)
        self.assertIsNone(c.store.claim('other',c.config['limits']))
        c.tick()
        self.assertIn(c.store.task(tid)['state'],{'running','done'})


if __name__=='__main__':unittest.main()
