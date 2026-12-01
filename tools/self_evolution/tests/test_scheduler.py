"""Fake md-ak CLI integration: no network, cloud or GPU calls."""
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from self_evolution.scheduler import MdAkExecution, render_job, workload_diagnostic


class SchedulerTests(unittest.TestCase):
    def test_workload_events_are_diagnosable_without_admin_pod_api(self):
        text='Creating K8s Job\nPod pending event=FailedScheduling message=0/29 nodes: 24 Insufficient nvidia.com/gpu; untolerated taint {dev-exclusive: true}'
        result=workload_diagnostic(text)
        self.assertEqual(result['code'],'GPU_CAPACITY_UNAVAILABLE')
        self.assertEqual(result['source'],'.md-ak/workload.log')
        self.assertIn('untolerated taint',result['message'])
        self.assertIsNone(workload_diagnostic('K8s Job phase=Running'))
        self.assertEqual(workload_diagnostic('Pod ImagePullBackOff')['code'],'WORKLOAD_STARTUP_FAILED')
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.fake = self.root / "md_ai_kit"
        self.state = self.root / "remote.json"
        self.calls = self.root / "calls.txt"
        self.result_path = self.root / "remote-result.json"
        self.result_path.write_text(json.dumps({"outcome": "completed", "evaluations": [
            {"task_id": "one", "valid": True, "success": False}], "release": {"simulator_released": True}}))
        self.fake.write_text("#!" + sys.executable + "\n" + '''
import sys,json,pathlib
base=pathlib.Path(__file__).parent
state=base/'remote.json'
with (base/'calls.txt').open('a') as f:f.write(' '.join(sys.argv[1:])+'\\n')
data=json.loads(state.read_text()) if state.exists() else {}
command=sys.argv[1]
if command=='submit':
    job=json.loads(pathlib.Path(sys.argv[2]).read_text())
    journal=json.loads((pathlib.Path(sys.argv[2]).parent/'scheduler.json').read_text())
    assert journal['state']=='SUBMITTING'
    data.update(run_id=job['run_id'],status=data.get('initial_status','RUNNING'),checks=0)
    state.write_text(json.dumps(data))
    if not data.get('ambiguous'):print('submitted job_id = 1234')
elif command=='detail':
    assert sys.argv[2:]==['--job','1234']
    data['checks']=data.get('checks',0)+1
    if not data.get('stay_running') and data['checks']>=2:data['status']='SUCCEEDED'
    state.write_text(json.dumps(data))
    print('Job ID : 1234\\nStatus : '+data['status']+'\\nRun ID : '+data['run_id'])
elif command=='stop':
    assert sys.argv[2:]==['--job','1234']
    if not data.get('ignore_stop'):data['status']='STOPPED'
    state.write_text(json.dumps(data))
    print('stop accepted')
elif command=='storage':
    if data.get('diagnostic_unavailable'):sys.exit(1)
    if sys.argv[2:]==['--job','1234','ls','.md-ak']:
        if data.get('workload_missing'):print('Directory is empty')
        else:print('  FILE       '+str(data.get('workload_size',80))+'  workload.log')
    else:
        size=data.get('workload_size',80);limit=min(size,12000)
        assert sys.argv[2:]==['--job','1234','--offset',str(size-limit),'--limit',str(limit),'cat','.md-ak/workload.log']
        if data.get('workload_read_error'):print('Error reading workload.log: 416 Client Error: Requested Range Not Satisfiable; cached text Insufficient nvidia.com/gpu')
        else:print('Pod event=FailedScheduling message=0/29 nodes: 24 Insufficient nvidia.com/gpu')
''')
        self.fake.chmod(0o700)
        self.spec = {"kind": "mdak", "mdak_cli": str(self.fake), "timeout_seconds": 15,
                     "poll_seconds": 0.001, "result_path": str(self.result_path), "job": {
                         "cluster": "aliyun_sh_h100", "cwd": "/nas/versioned/code", "image": "pinned:image",
                         "num_gpus": 1, "argv": ["python", "-m", "worker", "batch", "/nas/batch.json"]}}

    def tearDown(self):
        self.tmp.cleanup()

    def execution(self, **overrides):
        return MdAkExecution({**self.spec, **overrides}, self.root / "attempt").start()

    def wait(self, execution, condition=None):
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            result = execution.poll()
            if condition and condition(execution):
                return result
            if result is not None:
                return result
            time.sleep(0.01)
        self.fail("scheduler did not finish")

    def test_submit_persist_poll_collect_no_score_from_scheduler_status(self):
        execution = self.execution()
        result = self.wait(execution)
        self.assertEqual(result["outcome"], "completed")
        self.assertFalse(result["evaluations"][0]["success"])
        self.assertEqual(result["scheduler"]["job_id"], 1234)
        self.assertTrue(result["release"]["scheduler_released"])
        journal = json.loads((self.root / "attempt/scheduler.json").read_text())
        self.assertEqual(journal["job_id"], 1234)
        self.assertEqual(result, execution.poll())
        self.assertEqual(len(list((self.root / "attempt/cli").glob("*"))), 0)
        materialized = json.loads((self.root / "attempt/job.yaml").read_text())
        self.assertEqual(materialized["tasks"][0]["cmd"], self.spec["job"]["argv"])

    def test_transient_collection_retries_same_job_and_keeps_first_error(self):
        counter = self.root / 'collect-count'
        script = self.root / 'collect.py'
        script.write_text('''import pathlib,sys,shutil
p=pathlib.Path(sys.argv[1]);n=int(p.read_text())+1 if p.exists() else 1;p.write_text(str(n))
if n<3:
 print('kex_exchange_identification: Connection closed by remote host',file=sys.stderr);sys.exit(1)
shutil.copyfile(sys.argv[2],sys.argv[3])
''')
        result = self.wait(self.execution(collect_argv=[sys.executable, str(script), str(counter),
            str(self.result_path), '{result_file}']))
        self.assertEqual(result['outcome'], 'completed')
        self.assertEqual(counter.read_text(), '3')
        self.assertIsNotNone(result['first_error'])
        self.assertEqual(sum(line.startswith('submit ') for line in self.calls.read_text().splitlines()), 1)
        journal = json.loads((self.root / 'attempt/scheduler.json').read_text())
        self.assertEqual(len(journal['collection_failures']), 2)
        self.assertEqual(journal['collect_retries'], 2)

    def test_exhausted_collection_cannot_request_a_new_gpu_attempt(self):
        argv = [sys.executable, '-c',
                "import sys;print('kex_exchange_identification: Connection closed by remote host',file=sys.stderr);sys.exit(1)"]
        result = self.wait(self.execution(collect_argv=argv))
        self.assertEqual(result['failure']['code'], 'RESULT_COLLECTION_FAILED')
        self.assertFalse(result['failure']['retryable'])
        self.assertEqual(result['failure']['recovery_scope'], 'same_job_collection')
        self.assertEqual(result['failure']['collect_retries'], 2)
        self.assertTrue(result['release']['scheduler_released'])
        self.assertEqual(sum(line.startswith('submit ') for line in self.calls.read_text().splitlines()), 1)
        journal = json.loads((self.root / 'attempt/scheduler.json').read_text())
        self.assertEqual(len(journal['collection_failures']), 3)

    def test_pending_job_reads_bounded_workload_log_without_resubmitting(self):
        self.state.write_text(json.dumps({'initial_status':'SUBMITTED','stay_running':True}))
        execution = self.execution()
        execution.started_at = time.time() - 61
        self.wait(execution, lambda e: bool(e.state.get('workload_diagnostic')))
        self.assertEqual(execution.state['workload_diagnostic']['code'], 'GPU_CAPACITY_UNAVAILABLE')
        execution.cancel()
        result = self.wait(execution)
        self.assertTrue(result['release']['scheduler_released'])
        calls = self.calls.read_text().splitlines()
        self.assertEqual(sum(c.startswith('submit ') for c in calls), 1)
        self.assertEqual(sum(c.startswith('storage ') for c in calls), 2)
        self.assertIn('storage --job 1234 --offset 0 --limit 80 cat .md-ak/workload.log', calls)

    def test_long_workload_log_reads_only_tail_within_file_size(self):
        self.state.write_text(json.dumps({'initial_status':'SUBMITTED','stay_running':True,'workload_size':18000}))
        execution = self.execution();execution.started_at = time.time() - 61
        self.wait(execution, lambda e: bool(e.state.get('workload_diagnostic')))
        self.assertIn('storage --job 1234 --offset 6000 --limit 12000 cat .md-ak/workload.log', self.calls.read_text())
        execution.cancel();self.assertTrue(self.wait(execution)['release']['scheduler_released'])

    def test_exit_zero_workload_read_error_is_preserved_without_failing_trial(self):
        self.state.write_text(json.dumps({'initial_status':'SUBMITTED','stay_running':True,'workload_read_error':True}))
        execution = self.execution();execution.started_at = time.time() - 61
        self.wait(execution, lambda e: bool(e.state.get('workload_read_failures')))
        self.assertIn('416 Client Error', execution.state['workload_read_failures'][0]['message'])
        self.assertIsNone(execution.first_error)
        self.assertNotIn('workload_diagnostic', execution.state)
        execution.cancel();self.assertTrue(self.wait(execution)['release']['scheduler_released'])

    def test_unavailable_diagnostic_does_not_become_trial_failure(self):
        self.state.write_text(json.dumps({'initial_status':'SUBMITTED','stay_running':True,'diagnostic_unavailable':True}))
        execution = self.execution()
        execution.started_at = time.time() - 61
        self.wait(execution, lambda e: bool(e.state.get('workload_read_failures')))
        self.assertIsNone(execution.first_error)
        execution.cancel()
        self.assertTrue(self.wait(execution)['release']['scheduler_released'])

    def test_empty_or_missing_workload_log_never_requests_an_invalid_range(self):
        for settings in ({'workload_size':0}, {'workload_missing':True}):
            with self.subTest(settings=settings):
                self.state.write_text(json.dumps({'initial_status':'SUBMITTED','stay_running':True,**settings}))
                # Separate durable attempts keep each case's scheduler identity.
                execution = MdAkExecution(self.spec, self.root / ('attempt-' + next(iter(settings)))).start()
                execution.started_at = time.time() - 61
                self.wait(execution, lambda e: 'workload-list' in e.state.get('last_cli',{}))
                self.assertIsNone(execution.first_error)
                self.assertIsNone(execution.state.get('workload_diagnostic'))
                if settings.get('workload_missing'):
                    self.assertIn('Directory is empty',execution.state['workload_read_failures'][0]['message'])
                execution.cancel();self.assertTrue(self.wait(execution)['release']['scheduler_released'])
        calls=self.calls.read_text().splitlines()
        self.assertEqual(sum(c.startswith('storage ') for c in calls),2)
        self.assertFalse(any(' cat ' in c for c in calls))

    def test_scheduler_success_without_worker_result_is_infra_error(self):
        self.result_path.unlink()
        result = self.wait(self.execution())
        self.assertEqual(result["outcome"], "infra_error")
        self.assertEqual(result["failure"]["code"], "MISSING_OR_INVALID_REMOTE_RESULT")
        self.assertTrue(result["release"]["scheduler_released"])

    def test_publish_success_occurs_once_before_submit_and_survives_reattach(self):
        counter = self.root / "publish-count.txt"
        publish = [sys.executable, "-c", "import pathlib,sys;"
                   "assert pathlib.Path(sys.argv[1]).is_dir();"
                   "assert pathlib.Path(sys.argv[2]).is_file();"
                   "p=pathlib.Path(sys.argv[3]);p.write_text(p.read_text()+'1' if p.exists() else '1')",
                   "{workdir}", "{job_file}", str(counter)]
        one = self.execution(publish_argv=publish)
        self.wait(one, lambda ex: ex.state.get("job_id") is not None)
        two = self.execution(publish_argv=publish)
        result = self.wait(two)
        self.assertEqual(result["outcome"], "completed")
        self.assertEqual(counter.read_text(), "1")
        self.assertEqual(self.calls.read_text().count("submit "), 1)

    def test_publish_failure_never_submits_or_allocates_gpu(self):
        result = self.wait(self.execution(publish_argv=[sys.executable, "-c", "raise RuntimeError('NAS unavailable')"]))
        self.assertEqual(result["outcome"], "infra_error")
        self.assertEqual(result["failure"]["code"], "PUBLISH_FAILED")
        self.assertTrue(result["release"]["scheduler_released"])
        self.assertFalse(self.calls.exists())
        self.assertIsNone(result["scheduler"]["job_id"])

    def test_publish_timeout_never_submits_or_claims_unknown_remote_job(self):
        result = self.wait(self.execution(timeout_seconds=.1,
            publish_argv=[sys.executable, "-c", "import time;time.sleep(30)"]))
        self.assertEqual(result["failure"]["code"], "CANCELLED_BEFORE_SUBMISSION")
        self.assertTrue(result["release"]["scheduler_released"])
        self.assertFalse(self.calls.exists())

    def test_restart_reattaches_without_resubmitting(self):
        one = self.execution()
        self.wait(one, lambda ex: ex.state.get("job_id") is not None)
        two = self.execution()
        result = self.wait(two)
        self.assertEqual(result["outcome"], "completed")
        self.assertEqual(self.calls.read_text().count("submit "), 1)

    def test_ambiguous_submission_is_not_blindly_retried(self):
        self.state.write_text(json.dumps({"ambiguous": True}))
        result = self.wait(self.execution())
        self.assertEqual(result["outcome"], "external_blocked")
        self.assertFalse(result["release"]["scheduler_released"])
        repeated = self.execution()
        self.assertEqual(repeated.poll()["failure"]["code"], "AMBIGUOUS_SUBMISSION")
        self.assertEqual(self.calls.read_text().count("submit "), 1)
        reconciled = self.execution(reconciled_job_id=1234)
        self.assertEqual(self.wait(reconciled)["outcome"], "completed")
        self.assertEqual(self.calls.read_text().count("submit "), 1)

    def test_explicit_active_job_limit_is_not_a_lost_submission(self):
        self.fake.write_text('#!' + sys.executable + '\nimport sys\n'
            'print("RuntimeError: scheduling failed (HTTP 429): Active job limit reached for fixture: '
            '11/10 jobs are SUBMITTING, SUBMITTED, or RUNNING",file=sys.stderr)\nsys.exit(1)\n')
        result=self.wait(self.execution())
        self.assertEqual(result['outcome'],'infra_error')
        self.assertEqual(result['failure']['code'],'SCHEDULER_ACTIVE_JOB_LIMIT')
        self.assertEqual(result['scheduler']['state'],'NOT_SUBMITTED')
        self.assertTrue(result['release']['scheduler_released'])
        self.assertEqual(result['evaluations'],[])
        self.assertEqual(self.execution().poll()['failure']['code'],'SCHEDULER_ACTIVE_JOB_LIMIT')

    def test_deadline_stops_then_confirms_remote_release(self):
        self.state.write_text(json.dumps({"stay_running": True}))
        execution = self.execution(timeout_seconds=0.15)
        result = self.wait(execution)
        self.assertEqual(result["failure"]["code"], "REMOTE_TIMEOUT")
        self.assertEqual(result["scheduler"]["state"], "STOPPED")
        self.assertTrue(result["release"]["scheduler_released"])
        self.assertIn("stop --job 1234", self.calls.read_text())

    def test_unconfirmed_stop_is_actionable_not_fake_released(self):
        self.state.write_text(json.dumps({"stay_running": True, "ignore_stop": True}))
        result = self.wait(self.execution(timeout_seconds=0.12, cancel_grace_seconds=0.15))
        self.assertEqual(result["outcome"], "external_blocked")
        self.assertEqual(result["failure"]["code"], "REMOTE_RELEASE_UNCONFIRMED")
        self.assertFalse(result["release"]["scheduler_released"])

    def test_repeated_cancel_preserves_stop_and_detail_progress(self):
        self.state.write_text(json.dumps({"stay_running": True}))
        execution = self.execution()
        self.wait(execution, lambda ex: ex.state.get("job_id") is not None)
        result = None
        until = time.monotonic() + 3
        while result is None and time.monotonic() < until:
            # Controller.tick calls cancel instead of poll while a cancellation
            # request is pending. That path must itself advance reconciliation.
            result = execution.cancel("user_stop")
            time.sleep(.01)
        self.assertIsNotNone(result)
        self.assertEqual(result["failure"]["code"], "REMOTE_CANCELLED")
        self.assertEqual(result["scheduler"]["state"], "STOPPED")
        self.assertTrue(result["release"]["scheduler_released"])
        self.assertEqual(self.calls.read_text().count("stop --job 1234"), 1)

    def test_cancel_only_ticks_eventually_report_unconfirmed_release(self):
        self.state.write_text(json.dumps({'stay_running': True, 'ignore_stop': True}))
        execution = self.execution(cancel_grace_seconds=.15)
        self.wait(execution, lambda ex: ex.state.get('job_id') is not None)
        result = execution.cancel('user_stop');deadline = execution.cancel_until
        until = time.monotonic() + 3
        while result is None and time.monotonic() < until:
            result = execution.cancel('user_stop');time.sleep(.01)
        self.assertIsNotNone(result)
        self.assertEqual(execution.cancel_until, deadline)
        self.assertEqual(result['failure']['code'], 'REMOTE_RELEASE_UNCONFIRMED')
        self.assertFalse(result['release']['scheduler_released'])

    def test_collect_explicit_argv_and_remote_failure_keep_completed_episode_evidence(self):
        self.state.write_text(json.dumps({"stay_running": True}))
        collect = [sys.executable, "-c", "import shutil,sys;shutil.copyfile(sys.argv[1],sys.argv[2])",
                   str(self.result_path), "{result_file}"]
        execution = self.execution(collect_argv=collect)
        self.wait(execution, lambda ex: ex.state.get("job_id") is not None)
        data = json.loads(self.state.read_text())
        data["status"] = "FAILED"
        self.state.write_text(json.dumps(data))
        result = self.wait(execution)
        self.assertEqual(result["outcome"], "infra_error")
        self.assertEqual(result["failure"]["code"], "SCHEDULER_FAILED")
        self.assertTrue(result["evaluations"][0]["valid"])
        self.assertTrue((self.root / "attempt/collected-result.json").exists())

    def test_render_rejects_secrets_and_shell_string(self):
        for changes in ({"argv": "python worker.py"}, {"os_env_vars": {"API_KEY": "literal-secret"}}):
            with self.assertRaises(ValueError):
                render_job({**self.spec["job"], **changes}, "example", 180)
        job = render_job({**self.spec["job"], "os_env_vars": {"TOKEN_KEY_FILE": "/private/token"}}, "test", 180)
        self.assertEqual(job["os_env_vars"]["TOKEN_KEY_FILE"], "/private/token")


if __name__ == "__main__":
    unittest.main()
