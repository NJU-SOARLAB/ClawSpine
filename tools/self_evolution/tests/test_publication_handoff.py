"""Real Controller/supervisor processes and a local fake md_ai_kit; no cloud/model."""
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from tools.self_evolution.attempt_service import RemoteAttempt, snapshot, alive, read, handoff_ready, identity, digest, PROTOCOL
from copy import deepcopy
from tools.self_evolution.controller import initialize
from tools.self_evolution.native_deployment import source_hash
from tools.self_evolution.store import Store
from tools.self_evolution.worker import _atomic_json


class PublicationHandoffTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.base=Path(self.tmp.name);self.root=self.base/'run'
        self.source=snapshot(Path(__file__).resolve().parents[3],self.base/'sources')
        self.fake=self.base/'md-ai-kit';self.remote=self.base/'remote.json';self.calls=self.base/'calls'
        self.fake.write_text('#!'+sys.executable+'\n'+'''
import json,pathlib,sys,time
base=pathlib.Path(__file__).parent;path=base/'remote.json'
with (base/'calls').open('a') as f:f.write(' '.join(sys.argv[1:])+'\\n')
state=json.loads(path.read_text()) if path.exists() else {}
cmd=sys.argv[1]
if cmd=='submit':
 job=json.loads(pathlib.Path(sys.argv[2]).read_text())
 state.update(run_id=job['run_id'],status='PENDING');path.write_text(json.dumps(state))
 if (base/'hold-submit').exists():
  while not (base/'submit-response').exists():time.sleep(.02)
 print('job_id = 1234')
elif cmd=='detail':
 print('Job ID : 1234\\nRun ID : '+state['run_id']+'\\nStatus : '+state['status'])
elif cmd=='stop':
 state['status']='STOPPED';path.write_text(json.dumps(state));print('stop accepted')
elif cmd=='storage': print('Pending fixture, no GPU allocated')
''');self.fake.chmod(0o755)
        self.body=self.base/'body.json'
        _atomic_json(self.body,{'outcome':'completed','evaluations':[],
            'usage':[{'id':'fixture','provider':'fixture','model':'fixture','input_tokens':5,'output_tokens':2}],
            'release':{'adapter_closed':True,'native_processes_released':True}})
        self.spec={'kind':'mdak','mdak_cli':str(self.fake),'gpus':1,'timeout_seconds':90,
            'poll_seconds':.05,'cli_timeout_seconds':10,'cancel_grace_seconds':5,'result_path':str(self.body),
            'job':{'cluster':'fixture','cwd':'/fixture','image':'fixture','num_gpus':1,'argv':['fixture'],
                   'os_env_vars':{'NVIDIA_DRIVER_CAPABILITIES':'all','NAVIGATION_SCHEDULER_JOB_ID':'original-template'}}}
        initialize(self.root,{'id':'handoff-fixture','agent_native':{'enabled':True,'goal':''},
            'controller_command':{'cwd':str(self.source),'python':sys.executable,'module':'tools.self_evolution'},
            'limits':{'max_workers':1,'max_gpus':1},'search':{'enabled':False}})
        self.store=Store(self.root)
        self.remote_id=self.store.enqueue('development',self.spec,max_attempts=1)
        self.service=None;self.logs=[]
        self.addCleanup(self.cleanup)

    def cleanup(self):
        if self.store:
            self.store.stop('fixture cleanup')
            end=time.monotonic()+7
            while time.monotonic()<end:
                live=[read(path,{}).get('process') for path in self.root.glob('attempts/*/attempt-service/state.json')]
                if not any(alive(item) for item in live):break
                time.sleep(.05)
        if self.service and self.service.poll() is None:
            self.service.terminate()
            try:self.service.wait(timeout=8)
            except subprocess.TimeoutExpired:self.service.kill();self.service.wait()
        if self.store:self.store.close();self.store=None
        for log in self.logs:log.close()
        self.tmp.cleanup()

    def wait(self,condition,seconds=20):
        until=time.monotonic()+seconds
        while time.monotonic()<until:
            value=condition()
            if value:return value
            if self.service and self.service.poll() is not None:
                self.fail('Supervisor exited: '+(self.base/'supervisor.log').read_text()[-5000:])
            time.sleep(.025)
        facts=[{key:task[key] for key in ('id','kind','state','failure')} for task in self.store.tasks()]
        self.fail('Timed out; '+json.dumps(facts)+' '+((self.base/'supervisor.log').read_text()[-3500:] if (self.base/'supervisor.log').exists() else ''))

    def start(self,hold_submit=False):
        if hold_submit:(self.base/'hold-submit').touch()
        log=(self.base/'supervisor.log').open('ab');self.logs.append(log)
        self.service=subprocess.Popen([sys.executable,'-m','tools.self_evolution.native_service','--root',str(self.root)],
            cwd=self.source,env={**os.environ,'PYTHONPATH':str(self.source)},stdout=log,stderr=log)
        self.wait(lambda:self.remote.exists())
        self.attempt=self.root/'attempts'/(self.remote_id+'-1')
        state=self.wait(lambda:read(self.attempt/'attempt-service/state.json'))
        self.runner=state['process'];self.request=read(self.attempt/'attempt-service/request.json')
        self.original_job=(self.attempt/'job.json').read_bytes()
        self.wait(lambda:(self.store.db.execute('SELECT process FROM attempts WHERE task_id=?',(self.remote_id,)).fetchone() or [None])[0])

    def target(self,broken=False):
        target=self.base/'new-source';shutil.copytree(self.source,target)
        for path in target.rglob('*'):
            if path.is_file():path.chmod(0o644)
        if broken:
            (target/'tools/self_evolution/__main__.py').write_text('raise SystemExit(87)\n')
        else:
            path=target/'tools/self_evolution/controller.py'
            body=path.read_text().replace("spec = dict(task['spec'])","spec = dict(task['spec'])\n        if spec.get('publication_fixture'):spec['argv']=[arg.replace('BEFORE_PUBLICATION','new') for arg in spec['argv']]")
            path.write_text(body)
        return target

    def publish(self,target):
        path=self.base/'publication.json'
        _atomic_json(path,{'source':str(target),'source_sha256':source_hash(target),'run_root':str(self.root),
            'runtime_imports':[],'checks':[[sys.executable,'-c','import tools.self_evolution.controller']]})
        return self.store.enqueue('deployment',{'kind':'command','native_deployment':True,'gpus':0,
            'cwd':str(self.source),'argv':[sys.executable,'-m','tools.self_evolution.native_deployment','--spec',str(path)],
            'timeout_seconds':30,'require_result':True},priority=90,max_attempts=1)

    def test_publication_starts_new_cpu_work_while_cloud_is_pending_and_preserves_one_attempt(self):
        self.start();target=self.target();started=time.monotonic();deployment=self.publish(target)
        local=self.store.enqueue('analysis',{'kind':'command','gpus':0,'timeout_seconds':5,'publication_fixture':True,
            'argv':[sys.executable,'-c',"import os,json;open(os.environ['SELF_EVOLUTION_RESULT_FILE'],'w').write(json.dumps({'outcome':'completed','revision_seen':'BEFORE_PUBLICATION'}))"]},max_attempts=1)
        loaded=self.wait(lambda:read(self.root/'native-loaded-deployment.json'))
        self.wait(lambda:self.store.task(local)['state']=='done')
        elapsed=time.monotonic()-started
        self.assertEqual(self.store.task(local)['result']['revision_seen'],'new')
        self.assertEqual(self.store.task(self.remote_id)['state'],'running')
        self.assertEqual(read(self.remote)['status'],'PENDING')
        self.assertEqual(read(self.attempt/'attempt-service/state.json')['process'],self.runner)
        self.assertEqual(read(self.attempt/'attempt-service/request.json'),self.request)
        self.assertEqual((self.attempt/'job.json').read_bytes(),self.original_job)
        self.assertEqual(len(loaded['cloud_handoffs']),1)
        self.assertEqual(self.store.task(deployment)['state'],'done')
        # The test never releases the remote hold until after publication and
        # the new CPU command. Old global-drain behavior cannot satisfy this.
        self.assertLess(elapsed,20)
        remote=read(self.remote);remote['status']='SUCCEEDED';_atomic_json(self.remote,remote)
        self.wait(lambda:self.store.task(self.remote_id)['state']=='done')
        self.assertEqual(self.store.task(self.remote_id)['attempts'],1)
        self.assertEqual(self.store.db.execute('SELECT COUNT(*) FROM usage').fetchone()[0],1)
        self.assertEqual(sum(line.startswith('submit ') for line in self.calls.read_text().splitlines()),1)
        self.assertFalse(any(line.startswith('stop ') for line in self.calls.read_text().splitlines()))
        if os.environ.get('PUBLICATION_TEST_EVIDENCE'):
            _atomic_json(Path(os.environ['PUBLICATION_TEST_EVIDENCE']),{'kind':'local_fake_scheduler_actual_supervisor',
                'publication_to_new_cpu_seconds':elapsed,'cloud_state_during_publication':'PENDING',
                'submit_count':1,'attempt_count':1,'usage_rows':1,'runner_pid_unchanged':True,
                'new_revision':loaded['source_sha256'],'gpu_calls':0,'model_calls':0})

    def test_submit_in_flight_survives_publication_and_stop_uses_same_job(self):
        self.start(hold_submit=True);deployment=self.publish(self.target())
        self.wait(lambda:read(self.root/'native-loaded-deployment.json'))
        self.assertEqual(self.store.task(deployment)['state'],'done')
        self.assertIsNone(read(self.attempt/'scheduler.json').get('job_id'))
        (self.base/'submit-response').touch()
        self.wait(lambda:read(self.attempt/'scheduler.json',{}).get('job_id')==1234)
        self.store.stop('operator')
        self.wait(lambda:self.store.task(self.remote_id)['state']=='cancelled')
        self.assertTrue(self.store.task(self.remote_id)['result']['release']['scheduler_released'])
        self.assertEqual(sum(line.startswith('submit ') for line in self.calls.read_text().splitlines()),1)
        self.assertTrue(any(line=='stop --job 1234' for line in self.calls.read_text().splitlines()))

    def test_failed_new_controller_rolls_back_without_restarting_cloud_executor(self):
        self.start();self.publish(self.target(broken=True))
        failed=self.wait(lambda:read(self.root/'native-failed-deployment.json'))
        self.assertTrue(failed['rolled_back'])
        self.wait(lambda:len(list(self.store.db.execute("SELECT id FROM events WHERE type='attempt_service_attached'")))>=1)
        self.assertEqual(read(self.root/'evolution.json')['controller_command']['cwd'],str(self.source))
        self.assertEqual(read(self.attempt/'attempt-service/state.json')['process'],self.runner)
        self.assertTrue(alive(self.runner));self.assertEqual(read(self.remote)['status'],'PENDING')
        self.assertEqual(sum(line.startswith('submit ') for line in self.calls.read_text().splitlines()),1)

    def test_incompatible_replacement_is_rejected_without_switching_or_stopping_cloud(self):
        self.start();target=self.target();(target/'tools/self_evolution/attempt_service.py').unlink()
        deployment=self.publish(target)
        self.wait(lambda:self.store.task(deployment)['state']=='unavailable')
        self.assertEqual(read(self.root/'evolution.json')['controller_command']['cwd'],str(self.source))
        self.assertFalse((self.root/'native-pending-deployment.json').exists())
        self.assertTrue(alive(self.runner))
        self.assertEqual(read(self.remote)['status'],'PENDING')
        self.assertEqual(sum(line.startswith('submit ') for line in self.calls.read_text().splitlines()),1)


    def test_deadline_cancels_with_controller_absent(self):
        task=self.store.claim('fixture',{'max_workers':1,'max_gpus':1})
        directory=self.root/'attempts'/task['attempt_id'];directory.mkdir(parents=True)
        _atomic_json(directory/'job.json',self.spec)
        execution=RemoteAttempt(self.spec,directory,time.time()+1.5).start()
        self.wait(lambda:read(self.remote,{}).get('run_id'))
        result=self.wait(execution.poll)
        self.assertTrue(result['release']['scheduler_released'])
        self.assertEqual(read(self.remote)['status'],'STOPPED')
        self.assertEqual(sum(line.startswith('submit ') for line in self.calls.read_text().splitlines()),1)

    def test_lost_submitter_never_repeats_an_ambiguous_submission(self):
        self.start(hold_submit=True)
        os.kill(self.runner['pid'],signal.SIGKILL)
        self.wait(lambda:self.store.task(self.remote_id)['state']=='waiting_external')
        task=self.store.task(self.remote_id)
        self.assertEqual(task['failure']['code'],'AMBIGUOUS_SUBMISSION')
        self.assertFalse(task['result']['release']['scheduler_released'])
        self.assertEqual(task['attempts'],1)
        self.assertEqual(sum(line.startswith('submit ') for line in self.calls.read_text().splitlines()),1)

    def test_smoke_body_survives_publication_without_restarting_or_launching_review(self):
        self.store.db.execute('DELETE FROM tasks WHERE id=?',(self.remote_id,))
        self.spec.update(integration_smoke={'enabled':True,'require_memory':False},smoke_body_seconds=30,smoke_review_seconds=5)
        self.remote_id=self.store.enqueue('smoke',self.spec,max_attempts=1)
        self.start();self.publish(self.target())
        self.wait(lambda:read(self.root/'native-loaded-deployment.json'))
        state=read(self.attempt/'attempt-service/state.json')
        self.assertEqual(state['process'],self.runner)
        self.assertEqual(state['child_identity']['smoke_phase'],'body')
        self.store.stop('operator')
        self.wait(lambda:self.store.task(self.remote_id)['state']=='cancelled')
        self.assertTrue(self.store.task(self.remote_id)['result']['release']['scheduler_released'])
        self.assertFalse((self.attempt/'codex-check').exists())
        self.assertEqual(sum(line.startswith('submit ') for line in self.calls.read_text().splitlines()),1)

    def test_stop_before_helper_boot_does_not_submit_even_with_future_deadline(self):
        task=self.store.claim('fixture',{'max_workers':1,'max_gpus':1})
        directory=self.root/'attempts'/task['attempt_id'];directory.mkdir(parents=True)
        self.store.stop('operator')
        execution=RemoteAttempt(self.spec,directory,time.time()+60).start()
        result=self.wait(execution.poll)
        self.assertTrue(result['release']['execution_not_started'])
        self.assertFalse(self.calls.exists())

    def test_stopped_run_with_saved_smoke_body_never_starts_a_new_paid_review(self):
        task=self.store.claim('fixture',{'max_workers':1,'max_gpus':1})
        directory=self.root/'attempts'/task['attempt_id'];directory.mkdir(parents=True)
        spec={**self.spec,'integration_smoke':{'enabled':True,'require_memory':False},
            'smoke_body_seconds':10,'smoke_review_seconds':5}
        body=read(self.body);body['release']['scheduler_released']=True
        _atomic_json(directory/'body-result.json',body)
        self.store.stop('operator')
        stub=self.base/'codex';stub.write_text('#!'+sys.executable+'\nfrom pathlib import Path\nPath('+repr(str(self.base/'unexpected-review'))+').touch()\nraise SystemExit(2)\n');stub.chmod(0o755)
        with patch.dict(os.environ,{'PATH':str(self.base)+os.pathsep+os.environ['PATH']}):
            execution=RemoteAttempt(spec,directory,time.time()+60).start()
        result=self.wait(execution.poll)
        self.assertEqual(result['failure']['code'],'SMOKE_CANCELLED')
        self.assertTrue(result['release']['scheduler_released'])
        self.assertEqual(result['usage'][0]['input_tokens'],5)
        self.assertFalse((self.base/'unexpected-review').exists())
        self.assertFalse((directory/'codex-check').exists())

    def test_snapshot_pins_mutable_managed_transfer_helper(self):
        mutable=self.base/'mutable';shutil.copytree(self.source,mutable)
        # A queued task may still reference a legacy standalone transfer package;
        # only the primary executor needs the new attachment protocol.
        (mutable/'tools/self_evolution/attempt_service.py').unlink()
        path=mutable/'tools/self_evolution/habitat_transport.py';path.chmod(0o644)
        original=path.read_bytes()
        spec={**self.spec,'progress_argv':[sys.executable,str(path),'progress','--result-file','{result_file}']}
        task=self.store.claim('fixture',{'max_workers':1,'max_gpus':1})
        directory=self.root/'attempts'/task['attempt_id'];directory.mkdir(parents=True)
        # Stop before preparation; inspect capture without scheduling any job.
        self.store.stop('fixture')
        execution=RemoteAttempt(spec,directory,time.time()-1).start()
        self.wait(execution.poll)
        pinned=Path(read(directory/'attempt-service/request.json')['spec']['progress_argv'][1])
        self.assertNotEqual(pinned,path);self.assertEqual(pinned.read_bytes(),original)
        path.write_text('raise RuntimeError("new revision")')
        self.assertEqual(pinned.read_bytes(),original)
        self.assertFalse(self.calls.exists())


if __name__=='__main__':unittest.main()
