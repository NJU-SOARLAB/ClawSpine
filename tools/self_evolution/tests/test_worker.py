"""Local process integration tests; never call models, clouds or GPUs."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from self_evolution.worker import Execution, run_batch


SUCCESS = {"outcome": "completed", "evaluations": [{"success": False}], "usage": [],
           "artifacts": {}, "release": {"simulator_released": True}}
WRITE_RESULT = "import os,json;open(os.environ['SELF_EVOLUTION_RESULT_FILE'],'w').write(" + repr(json.dumps(SUCCESS)) + ")"


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def execution(self, code, **extra):
        return Execution({"kind": "evaluate", "argv": [sys.executable, "-c", code], **extra},
                         self.root / "attempt").start()

    def wait(self, execution):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            result = execution.poll()
            if result is not None:
                return result
            time.sleep(0.01)
        execution.cancel("test_deadline")
        self.fail("worker did not finish")

    def test_side_cumulative_usage_subtracts_inherited_parent_once(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as directory:
            execution=Execution({'kind':'codex','read_only_side':True,'_side_usage_baseline':{'input_tokens':100000,'cached_input_tokens':80000,'output_tokens':1000}},Path(directory))
            event={'type':'turn.completed','usage':{'input_tokens':101000,'cached_input_tokens':80500,'output_tokens':1100}}
            execution._line(json.dumps(event),'stdout',True)
            execution._line(json.dumps(event),'stdout',True)
            self.assertEqual(execution._usage,{'input_tokens':1000,'cached_input_tokens':500,'output_tokens':100})
            self.assertEqual(execution._usage_source,'side_delta')

    def test_structured_success_is_not_navigation_success(self):
        execution = self.execution(WRITE_RESULT)
        identity = execution.identity
        result = self.wait(execution)
        self.assertEqual(result["outcome"], "completed")
        self.assertFalse(result["evaluations"][0]["success"])
        self.assertEqual(result["process"]["exitcode"], 0)
        self.assertEqual(result["process"]["pid"], identity["pid"])
        self.assertIsInstance(identity["start_ticks"], int)
        self.assertTrue(result["release"]["process_group_released"])
        self.assertTrue(result["release"]["child"]["simulator_released"])
        self.assertFalse(execution.socket_root.exists())
        self.assertEqual(execution.poll(), result)

    def test_cli_delivers_external_block_without_generic_process_exit(self):
        issue={"outcome":"external_blocked","failure":{"code":"GPU_RENDERER_UNUSABLE","message":"Inspect allocated renderer","action":"Infra inspect GPU instance"},"release":{}}
        code="import os,json;open(os.environ['SELF_EVOLUTION_RESULT_FILE'],'w').write("+repr(json.dumps(issue))+")"
        spec=self.root/'nested.json';spec.write_text(json.dumps({'argv':[sys.executable,'-c',code]}))
        execution=Execution({'cwd':str(Path(__file__).resolve().parents[3]),'argv':[sys.executable,'-m','tools.self_evolution.worker','run',str(spec),'--workdir','{episode_dir}/inner']},self.root/'outer').start()
        result=self.wait(execution)
        self.assertEqual(result['outcome'],'external_blocked');self.assertEqual(result['failure']['code'],'GPU_RENDERER_UNUSABLE');self.assertEqual(result['process']['exitcode'],0)

    def test_zero_without_result_is_infra_failure(self):
        result = self.wait(self.execution("print('looks good')", require_result=False))
        self.assertEqual(result["outcome"], "infra_error")
        self.assertEqual(result["failure"]["code"], "MISSING_RESULT")

    def test_first_error_is_retained_when_tail_rotates(self):
        result = self.wait(self.execution(
            "import sys;sys.stderr.write('ERROR: original sensor read failed\\n');"
            "sys.stderr.write('later filler\\n'*10000);sys.exit(17)", log_tail_bytes=1024))
        self.assertEqual(result["process"]["exitcode"], 17)
        self.assertIn("original sensor", result["first_error"]["message"])
        self.assertNotIn("original sensor", result["process"]["stderr_tail"])
        self.assertLessEqual(len(result["process"]["stderr_tail"].encode()), 1024)
        self.assertGreater(result["process"]["stderr_bytes"], 100000)

    def test_failed_start_becomes_terminal_fact(self):
        execution = Execution({"argv": ["/does/not/exist"]}, self.root).start()
        result = execution.poll()
        self.assertEqual(result["failure"]["code"], "PROCESS_START_FAILED")
        self.assertFalse(execution.socket_root.exists())

    def test_timeout_stops_process_group(self):
        code = ("import subprocess,sys,time,pathlib;"
                "p=subprocess.Popen([sys.executable,'-c','import time;time.sleep(30)']);"
                "pathlib.Path('child.pid').write_text(str(p.pid));time.sleep(30)")
        execution = self.execution(code, timeout_seconds=0.15)
        result = self.wait(execution)
        self.assertEqual(result["failure"]["code"], "PROCESS_TIMEOUT")
        self.assertIsNotNone(result["process"]["signal"])
        child_pid = int((execution.episode_dir / "child.pid").read_text())
        proc_stat = Path(f"/proc/{child_pid}/stat")
        # A reparented zombie is terminated, although its new parent may not reap it yet.
        self.assertTrue(not proc_stat.exists() or proc_stat.read_text().split(")", 1)[1].split()[0] == "Z")
        self.assertTrue(result["release"]["process_group_released"])

    def test_codex_default_has_no_total_runtime_deadline_or_inherited_env_cap(self):
        code = ("import os,json;json.dump({'outcome':'completed','artifacts':"
                "{'deadline':os.environ.get('SELF_EVOLUTION_DEADLINE_EPOCH')}},"
                "open(os.environ['SELF_EVOLUTION_RESULT_FILE'],'w'))")
        with patch.dict(os.environ, {'SELF_EVOLUTION_DEADLINE_EPOCH': '123'}):
            with patch.object(Execution, '_command', return_value=[sys.executable, '-c', code]):
                execution = Execution({'kind': 'codex'}, self.root / 'unlimited')
                execution._prompt = 'local fixture'
                execution.start()
        self.assertIsNone(execution.deadline_mono)
        result = self.wait(execution)
        self.assertEqual(result['outcome'], 'completed')
        self.assertIsNone(result['artifacts']['deadline'])

    def test_explicit_codex_operation_timeout_remains_enforced(self):
        with patch.object(Execution, '_command', return_value=[sys.executable, '-c', 'import time;time.sleep(30)']):
            execution = Execution({'kind': 'codex', 'timeout_seconds': .1}, self.root / 'bounded')
            execution._prompt = 'local fixture'
            execution.start()
        result = self.wait(execution)
        self.assertEqual(result['failure']['code'], 'PROCESS_TIMEOUT')

    def test_expired_global_deadline_never_starts(self):
        execution = Execution({"argv": [sys.executable, "-c", WRITE_RESULT]}, self.root,
                              deadline_epoch=time.time() - 1).start()
        self.assertEqual(execution.poll()["failure"]["code"], "DEADLINE_EXCEEDED")
        self.assertIsNone(execution.process)

    def test_global_deadline_shortens_timeout(self):
        execution = Execution({"argv": [sys.executable, "-c", "import time;time.sleep(30)"],
                               "timeout_seconds": 30}, self.root,
                              deadline_epoch=time.time() + 0.1).start()
        result = self.wait(execution)
        self.assertEqual(result["failure"]["code"], "PROCESS_TIMEOUT")
        self.assertLess(result["process"]["elapsed_seconds"], 2)

    def test_explicit_cancel_and_private_episode(self):
        one = self.execution("import time;time.sleep(30)")
        two = self.execution(WRITE_RESULT)
        self.assertNotEqual(one.episode_dir, two.episode_dir)
        self.assertNotEqual(one.socket_root, two.socket_root)
        self.assertLess(len(str(one.socket_root / "body.sock").encode()), 104)
        self.assertEqual(one.cancel("user_stop")["failure"]["code"], "PROCESS_CANCELLED")
        self.assertEqual(self.wait(two)["outcome"], "completed")

    def test_secrets_are_redacted_and_literal_env_rejected(self):
        with patch.dict(os.environ, {"EXAMPLE_API_KEY": "sk-" + "private-secret-long-value"}):
            execution = self.execution("import os,sys;sys.stderr.write('ERROR '+os.environ['API_KEY']);" + WRITE_RESULT,
                                       env_from={"API_KEY": "EXAMPLE_API_KEY"})
            result = self.wait(execution)
        self.assertNotIn("sk-" + "private-secret-long-value", json.dumps(result))
        self.assertIn("[REDACTED]", result["process"]["stderr_tail"])
        bad = self.execution(WRITE_RESULT, env={"API_KEY": "bad"})
        self.assertEqual(bad.poll()["failure"]["code"], "PROCESS_START_FAILED")

    def test_invalid_and_escaping_result(self):
        invalid = self.execution("import os;open(os.environ['SELF_EVOLUTION_RESULT_FILE'],'w').write('{}')")
        self.assertEqual(self.wait(invalid)["failure"]["code"], "INVALID_RESULT")
        escaping = self.execution(WRITE_RESULT, result_file="../../unsafe.json")
        self.assertEqual(escaping.poll()["failure"]["code"], "PROCESS_START_FAILED")

    def test_codex_routes_compact_telemetry_not_reasoning(self):
        fake = self.root / "fake-codex"
        events = [
            {"type": "thread.started", "thread_id": "real-work-item-sid"},
            {"type": "item.completed", "item": {"type": "reasoning", "text": "PRIVATE REASONING"}},
            {"type": "turn.completed", "usage": {"input_tokens": 20, "cached_input_tokens": 10, "output_tokens": 3}},
            {"type": "turn.completed", "usage": {"input_tokens": 30, "cached_input_tokens": 15, "output_tokens": 5}},
        ]
        fake.write_text("#!" + sys.executable + "\nimport sys,os,json\nsys.stdin.read()\n" +
                        "assert sys.argv[1:4]==['exec','-p','krill']\n" +
                        "assert 'gpt-6-astra' in sys.argv\n" +
                        "assert 'model_reasoning_effort=\"high\"' in sys.argv\n" +
                        "\n".join("print(" + repr(json.dumps(event)) + ")" for event in events) + "\n" + WRITE_RESULT)
        fake.chmod(0o700)
        execution = Execution({"kind": "codex", "prompt": "Bounded test", "codex_binary": str(fake),
                               "cwd": str(self.root)}, self.root / "codex-attempt").start()
        result = self.wait(execution)
        self.assertEqual(result["outcome"], "completed")
        self.assertEqual(result["session_id"], "real-work-item-sid")
        self.assertEqual(result["usage"][0]["input_tokens"], 50)
        self.assertEqual(result["usage"][0]["output_tokens"], 8)
        self.assertNotIn("PRIVATE REASONING", json.dumps(result))
        self.assertEqual(result["process"]["stdout_tail"], "")
        self.assertGreater(result["process"]["stdout_bytes"], 0)

    def test_native_research_is_new_session_astra_low_with_structured_result(self):
        fake=self.root/'fake-research-codex'
        fake.write_text('#!'+sys.executable+'\n'+'''
import json,os,sys
from pathlib import Path
prompt=sys.stdin.read()
assert sys.argv[1:4]==['exec','-p','research-fixture']
assert sys.argv[sys.argv.index('-m')+1]=='gpt-6-astra'
assert 'model_reasoning_effort="low"' in sys.argv
assert 'sandbox_workspace_write.network_access=true' in sys.argv
assert any(x.startswith('sandbox_workspace_write.writable_roots=') and json.loads(x.split('=',1)[1])==['/tmp/research-memory-fixture'] for x in sys.argv)
assert 'resume' not in sys.argv and 'old-owner-sid' not in sys.argv
assert 'SELF_EVOLUTION_ROOT' not in os.environ and 'SELF_EVOLUTION_TURN_ID' not in os.environ
assert 'CODEX_THREAD_ID' not in os.environ
assert 'final response, a JSON object only' in prompt
assert 'top-level research_review object' in prompt
assert 'candidate.artifact' not in prompt and 'proposal also requires' not in prompt
Path(sys.argv[sys.argv.index('--output-last-message')+1]).write_text(json.dumps({
    'outcome':'completed','research':{'summary':'Fixture global proposal'},'artifacts':{'plan':'fixture-plan'}}))
print(json.dumps({'type':'thread.started','thread_id':'fresh-research-sid'}))
print(json.dumps({'type':'turn.completed','usage':{'input_tokens':12,'output_tokens':3}}))
''');fake.chmod(0o700)
        with patch.dict(os.environ,{'SELF_EVOLUTION_ROOT':'owner-root','SELF_EVOLUTION_TURN_ID':'owner-turn',
                                    'CODEX_THREAD_ID':'old-owner-sid'}):
            execution=Execution({'kind':'codex','native_research':True,'category':'statistics',
                'model':'gpt-6-astra','provider':'research-provider','profile':'research-fixture','reasoning_effort':'low',
                'prompt':'Read supplied global facts and propose the next experiment',
                'research_memory_write_roots':['/tmp/research-memory-fixture'],
                'resume_session_id':'old-owner-sid','codex_binary':str(fake),'cwd':str(self.root)},
                self.root/'research-attempt').start()
        result=self.wait(execution)
        self.assertEqual(result['outcome'],'completed',result)
        self.assertEqual(result['research']['summary'],'Fixture global proposal')
        self.assertEqual(result['session_id'],'fresh-research-sid')
        for binding in (result['process'],result['execution_model']):
            self.assertEqual(binding['model'],'gpt-6-astra');self.assertEqual(binding['provider'],'research-provider')
            self.assertEqual(binding['reasoning_effort'],'low')
        self.assertEqual(result['usage'][0]['provider'],'research-provider')
        self.assertEqual(result['usage'][0]['model'],'gpt-6-astra')

    def test_research_kind_does_not_register_a_candidate(self):
        from self_evolution.store import Store
        store=Store(self.root/'research-store');self.addCleanup(store.close)
        tid=store.enqueue('research',{'kind':'command','argv':['true'],'gpus':0},max_attempts=1)
        task=store.claim('fixture',{'max_workers':1,'max_gpus':0})
        result={'outcome':'completed','research':{'summary':'Evidence-based plan'},
                'candidate':{'artifact':str(self.root),'proposal':'A proposal is not an accepted candidate'}}
        store.finish(tid,task['attempt_id'],result)
        self.assertEqual(store.task(tid)['state'],'done');self.assertEqual(store.candidates(),[])

    def test_research_cannot_reuse_owner_or_conversation_result_mode(self):
        for flag in ('conversation','native_controller','read_only_side'):
            spec={'kind':'codex','native_research':True,'prompt':'Research fixture',flag:True}
            with self.subTest(flag=flag),self.assertRaisesRegex(ValueError,'independent structured-result'):
                Execution(spec,self.root/flag)._command()

    def test_explicit_search_setting_overrides_live_provider_profile(self):
        for mode in ({'native_research':True},{'native_controller':True}):
            for enabled in (True,False):
                spec={'kind':'codex','prompt':'Fixture','profile':'krill','web_search':enabled,**mode}
                ex=Execution(spec,self.root/'search-setting');ex._result_file=self.root/'answer.json'
                args=ex._command()
                with self.subTest(mode=mode,enabled=enabled):
                    self.assertIn('web_search="'+('live' if enabled else 'disabled')+'"',args)

    def test_research_memory_write_roots_are_explicit_absolute_paths(self):
        for roots in ('/tmp/memory',['relative'],[None]):
            spec={'kind':'codex','native_research':True,'prompt':'Research fixture','research_memory_write_roots':roots}
            ex=Execution(spec,self.root/'invalid-roots');ex._result_file=self.root/'answer.json'
            with self.subTest(roots=roots),self.assertRaisesRegex(ValueError,'absolute directory paths'):
                ex._command()
        ordinary=Execution({'kind':'codex','prompt':'Ordinary fixture','research_memory_write_roots':['/tmp/memory']},self.root/'ordinary-roots')
        ordinary._result_file=self.root/'ordinary.json'
        self.assertFalse(any('sandbox_workspace_write.' in x for x in ordinary._command()))

    def test_native_owner_sol_max_reaches_process_and_binding_without_changing_other_routes(self):
        fake=self.root/'fake-owner-codex'
        fake.write_text('#!'+sys.executable+'\n'+'''
import json,os,sys
from pathlib import Path
sys.stdin.read()
assert sys.argv[1:5]==['-p','krill','exec','resume']
assert sys.argv[sys.argv.index('-m')+1]=='gpt-6-sol'
assert 'model_reasoning_effort="max"' in sys.argv
assert sys.argv[-2]=='existing-owner-sid'
assert os.environ['SELF_EVOLUTION_TURN_ID']=='owner-turn'
Path(sys.argv[sys.argv.index('--output-last-message')+1]).write_text('Configured owner completed')
print(json.dumps({'type':'thread.started','thread_id':'existing-owner-sid'}))
print(json.dumps({'type':'turn.completed','usage':{'input_tokens':4,'output_tokens':2}}))
''');fake.chmod(0o700)
        execution=Execution({'kind':'codex','native_controller':True,'model':'gpt-6-sol',
            'provider':'krill','profile':'krill','reasoning_effort':'max','prompt':'Local owner fixture',
            'resume_session_id':'existing-owner-sid','run_root':str(self.root),'turn_task_id':'owner-turn',
            'codex_binary':str(fake),'cwd':str(self.root)},self.root/'owner-attempt').start()
        result=self.wait(execution)
        self.assertEqual(result['outcome'],'completed',result)
        self.assertEqual(result['response'],'Configured owner completed')
        for binding in [result['process'],result['execution_model']]:
            self.assertEqual(binding['model'],'gpt-6-sol');self.assertEqual(binding['reasoning_effort'],'max')
            self.assertEqual(binding['provider'],'krill')
        self.assertEqual(result['usage'][0]['model'],'gpt-6-sol')
        ordinary=Execution({'kind':'codex','model':'gpt-6-sol','prompt':'Ordinary engineering'},self.root/'ordinary')
        ordinary._result_file=self.root/'unused.json'
        argv=ordinary._command()
        self.assertEqual(argv[argv.index('-m')+1],'gpt-6-sol')
        self.assertIn('model_reasoning_effort="high"',argv)

    def test_tree_implementation_uses_configured_model_instead_of_category_default(self):
        execution=Execution({'kind':'codex','tree_proposal_id':'p-fixture','model':'gpt-6-sol',
            'provider':'krill','profile':'krill','reasoning_effort':'high','prompt':'Implement a fixture'},self.root/'tree-worker')
        execution._result_file=self.root/'tree-result.json'
        argv=execution._command()
        self.assertEqual(argv[argv.index('-m')+1],'gpt-6-sol')
        self.assertEqual(execution._model,'gpt-6-sol')
        execution.spec['model']=''
        with self.assertRaises(ValueError):execution._command()

    def test_native_owner_invalid_explicit_model_never_falls_back(self):
        execution=Execution({'kind':'codex','native_controller':True,'model':'',
            'run_root':str(self.root),'turn_task_id':'owner-turn','prompt':'Local fixture'},self.root/'bad-owner').start()
        result=execution.poll()
        self.assertEqual(result['failure']['code'],'PROCESS_START_FAILED')
        self.assertIn('nonempty',result['failure']['message'])
        self.assertIsNone(execution.process)

    def codex_events(self, events, *, completed=False):
        fake = self.root / 'fake-terminal-codex'
        fake.write_text('#!' + sys.executable + '\nimport sys,time\nsys.stdin.read()\n' +
            "sys.stderr.write('ERROR model catalog response missing models field\\n');sys.stderr.flush();time.sleep(.05)\n" +
            '\n'.join('print(' + repr(json.dumps(event)) + ',flush=True)' for event in events) + '\n' +
            (WRITE_RESULT if completed else 'sys.exit(1)'))
        fake.chmod(0o700)
        return self.wait(Execution({'kind': 'codex', 'prompt': 'Local test fixture',
            'codex_binary': str(fake), 'cwd': str(self.root)}, self.root / 'codex-error').start())

    def test_provider_refusal_is_terminal_even_after_startup_warning_and_generic_failure(self):
        result = self.codex_events([
            {'type': 'thread.started', 'thread_id': 'refused-sid'},
            {'type': 'error', 'error': {'message': 'Provider refused request ' + 'sk-' + 'private-test-value',
                                      'codex_error_info': 'cyber_policy'}},
            {'type': 'turn.failed', 'error': {'message': 'Turn failed'}},
        ])
        self.assertEqual(result['outcome'], 'external_blocked')
        self.assertEqual(result['first_error']['code'], 'STDERR_ERROR')
        self.assertEqual(result['failure']['code'], 'CODEX_POLICY_BLOCK')
        self.assertEqual(result['failure']['provider_code'], 'cyber_policy')
        self.assertFalse(result['failure']['retryable'])
        self.assertTrue(result['failure']['requires_external_resolution'])
        self.assertEqual(result['terminal_error'], result['failure'])
        self.assertNotIn('sk-' + 'private-test-value', json.dumps(result))
        self.assertEqual(result['process']['stdout_tail'], '')

    def test_terminal_provider_error_is_not_hidden_by_process_exit(self):
        result = self.codex_events([{'type': 'turn.failed', 'error': {'message': 'upstream disconnected'}}])
        self.assertEqual(result['failure']['code'], 'CODEX_ERROR')
        self.assertEqual(result['failure']['message'], 'upstream disconnected')
        self.assertTrue(result['failure']['retryable'])
        self.assertEqual(result['terminal_error']['event_type'], 'turn.failed')

    def test_recovered_stream_error_does_not_fail_completed_turn(self):
        result = self.codex_events([
            {'type': 'error', 'message': 'temporary network failure'},
            {'type': 'turn.completed', 'usage': {'input_tokens': 10}},
        ], completed=True)
        self.assertEqual(result['outcome'], 'completed')
        self.assertIsNone(result['failure'])
        self.assertIsNone(result['terminal_error'])
        self.assertEqual(result['first_error']['code'], 'STDERR_ERROR')

    def test_cumulative_usage_is_delta_not_repeated_totals(self):
        execution = Execution({"kind": "codex"}, self.root)
        for count in (100, 140, 140, 175):
            execution._line(json.dumps({"type": "token_count", "total_token_usage": {"input_tokens": count}}),
                            "stdout", True)
        self.assertEqual(execution._usage["input_tokens"], 175)

    def test_observed_usage_never_cancels_a_completed_model_turn(self):
        execution = self.execution("import time;time.sleep(30)", token_budget=20)
        execution._line(json.dumps({"type": "turn.completed", "usage": {"input_tokens": 25}}), "stdout", True)
        self.assertIsNone(execution.poll())
        self.assertEqual(execution._usage["input_tokens"], 25)
        execution.cancel("test_cleanup")

    def test_owner_sigkill_reaps_nested_execution_groups(self):
        pid_file = self.root / "nested.pid"
        owner = self.root / "owner.py"
        owner.write_text("import sys,time,os\nfrom pathlib import Path\n" +
            "sys.path.insert(0," + repr(str(Path(__file__).resolve().parents[2])) + ")\n" +
            "from self_evolution.worker import Execution\n" +
            "e=Execution({'argv':[sys.executable,'-c'," + repr("import os,time;from pathlib import Path;Path(" +
                repr(str(pid_file)) + ").write_text(str(os.getpid()));time.sleep(30)") +
                "],'timeout_seconds':30},Path(" + repr(str(self.root / "nested")) + ")).start()\n" +
            "while e.poll() is None:time.sleep(.05)\n")
        process = subprocess.Popen([sys.executable, str(owner)])
        try:
            for _ in range(100):
                if pid_file.exists():
                    break
                time.sleep(.01)
            self.assertTrue(pid_file.exists())
            pid = int(pid_file.read_text())
            process.kill()
            process.wait(timeout=2)
            for _ in range(250):
                stat = Path(f"/proc/{pid}/stat")
                if not stat.exists() or stat.read_text().split(")", 1)[1].split()[0] == "Z":
                    break
                time.sleep(.01)
            else:
                os.kill(pid, signal.SIGKILL)
                self.fail("nested command survived owner SIGKILL")
        finally:
            if process.poll() is None:
                process.kill()
                process.wait(timeout=2)

    def test_adapter_prepare_once_isolates_runs_and_closes_after_failure(self):
        result = run_batch({"adapter": "self_evolution.examples.mock_trial:create", "tasks": [
            {"id": "one"}, {"id": "broken", "raise": True}, {"id": "three", "success": False}]}, self.root)
        self.assertEqual(result["outcome"], "infra_error")
        self.assertEqual(len(result["episodes"]), 3)
        self.assertEqual(result["release"]["adapter_receipt"]["prepared_count"], 1)
        self.assertEqual(result["release"]["adapter_receipt"]["run_count"], 3)
        self.assertEqual(len(set(result["artifacts"]["episodes"])), 3)
        for episode in result["artifacts"]["episodes"]:
            self.assertTrue((Path(episode) / "result.json").exists())
        self.assertFalse(result["evaluations"][-1]["success"])

    def test_adapter_prepare_failure_still_closes_and_preserves_first_error(self):
        result = run_batch({"adapter": "self_evolution.examples.mock_trial:create", "config": {
            "prepare_raise": True, "close_raise": True}, "tasks": [{"id": "one"}]}, self.root)
        self.assertEqual(result["first_error"]["code"], "ADAPTER_PREPARE")
        self.assertEqual(result["release"]["error"], "mock cleanup failed")
        self.assertEqual(result["episodes"], [])

    def test_batch_injects_workdir_and_strictest_deadline(self):
        seen = []
        def factory(config):
            seen.append(config)
            return SimpleNamespace(prepare=lambda: None, close=lambda: {"released": True})
        with patch("self_evolution.worker.importlib.import_module", return_value=SimpleNamespace(create=factory)):
            deadline = time.time() + 100
            run_batch({"adapter": "mock:create", "config": {"deadline_epoch": deadline + 100}}, self.root, deadline)
        self.assertEqual(seen[0]["workdir"], str(self.root))
        self.assertEqual(seen[0]["deadline_epoch"], deadline)

    def test_batch_timeout_preserves_finished_episode_and_truthful_close(self):
        spec = self.root / "batch.json"
        spec.write_text(json.dumps({"adapter": "tools.self_evolution.examples.mock_trial:create",
                                   "tasks": [{"id": "one"}, {"id": "slow", "sleep_seconds": 30}]}))
        execution = Execution({"kind": "evaluate", "cwd": str(Path(__file__).resolve().parents[3]),
            "timeout_seconds": 0.3, "cleanup_grace_seconds": 2,
            "argv": [sys.executable, "-m", "tools.self_evolution.worker", "batch", str(spec),
                     "--workdir", "{episode_dir}/batch"]}, self.root / "attempt").start()
        result = self.wait(execution)
        self.assertEqual(result["outcome"], "infra_error")
        self.assertEqual(result["failure"]["code"], "PROCESS_TIMEOUT")
        self.assertEqual(len(result["evaluations"]), 1)
        self.assertEqual(result["evaluations"][0]["task_id"], "one")
        self.assertTrue(result["release"]["child"]["adapter_closed"])

    def test_batch_cli_inside_execution_uses_the_same_result_contract(self):
        spec = self.root / "batch.json"
        spec.write_text(json.dumps({"adapter": "tools.self_evolution.examples.mock_trial:create",
                                   "tasks": [{"id": "one"}, {"id": "two", "success": False}]}))
        execution = Execution({"kind": "evaluate", "cwd": str(Path(__file__).resolve().parents[3]),
            "argv": [sys.executable, "-m", "tools.self_evolution.worker", "batch", str(spec),
                     "--workdir", "{episode_dir}/batch"]}, self.root / "attempt").start()
        result = self.wait(execution)
        self.assertEqual(result["outcome"], "completed")
        self.assertEqual(len(result["evaluations"]), 2)
        self.assertFalse(result["evaluations"][1]["success"])
        self.assertEqual(result["release"]["child"]["adapter_receipt"]["prepared_count"], 1)


if __name__ == "__main__":
    unittest.main()
