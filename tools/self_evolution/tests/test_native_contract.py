"""CPU contract checks include the installed DSH, never a fake register service."""
import json
from pathlib import Path
import tempfile
import time
import sys
import unittest
from unittest.mock import patch

from tools.self_evolution.controller import Controller, initialize
from tools.self_evolution.native_contract import PreparationError, prepare_candidate, startup_failure
from tools.self_evolution.scheduler import MdAkExecution
from tools.self_evolution.store import utc
from tools.self_evolution.worker import Execution

ROOT = Path(__file__).resolve().parents[3]


class NativeContractTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.source = self.root / 'candidate'; self.source.mkdir()
        (self.source / 'prompt.md').write_text('An unchanged navigation hypothesis')

    def plugin(self, schema):
        (self.source / 'candidate.json').write_text(json.dumps({'plugins': [
            {'id': 'fixture', 'entry': 'plugin.mjs', 'tools': ['fixture']}]}))
        (self.source / 'plugin.mjs').write_text('export function apply(ctx) { ctx.tools.register({name:"fixture",'
            'description:"fixture",parameters:{type:"object",properties:{}},'
            'output:{schema:' + json.dumps(schema) + ',render: v => String(v)},'
            'execute: async () => {throw Error("Must never execute during registration");}}); }')

    def controller(self):
        run = self.root / 'run'
        initialize(run, {'id': 'contract', 'deadline': utc(time.time()+90),
            'limits': {'max_workers': 2, 'max_gpus': 1}, 'repair': {'enabled': True, 'max_per_scope': 2},
            'search': {'enabled': False, 'scopes': {'r': {'model':'q', 'runtime_source':str(self.source),
                'runtime_revision': 'v1', 'candidate_preparation': {'dependency_root': str(ROOT)},
                'episodes':[{'episode_id':'one'}], 'executor':{'argv':['true'],'gpus':0}}}}})
        c = Controller(run); self.addCleanup(c.close)
        c.store.add_candidate('parent', self.source, scope='r')
        return c

    def test_real_dsh_rejects_nullable_array_and_accepts_oneof_without_executing(self):
        self.plugin({'type': ['string', 'null']})
        with self.assertRaises(PreparationError) as failure:
            prepare_candidate(self.source, self.root / 'bad', dependency_root=ROOT)
        self.assertEqual(failure.exception.failure['code'], 'CANDIDATE_PLUGIN_CONTRACT')
        self.assertIn('single type string', failure.exception.failure['message'])
        self.plugin({'oneOf':[{'type':'string'},{'type':'null'}]})
        receipt = prepare_candidate(self.source, self.root / 'good', dependency_root=ROOT)
        self.assertEqual(receipt['status'], 'passed')
        self.assertEqual(receipt['runtime']['version'], '0.1.5-rc.2')
        self.assertEqual(receipt['tools'], ['fixture'])
        self.assertEqual(receipt['model_calls'], 0); self.assertEqual(receipt['gpu_submissions'], 0)

    def test_invalid_candidate_consumes_one_attempt_and_never_calls_execution_factory(self):
        self.plugin({'type':['integer','null']})
        c = self.controller(); c.config['repair']['enabled'] = False
        tid = c.store.enqueue('smoke', {'argv':['true'], 'gpus':1,'timeout_seconds':1}, candidate_id='parent', scope='r', max_attempts=2)
        with patch.object(c, 'factory', side_effect=AssertionError('GPU dispatch forbidden')) as factory:
            c.tick(); c.tick()
        factory.assert_not_called()
        task = c.store.task(tid)
        self.assertEqual(task['attempts'],1); self.assertEqual(task['state'],'unavailable')
        self.assertEqual(task['failure']['code'],'CANDIDATE_PLUGIN_CONTRACT')
        self.assertTrue(task['result']['release']['execution_not_started'])
        self.assertTrue(Path(task['result']['artifacts']['candidate_preparation']).is_file())

    def test_native_error_survives_failed_scheduler_and_first_error_is_preserved(self):
        logs = self.root / 'native-evidence'; logs.mkdir()
        (logs/'process-2.private.log').write_text('private goal must not be exported\nJsonSchemaError: unsupported JSON schema: type must be a single type string\n')
        issue = startup_failure(logs)
        self.assertNotIn('private goal',json.dumps(issue))
        path = self.root/'result.json'; path.write_text(json.dumps({'outcome':'infra_error','failure':issue,'first_error':issue}))
        scheduler = MdAkExecution({'result_path':str(path)},self.root)
        scheduler.state={'state':'FAILED','job_id':123}
        result=scheduler._collect()
        self.assertEqual(result['failure'],issue);self.assertEqual(result['first_error'],issue)
        self.assertFalse(result['failure']['retryable'])
        first={'code':'EARLIER_IO','message':'earlier failure'};scheduler.first_error=first
        self.assertEqual(scheduler._collect()['first_error'],first)

    def test_nonzero_native_driver_preserves_structured_failure(self):
        issue={'code':'CANDIDATE_PLUGIN_CONTRACT','message':'invalid schema','retryable':False}
        command='import json,os,sys;open(os.environ["SELF_EVOLUTION_RESULT_FILE"],"w").write(json.dumps('+repr({'outcome':'infra_error','failure':issue})+'));sys.exit(1)'
        execution=Execution({'argv':[sys.executable,'-c',command],'timeout_seconds':3},self.root/'driver').start()
        while (result:=execution.poll()) is None:time.sleep(.01)
        self.assertEqual(result['failure'],issue);self.assertEqual(result['first_error'],issue)

    def test_distinct_contract_repair_survives_cancelled_and_completed_scope_history(self):
        c=self.controller()
        for state in ['cancelled','done']:
            tid=c.enqueue('repair',{'argv':['true'],'artifact_target':'runtime'},scope='r')
            with c.store.transaction():c.store.db.execute('UPDATE tasks SET state=? WHERE id=?',(state,tid))
        tid=c.store.enqueue('smoke',{'argv':['true']},candidate_id='parent',scope='r')
        issue={'code':'SCHEDULER_FAILED','message':'FAILED','retryable':True}
        with c.store.transaction():c.store.db.execute("UPDATE tasks SET state='unavailable',attempts=2,failure=? WHERE id=?",(json.dumps(issue),tid))
        logs=c.root/'attempts'/f'{tid}-2'/'native-evidence';logs.mkdir(parents=True)
        (logs/'process-2.private.log').write_text('JsonSchemaError: unsupported JSON schema: type must be a single type string')
        self.assertEqual(c.repair(),1);self.assertEqual(c.repair(),0)
        repairs=[t for t in c.store.tasks() if t['spec'].get('artifact_target')=='candidate']
        self.assertEqual(len(repairs),1);self.assertEqual(repairs[0]['max_attempts'],1)
        self.assertEqual(c.store.task(tid)['failure'],issue)
        self.assertFalse(c.apply_runtime_repairs())
        # A new runtime version is a distinct incident, not an exhausted scope budget.
        c.config['search']['scopes']['r']['runtime_revision']='v2'
        self.assertEqual(c.repair(),1)

    def test_stale_stop_requires_current_owned_work_and_emits_one_recovery_event(self):
        c=self.controller();handoff={'state':'stopped','reason':'operator_stop','release_pending':[]}
        with c.store.transaction():c.store.set_meta('phase_handoff',handoff)
        self.assertFalse(c.recover_phase_handoff())
        tid=c.store.enqueue('smoke',{'argv':['true'],'timeout_seconds':1})
        task=c.store.claim(c.owner,c.config['limits'],c.deadline)
        c.running[tid]=(task,None)
        self.assertTrue(c.recover_phase_handoff());self.assertFalse(c.recover_phase_handoff())
        self.assertIsNone(c.store.meta('phase_handoff'))
        self.assertEqual(c.store.db.execute("SELECT count(*) FROM events WHERE type='phase_handoff_recovered'").fetchone()[0],1)
        c.running.clear()

    def test_retired_or_superseded_failures_do_not_create_new_repairs(self):
        c=self.controller()
        tid=c.store.enqueue('smoke',{'argv':['true']},candidate_id='parent',scope='r')
        with c.store.transaction():
            c.store.db.execute("UPDATE tasks SET state='unavailable',failure=? WHERE id=?",
                               (json.dumps({'code':'CANDIDATE_PLUGIN_CONTRACT','message':'bad schema'}),tid))
            c.store.set_meta('superseded_tasks',[tid])
        self.assertEqual(c.repair(),0)
        with c.store.transaction():
            c.store.set_meta('superseded_tasks',[])
            c.store.db.execute("UPDATE candidates SET status='retired' WHERE id='parent'")
        self.assertEqual(c.repair(),0)
