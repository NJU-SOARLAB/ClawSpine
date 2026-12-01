"""Offline same-checkpoint engineering continuation through supervisor dispatch."""
import copy
import importlib
import unittest
from unittest.mock import patch
import test_benchmark_cycle as fixtures
from test_benchmark_cycle import b, sv

SID = '01a0b429-03b5-7e90-9910-952b54f7bb7c'

class ContinuationTests(unittest.TestCase):
    def setUp(self):
        fixtures.BenchmarkTests.setUp(self)
        run=b.read(self.root/'run.json');run.update(stage_id='evolution',t0=b.utc(self.now-1000))
        b.save(self.root/'run.json',run)
        b.save(self.root/'control/phase-sessions.json',{'evolution':{'session_id':SID}})
        state=b.state_read(self.root);c=state['checkpoints'][0]
        old=copy.deepcopy(c);old.update(status='incomplete',decision=self.source)
        c.update(id='benchmark-g002-a565a966a81c',generation=2)
        state['checkpoints']=[old,c];b.save(self.root/b.STATE,state)
        self.cp=copy.deepcopy(c)
        self.old=old
        self.done('owner1',1)

    def checkpoint(self):
        return b.state_read(self.root)['checkpoints'][-1]

    def mutate(self,**fields):
        state=b.state_read(self.root);state['checkpoints'][-1].update(fields);b.save(self.root/b.STATE,state)

    def done(self,review,version):
        source=self.root/f'control/artifact-{version}.txt';source.write_text('actual source '+str(version))
        manifest=self.root/f'control/artifacts-{version}.json'
        b.save(manifest,{'candidate':{'files':[{'role':'source',**b.ref(self.root,str(source.relative_to(self.root)))}]}})
        evidence=[b.ref(self.root,str(manifest.relative_to(self.root)))]
        owner={'key':review,'review_id':review,'phase':'integration','at':b.utc(self.now-800)}
        c=self.checkpoint();claims=c.get('claims',[])
        if not claims or claims[-1]['review_id']!=review:claims.append(owner)
        self.mutate(status='blocked',blocker='scored-deployment-bindings-incomplete',dependency_evidence=evidence,
                    active_claim=None,claims=claims)
        completion={'review_id':review,'session_id':SID,'status':'completed','returncode':0,
          'benchmark_checkpoint_id':self.cp['id'],'benchmark_phase':'integration','ended_at':b.utc(self.now-600),
          'next_review_at':b.utc(self.now-300),'result':{'work_remaining':True,'needs_user':False,
          'next_task_kind':'development','next_review_minutes':5,'evidence_paths':[x['path'] for x in evidence]}}
        b.save(self.root/f'control/reviews/{review}/completion.json',completion)
        b.save(self.root/'control/active-review.json',completion)
        return completion

    def completion(self,**fields):
        c=self.checkpoint();path=self.root/f"control/reviews/{c['claims'][-1]['review_id']}/completion.json"
        value=b.read(path);value.update(fields);b.save(path,value);b.save(self.root/'control/active-review.json',value)

    def tick(self,claim=False):
        def owner(*args,**kwargs):
            work=kwargs['benchmark_work']
            if claim:
                b.claim(self.root,work,'next-owner')
                b.save(self.root/'control/active-review.json',{'status':'running','review_id':'next-owner','session_id':SID})
            return {'status':'completed'}
        with patch.object(sv,'ROOT',self.root),patch.object(sv,'profile_metadata'),patch.object(sv,'review',side_effect=owner) as review, \
             patch('continuation.scan'),patch('operations_recovery.project'),patch('live_plan.project'),patch('research_cycle.project'), \
             patch('oversight_dispatch.next_task') as oversight:
            sv.tick();oversight.assert_not_called()
            return review

    def test_g002_supervisor_claim_preserves_identity_budget_history(self):
        before=copy.deepcopy(b.state_read(self.root));review=self.tick(claim=True)
        self.assertEqual(review.call_count,1);work=review.call_args.kwargs['benchmark_work']
        self.assertEqual((work['checkpoint_id'],work['phase']),(self.cp['id'],'integration'))
        c=self.checkpoint();self.assertEqual(c['blocker'],'scored-deployment-bindings-incomplete')
        self.assertEqual(c['active_claim']['review_id'],'next-owner')
        self.assertEqual(c['generation'],2);self.assertEqual(c['plan'],before['checkpoints'][-1]['plan'])
        self.assertEqual(c['reserved_gpu_hours'],0);self.assertEqual(b.state_read(self.root)['checkpoints'][0],self.old)
        self.assertEqual(c['integration_continuations'][0]['session_id'],SID)

    def test_duplicate_restart_same_later_owner_and_new_evidence(self):
        work=b.dispatch(self.root);state=b.state_read(self.root)
        importlib.reload(b);b.dispatch(self.root);self.assertEqual(state,b.state_read(self.root))
        b.claim(self.root,work,'owner2');self.done('owner2',1)
        self.assertTrue(b.dispatch(self.root)['blocked'])
        self.done('owner2',2);self.assertEqual(b.dispatch(self.root)['phase'],'integration')
        self.assertEqual(len(self.checkpoint()['integration_continuations']),2)

    def test_report_or_path_or_review_only_change_is_not_progress(self):
        b.dispatch(self.root);self.done('owner2',1)
        p=self.root/'control/artifacts-1.json';value=b.read(p);value.update(review_id='owner2',at=b.utc())
        b.save(p,value);self.mutate(dependency_evidence=[b.ref(self.root,'control/artifacts-1.json')])
        self.assertTrue(b.dispatch(self.root)['blocked'])

    def test_failed_user_science_wrong_checkpoint_wrong_sid_no_work(self):
        base=b.read(self.root/'control/reviews/owner1/completion.json')
        variants=[{'status':'failed'},{'returncode':1},{'failure':'cap'},{'benchmark_checkpoint_id':'other'},
                  {'session_id':'other'},{'benchmark_phase':'decision'}]
        variants += [{'result':{**base['result'],key:value}} for key,value in
                     [('work_remaining',False),('needs_user',True),('next_task_kind','science')]]
        for fields in variants:
            with self.subTest(fields=fields):
                self.completion(**base);self.completion(**fields)
                self.assertEqual(self.tick().call_count,0)
                self.assertNotIn('integration_continuations',self.checkpoint())

    def test_stops_claims_terminal_external_no_source(self):
        original=b.state_read(self.root);cfg=b.read(self.root/'control/supervisor.json')
        for kind in ['paused','manual','capacity','operator','inflight','claim','terminal','external','no_source','reserved','freeze']:
            with self.subTest(kind=kind):
                b.save(self.root/b.STATE,original);b.save(self.root/'control/supervisor.json',cfg)
                b.save(self.root/'control/codex-capacity.json',{})
                self.completion(status='completed')
                if kind=='paused':b.save(self.root/'control/supervisor.json',{**cfg,'pause_current':True})
                if kind=='manual':b.save(self.root/'control/supervisor.json',{**cfg,'mode':'foreground'})
                if kind=='capacity':b.save(self.root/'control/codex-capacity.json',{'active':True})
                if kind=='operator':b.save(self.root/b.STATE,{**original,'operator_stopped':True})
                if kind=='inflight':b.save(self.root/'control/active-review.json',{'status':'running'})
                if kind=='claim':self.mutate(active_claim={'review_id':'busy'})
                if kind=='terminal':self.mutate(status='incomplete')
                if kind=='external':self.mutate(blocker='waiting-for-operator')
                if kind=='no_source':self.mutate(dependency_evidence=[self.source])
                if kind=='reserved':self.mutate(reserved_gpu_hours=.5)
                if kind=='freeze':self.mutate(freeze=self.source)
                work=b.dispatch(self.root);self.assertTrue(work is None or work.get('blocked'))
                self.assertNotIn('integration_continuations',self.checkpoint())

    def test_missing_changed_dependency_and_artifact(self):
        original=b.state_read(self.root)
        for target in ['control/artifacts-1.json','control/artifact-1.txt']:
            path=self.root/target;raw=path.read_bytes()
            for missing in [False,True]:
                b.save(self.root/b.STATE,original)
                if missing:path.unlink()
                else:path.write_text('{}')
                self.assertTrue(b.dispatch(self.root)['blocked']);path.write_bytes(raw)
        work=b.dispatch(self.root)
        (self.root/'control/artifact-1.txt').write_text('changed after queue')
        self.assertTrue(b.dispatch(self.root)['blocked'])
        with self.assertRaisesRegex(ValueError,'CONTINUATION_BINDING'):b.claim(self.root,work,'owner2')

    def test_claim_rechecks_pause_capacity_inflight_and_pending_sources(self):
        work=b.dispatch(self.root)
        for path,value in [('control/codex-capacity.json',{'active':True}),
                           ('control/active-review.json',{'status':'running'}),
                           ('control/supervisor.json',{'mode':'autonomous','pause_current':True})]:
            previous=b.read(self.root/path,{})
            b.save(self.root/path,value)
            with self.assertRaises(ValueError):b.claim(self.root,work,'racing-owner')
            b.save(self.root/path,previous)
        self.assertIsNone(self.checkpoint()['active_claim'])

    def test_missing_hash_and_artifact_removal_do_not_create_progress(self):
        p=self.root/'control/artifacts-1.json';v=b.read(p)
        v['candidate']['files'].append({'role':'dependencies',**self.source});b.save(p,v)
        self.mutate(dependency_evidence=[b.ref(self.root,'control/artifacts-1.json')])
        b.dispatch(self.root);self.done('owner2',1)
        self.assertTrue(b.dispatch(self.root)['blocked'])
        v=b.read(p);v['candidate']['files'][0].pop('sha256');b.save(p,v)
        self.mutate(dependency_evidence=[b.ref(self.root,'control/artifacts-1.json')])
        self.assertTrue(b.dispatch(self.root)['blocked'])

    def test_due_time_reserve_cap_finalization_priority(self):
        self.completion(next_review_at=b.utc(self.now+50))
        self.assertEqual(self.tick().call_count,0)
        self.completion(next_review_at=b.utc(self.now-300))
        with patch.object(b.time,'time',return_value=self.now+28801):
            self.assertTrue(b.dispatch(self.root)['blocked'])
        with patch.object(b.time,'time',return_value=self.now+28700):
            work=b.dispatch(self.root);self.assertIn(work['wall_seconds'],(99,100))
        cfg=b.read(self.root/b.CONFIG);cfg['stage_checkpoints'].append({'id':'final-artifact-freeze','due_at':b.utc(self.now-1)})
        b.save(self.root/b.CONFIG,cfg);b.project(self.root,self.now)
        self.assertEqual(b.dispatch(self.root)['phase'],'finalization')

    def test_configurable_bounded_turn_count(self):
        cfg=b.read(self.root/b.CONFIG);cfg['max_integration_continuations']=1;b.save(self.root/b.CONFIG,cfg)
        b.dispatch(self.root);self.done('owner2',2)
        self.assertTrue(b.dispatch(self.root)['blocked'])

    def test_pending_completion_changed_rejected_and_claim_stop_race(self):
        work=b.dispatch(self.root);self.completion(status='failed')
        self.assertTrue(b.dispatch(self.root)['blocked'])
        with self.assertRaises(ValueError):b.claim(self.root,work,'owner2')

if __name__=='__main__':unittest.main()
