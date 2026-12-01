"""CPU contracts for tree intent and recovery; no navigation/model/GPU claims."""
from copy import deepcopy
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from tools.self_evolution.controller import initialize
from tools.self_evolution.store import Store
from tools.self_evolution import tree_search as tree
from tools.self_evolution.shared_search import summarize, choose
from tools.self_evolution.algorithm_coverage import enqueue_stage
from tools.self_evolution.native_tools import parser, run


class TreeTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)/'run'
        self.cfg={'id':'tree-cpu-fixture','deadline':time.time()+7200,'limits':{'max_workers':8,'max_gpus':0,'resource_classes':{'implementation':3,'cpu':8}},
            'agent_native':{'enabled':True,'goal':'Test shared tree contracts','provider':'fixture','profile':'fixture','model':'outer-fixture','reasoning_effort':'low'},
            'algorithm':{'mode':'shared','required_scopes':['a','b'],'common_runtime_sha256':'cpu-fixture','baseline_candidate_id':'B0'},
            'tree_search':{'enabled':True,'initial_batch_size':1,'batch_size':1},
            'search':{'enabled':False,'scopes':{s:{'model':'actor-fixture','batch_size':1,
                'episodes':[{'episode_id':s+str(i),'instruction':'Public fixture goal'} for i in range(3)],
                'selection':{'episodes':[{'episode_id':s+'selection','instruction':'Public fixture selection'}]},
                'executor':{'kind':'command','argv':['true'],'gpus':0,'timeout_seconds':5},
                'smoke':{'timeout_seconds':5,'review_seconds':5}} for s in ['a','b']}}}
        initialize(self.root,self.cfg);self.store=Store(self.root);self.addCleanup(self.store.close)
        self.src=Path(self.tmp.name)/'source';self.src.mkdir();(self.src/'prompt.md').write_text('baseline')
        self.store.add_candidate('B0',self.src);tree.ensure_schema(self.store)

    def research(self, parents=('B0','B0')):
        bodies=[{'benchmark_scopes':['a','b'],'parent_candidate_id':parent,'title':'Mechanism '+str(i),
            'hypothesis':'Independent mechanism '+str(i),'implementation_outline':'Implement generic mechanism',
            'validation':'Compare fixed DEV','falsification':'No better feedback','evidence_refs':['public-dev'],
            'inspiration_ids':[]} for i,parent in enumerate(parents)]
        tid=self.store.enqueue('research',{'kind':'command','argv':['true'],'gpus':0,'timeout_seconds':5},max_attempts=1)
        result={'outcome':'completed','research_review':{'proposals':bodies}}
        self.store.db.execute("UPDATE tasks SET state='done',result=? WHERE id=?",(json.dumps(result),tid))
        return tid,tree.import_review(self.store,self.cfg,tid)['proposal_ids']

    def result(self, cid, scope, episode, success=False, split='dev', **extra):
        identifier='observed-'+str(self.store.db.execute('SELECT COUNT(*) FROM evaluations').fetchone()[0])
        self.store.db.execute('INSERT INTO evaluations(task_id,attempt_id,candidate_id,scope,model,split,episode_id,valid,success,metrics,failure,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
            (identifier,identifier,cid,scope,extra.get('model','actor-fixture'),split,episode,int(extra.get('valid',True)),int(success),'{}',None,time.time()))

    def test_all_research_suggestions_persist_and_same_parent_implements_independently(self):
        tid,ids=self.research();self.assertEqual(len(ids),2)
        self.assertEqual(tree.import_review(self.store,self.cfg,tid)['proposal_ids'],ids)
        one=tree.implement(self.store,self.cfg,ids[0]);two=tree.implement(self.store,self.cfg,ids[1])
        self.assertNotEqual(one['task_id'],two['task_id'])
        self.assertEqual(tree.implement(self.store,self.cfg,ids[0])['task_id'],one['task_id'])
        claimed=[self.store.claim('fixture',self.cfg['limits']) for _ in range(2)]
        self.assertTrue(all(t and t['scope']=='__shared__' and t['spec']['gpus']==0 for t in claimed))
        self.assertEqual({t['candidate_id'] for t in claimed},{'B0'})
        reopened=Store(self.root);self.addCleanup(reopened.close)
        self.assertEqual({p['state'] for p in tree.proposals(reopened)},{'implementing'})

    def test_dispositions_and_parent_identity_are_durable(self):
        _,ids=self.research();tree.set_proposal(self.store,self.cfg,ids[1],'deferred','Need comparison first')
        self.assertEqual(tree.proposals(self.store)[1]['disposition_reason'],'Need comparison first')
        with self.assertRaisesRegex(ValueError,'Resume or accept'):tree.implement(self.store,self.cfg,ids[1])
        tree.set_proposal(self.store,self.cfg,ids[1],'accepted','New evidence')
        receipt=tree.implement(self.store,self.cfg,ids[1])
        with self.assertRaisesRegex(ValueError,'implemented proposal'):tree.set_proposal(self.store,self.cfg,ids[1],'rejected','Changed mind')
        task=self.store.task(receipt['task_id'])
        self.store.db.execute("UPDATE tasks SET state='unavailable',failure=? WHERE id=?",(json.dumps({'code':'FIRST_ERROR'}),task['id']))
        self.assertEqual(tree.materialize(self.store,self.cfg,task['id'])['state'],'blocked')
        self.assertEqual(next(p for p in tree.proposals(self.store) if p['id']==ids[1])['disposition_reason'],'FIRST_ERROR')

    def test_materialized_child_uses_registered_source_parent_and_reference_edges(self):
        _,ids=self.research();receipt=tree.implement(self.store,self.cfg,ids[0]);tid=receipt['task_id']
        (self.src/'prompt.md').write_text('child')
        self.store.add_candidate('C1',self.src,parent_id='B0')
        self.store.db.execute("UPDATE tasks SET state='done',result=? WHERE id=?",(json.dumps({'outcome':'completed','candidate_id':'C1'}),tid))
        self.assertEqual(tree.materialize(self.store,self.cfg,tid)['candidate_id'],'C1')
        self.assertTrue(tree.materialize(self.store,self.cfg,tid)['deduplicated'])
        view=tree.projection(self.store,self.cfg)
        self.assertEqual(next(n for n in view['nodes'] if n['candidate_id']=='C1')['parent_id'],'B0')
        self.assertIsNone(view['champion_id'])

    def test_stage_only_adds_missing_fixed_prefix_and_never_selection(self):
        first=enqueue_stage(self.store,self.cfg,'B0','stage1',target_count=1)
        self.assertEqual(len(first['tasks']),2)
        tasks=self.store.tasks();self.assertEqual(sum(t['kind']=='smoke' for t in tasks),2)
        self.assertEqual({t['spec']['split'] for t in tasks if t['kind']=='evaluate'},{'dev'})
        for t in tasks:
            if t['kind']=='evaluate':self.assertTrue(t['dependencies'])
        # A different caller key or future physical batch width cannot duplicate
        # already accepted samples, including failures.
        self.cfg['tree_search']['batch_size']=2
        second=enqueue_stage(self.store,self.cfg,'B0','stage2',target_count=3)
        self.assertEqual(len(second['tasks']),2)
        units=[(t['scope'],u['episode_id']) for t in self.store.tasks() if t['kind']=='evaluate' for u in t['spec']['units']]
        self.assertEqual(len(units),6);self.assertEqual(len(set(units)),6)
        self.assertEqual(enqueue_stage(self.store,self.cfg,'B0','stage3',target_count=3)['tasks'],[])
        with self.assertRaisesRegex(ValueError,'complete comparable DEV'):enqueue_stage(self.store,self.cfg,'B0','select',split='selection')
        with self.assertRaisesRegex(ValueError,'another frozen'):enqueue_stage(self.store,self.cfg,'B0','stage1',target_count=2)

    def test_interrupted_stage_recovers_reserved_measurements_without_duplicates(self):
        original=self.store.enqueue;calls=[]
        def interrupted(*args,**kwargs):
            if args[0]=='evaluate':
                calls.append(1)
                if len(calls)==2:raise RuntimeError('simulated process interruption')
            return original(*args,**kwargs)
        with patch.object(self.store,'enqueue',side_effect=interrupted):
            with self.assertRaisesRegex(RuntimeError,'interruption'):enqueue_stage(self.store,self.cfg,'B0','recover',target_count=1)
        other=enqueue_stage(self.store,self.cfg,'B0','another-key',target_count=1)
        self.assertEqual(other['tasks'],[])
        done=enqueue_stage(self.store,self.cfg,'B0','recover',target_count=1)
        self.assertEqual(len(done['tasks']),2)
        self.assertEqual(sum(t['kind']=='evaluate' for t in self.store.tasks()),2)
        self.assertTrue(all(r['task_id'] for r in self.store.db.execute('SELECT task_id FROM tree_measurements')))

    def test_changed_second_condition_rejected_before_creating_smoke(self):
        self.cfg['search']['scopes']['b']['model']='other'
        with self.assertRaisesRegex(ValueError,'conditions changed'):enqueue_stage(self.store,self.cfg,'B0','bad',target_count=1)
        self.assertEqual(self.store.tasks(),[])

    def test_plan_read_is_deterministic_and_stale_accept_is_rejected(self):
        one=tree.plan(self.store,self.cfg)
        self.store.event('dashboard_refreshed');two=tree.plan(self.store,self.cfg)
        self.assertEqual(one,two);self.assertEqual(self.store.meta('tree_decision_index',0),0)
        self.result('B0','a','a0')
        with self.assertRaisesRegex(ValueError,'stale'):tree.accept_plan(self.store,self.cfg,one,'stale','Proceed')
        current=tree.plan(self.store,self.cfg)
        accepted=tree.accept_plan(self.store,self.cfg,current,'accepted','Measure initial fixed prefix')
        self.assertEqual(self.store.meta('tree_decision_index'),1)
        self.assertEqual(accepted['actions'][0]['action'],'evaluate')
        self.assertTrue(tree.accept_plan(self.store,self.cfg,current,'accepted','Same decision')['deduplicated'])

    def test_plan_can_reserve_two_different_proposals_on_same_parent(self):
        _,ids=self.research()
        for scope in ('a','b'):
            for i in range(3):self.result('B0',scope,scope+str(i))
        proposed=tree.plan(self.store,self.cfg,2)
        self.assertEqual([a['action'] for a in proposed['actions']],['expand','expand'])
        self.assertEqual({a['candidate_id'] for a in proposed['actions']},{'B0'})
        self.assertEqual({a['proposal_id'] for a in proposed['actions']},set(ids))
        result=tree.accept_plan(self.store,self.cfg,proposed,'siblings','Explore distinct mechanisms')
        self.assertEqual(len(result['receipts']),2)
        self.assertEqual(sum(t['kind']=='proposal' for t in self.store.tasks()),2)

    def test_selection_is_explicit_and_champion_does_not_follow_newest(self):
        for scope in ('a','b'):
            for i in range(3):self.result('B0',scope,scope+str(i))
        selection=enqueue_stage(self.store,self.cfg,'B0','shortlist',split='selection')
        self.assertEqual(len(selection['tasks']),2)
        self.assertTrue(tree.projection(self.store,self.cfg)['nodes'][0]['selection_nominated'])
        with self.assertRaisesRegex(ValueError,'complete comparable'):tree.set_champion(self.store,self.cfg,'B0','Insufficient')
        self.assertIsNone(tree.projection(self.store,self.cfg)['champion_id'])

    def test_native_tools_execute_real_queue_operations(self):
        import argparse
        root=argparse.ArgumentParser();parser(root.add_subparsers(dest='command',required=True))
        _,ids=self.research()
        args=root.parse_args(['native-tools','tree-implement','--proposal',ids[0],'--reason','CPU fixture'])
        receipt=run(self.store,args)
        self.assertEqual(self.store.task(receipt['task_id'])['kind'],'proposal')
        args=root.parse_args(['native-tools','enqueue-stage','--candidate','B0','--key','via-cli','--target','1'])
        self.assertEqual(len(run(self.store,args)['tasks']),2)
        self.assertEqual(run(self.store,root.parse_args(['native-tools','tree-status']))['proposals'][0]['state'],'implementing')
        with self.assertRaisesRegex(ValueError,'separate explicit nomination'):
            run(self.store,root.parse_args(['native-tools','evaluate-version','--candidate','B0','--key','legacy']))

    def test_controller_finish_hooks_import_and_materialize_actual_store_tasks(self):
        from tools.self_evolution.controller import Controller
        from tools.self_evolution.research import enqueue
        config=deepcopy(self.cfg)
        config['research_agent']={'enabled':True,'execution':{'provider':'fixture','profile':'fixture','model':'outer-fixture','reasoning_effort':'low'}}
        (self.root/'evolution.json').write_text(json.dumps(config))
        controller=Controller(self.root);self.addCleanup(controller.close)
        receipt=enqueue(controller.store,config,'Explore independent mechanisms','hook-fixture')
        task=controller.store.claim(controller.owner,config['limits'])
        self.assertEqual(task['id'],receipt['task_id'])
        body={'benchmark_scopes':['a','b'],'parent_candidate_id':'B0','hypothesis':'A new common mechanism',
            'implementation_outline':'Implement shared code','validation':'Fixed DEV','falsification':'No gain','evidence_refs':['public facts']}
        controller._complete(task,{'outcome':'completed','research_review':{'summary':'Explore this design','findings':[],
            'proposals':[body],'memory':{'status':'not_configured','receipts':[],'limitations':[]}}})
        imported=tree.proposals(controller.store)
        self.assertEqual(len(imported),1)
        proposed=tree.implement(controller.store,config,imported[0]['id'])
        task=controller.store.claim(controller.owner,config['limits'])
        self.assertEqual(task['id'],proposed['task_id'])
        source=self.root/'attempts'/task['attempt_id']/'source';source.mkdir(parents=True)
        (source/'prompt.md').write_text('Independent changed source for CPU contract')
        controller._complete(task,{'outcome':'completed','candidate':{'artifact':str(source),'proposal':'Changed generic mechanism'}})
        saved=tree.proposals(controller.store)[0]
        self.assertEqual(saved['state'],'materialized')
        self.assertEqual(next(c for c in controller.store.candidates() if c['id']==saved['candidate_id'])['parent_id'],'B0')


    def test_adopt_validates_original_released_artifact_without_rewriting_failure(self):
        root=Path(__file__).resolve().parents[3]
        node='/home/user/.config/nvm/versions/node/v24.15.0/bin/node'
        for scope in self.cfg['search']['scopes'].values():scope['candidate_preparation']={'dependency_root':str(root),'node':node}
        (self.root/'evolution.json').write_text(json.dumps(self.cfg))
        _,ids=self.research();receipt=tree.implement(self.store,self.cfg,ids[0])
        task=self.store.claim('fixture',self.cfg['limits']);self.assertEqual(task['id'],receipt['task_id'])
        source=self.root/'attempts'/task['attempt_id']/'source';source.mkdir(parents=True)
        (source/'prompt.md').write_text('Recovered independent mechanism')
        (source/'candidate.json').write_text(json.dumps({'plugins':[{'id':'fixture','entry':'plugin.mjs','tools':['fixture']}]}))
        (source/'plugin.mjs').write_text('export function apply(ctx){ctx.tools.register({name:"fixture",description:"CPU test",parameters:{type:"object",properties:{}},output:{schema:{type:"string"},render:v=>v},execute:async()=>{throw Error("Must not execute")}})}')
        with self.assertRaisesRegex(ValueError,'terminal'):tree.adopt(self.store,self.cfg,ids[0],'Not finished')
        original={'outcome':'infra_error','failure':{'code':'REQUIRED_VALIDATION_ARTIFACT_UNAVAILABLE','message':'Original hidden path','retryable':False},'release':{'process_group_released':True}}
        self.store.finish(task['id'],task['attempt_id'],original)
        tree.materialize(self.store,self.cfg,task['id']);before=self.store.task(task['id'])
        adopted=tree.adopt(self.store,self.cfg,ids[0],'Restore validated engineering artifact')
        validation=json.loads(Path(adopted['validation_receipt']).read_text())
        self.assertEqual(validation['status'],'passed');self.assertEqual(validation['tools'],['fixture'])
        self.assertEqual(validation['model_calls'],0);self.assertEqual(validation['gpu_submissions'],0)
        self.assertEqual(self.store.task(task['id']),before)
        self.assertEqual(next(p for p in tree.proposals(self.store) if p['id']==ids[0])['state'],'materialized')
        self.assertEqual(next(c for c in self.store.candidates() if c['id']==adopted['candidate_id'])['parent_id'],'B0')
        again=tree.adopt(self.store,self.cfg,ids[0],'Same recovery')
        self.assertTrue(again['deduplicated']);self.assertEqual(again['candidate_id'],adopted['candidate_id'])
        self.assertEqual(sum(t['kind']=='proposal' for t in self.store.tasks()),1)
        self.assertFalse(any(t['kind']=='evaluate' for t in self.store.tasks()))


    def test_adoption_supersedes_only_its_incident_and_prevents_repeat_rescue(self):
        from tools.self_evolution import recovery
        from tools.self_evolution.controller import Controller
        self.cfg['recovery_agent']={'enabled':True,'authorization':'CPU recovery contract fixture','enabled_after_event_id':0}
        (self.root/'evolution.json').write_text(json.dumps(self.cfg))
        _,ids=self.research();receipt=tree.implement(self.store,self.cfg,ids[0])
        task=self.store.claim('fixture',self.cfg['limits']);self.assertEqual(task['id'],receipt['task_id'])
        source=self.root/'attempts'/task['attempt_id']/'source';source.mkdir(parents=True)
        (source/'prompt.md').write_text('Recoverable prompt implementation')
        original={'outcome':'infra_error','failure':{'code':'REQUIRED_VALIDATION_ARTIFACT_UNAVAILABLE','message':'Preserve original failure','retryable':False},'release':{'process_group_released':True}}
        self.store.finish(task['id'],task['attempt_id'],original);tree.materialize(self.store,self.cfg,task['id'])
        failed_before=self.store.task(task['id'])
        controller=Controller(self.root);self.addCleanup(controller.close)
        self.assertTrue(recovery.tick(controller))
        incident=self.store.meta(recovery.KEY)['active'];diagnostic=self.store.claim('diagnostic',self.cfg['limits'])
        self.assertEqual(diagnostic['id'],incident['diagnostic_task_id'])
        self.store.finish(diagnostic['id'],diagnostic['attempt_id'],{'outcome':'infra_error',
            'failure':{'code':'INVALID_DIAGNOSTIC_JSON','message':'Preserve rescue failure','retryable':False},'release':{'process_group_released':True}})
        recovery.tick(controller);self.assertEqual(self.store.meta(recovery.KEY)['state'],'needs_attention')
        diagnostic_before=self.store.task(diagnostic['id'])
        adopted=tree.adopt(self.store,self.cfg,ids[0],'Engineering validation recovered this source')
        resolved=self.store.meta(recovery.KEY)['active']
        self.assertEqual(resolved['id'],incident['id']);self.assertEqual(resolved['state'],'superseded')
        self.assertEqual(resolved['resolution']['candidate_id'],adopted['candidate_id'])
        self.assertEqual(self.store.task(task['id']),failed_before)
        self.assertEqual(self.store.task(diagnostic['id']),diagnostic_before)
        self.assertIsNone(recovery._blocking_error(self.store,self.store.task(task['id']),{}))
        for _ in range(3):self.assertFalse(recovery.tick(controller))
        self.assertEqual(sum(t['kind']=='controller_recovery' for t in self.store.tasks()),1)
        # An unrelated failure still gets its own diagnosis. Replaying adoption
        # must not replace the active unrelated incident with the old one.
        unrelated=self.store.enqueue('development',{'kind':'codex','prompt':'Unrelated CPU fixture','gpus':0},max_attempts=1)
        claimed=self.store.claim('other',self.cfg['limits']);self.assertEqual(claimed['id'],unrelated)
        self.store.finish(unrelated,claimed['attempt_id'],{'outcome':'infra_error','failure':{'code':'UNRELATED_ERROR','message':'Not adopted','retryable':False},'release':{'process_group_released':True}})
        self.assertTrue(recovery.tick(controller));active=self.store.meta(recovery.KEY)['active']['id']
        tree.adopt(self.store,self.cfg,ids[0],'Idempotent replay')
        self.assertEqual(self.store.meta(recovery.KEY)['active']['id'],active)
        # A metadata receipt alone is insufficient if its candidate disappears.
        self.store.db.execute('DELETE FROM candidate_benchmarks WHERE candidate_id=?',(adopted['candidate_id'],))
        self.store.db.execute('DELETE FROM candidates WHERE id=?',(adopted['candidate_id'],))
        self.assertEqual(recovery._blocking_error(self.store,self.store.task(task['id']),{})['code'],'REQUIRED_VALIDATION_ARTIFACT_UNAVAILABLE')
        with self.assertRaisesRegex(ValueError,'no longer has a matching candidate'):tree.adopt(self.store,self.cfg,ids[0],'Broken evidence')


    def test_resume_restores_proposal_lifecycle_and_expansion_pending(self):
        _,ids=self.research();receipt=tree.implement(self.store,self.cfg,ids[0])
        task=self.store.claim('fixture',self.cfg['limits']);self.assertEqual(task['id'],receipt['task_id'])
        self.store.finish(task['id'],task['attempt_id'],{'outcome':'infra_error','failure':{'code':'PREPARE_FAILED','retryable':False},'release':{'process_group_released':True}})
        tree.materialize(self.store,self.cfg,task['id'])
        self.assertEqual(next(p for p in tree.proposals(self.store) if p['id']==ids[0])['state'],'blocked')
        attempt_before=dict(self.store.db.execute('SELECT * FROM attempts WHERE id=?',(task['attempt_id'],)).fetchone())
        self.store.resume(task['id'])
        self.assertEqual(next(p for p in tree.proposals(self.store) if p['id']==ids[0])['state'],'implementing')
        resumed=self.store.claim('resumed',self.cfg['limits'])
        self.assertEqual(resumed['id'],task['id']);self.assertEqual(resumed['attempts'],2)
        self.assertEqual(dict(self.store.db.execute('SELECT * FROM attempts WHERE id=?',(task['attempt_id'],)).fetchone()),attempt_before)
        for scope in ('a','b'):
            for i in range(3):self.result('B0',scope,scope+str(i))
        suggested=tree.plan(self.store,self.cfg,2)
        self.assertTrue(suggested['actions'])
        self.assertNotIn(ids[0],[a.get('proposal_id') for a in suggested['actions']])
        self.assertTrue(all(a['statistics']['pending_expansions']>=1 for a in suggested['actions']))
        self.assertEqual(next(p for p in tree.projection(self.store,self.cfg)['proposals'] if p['id']==ids[0])['state'],'implementing')
        with self.store.transaction():self.assertIsNone(tree.mark_implementation_resumed(self.store,task['id']))


    def test_stop_and_missing_parent_prevent_implementation(self):
        _,ids=self.research();self.store.set_meta('status','stopped')
        with self.assertRaisesRegex(ValueError,'Inactive'):tree.implement(self.store,self.cfg,ids[0])
        with self.assertRaisesRegex(ValueError,'Inactive'):enqueue_stage(self.store,self.cfg,'B0','stopped',target_count=1)
        self.assertEqual(sum(t['kind']=='proposal' for t in self.store.tasks()),0)

    def test_dynamic_job_plan_is_recorded_and_cannot_raise_user_ceiling(self):
        # New candidate epoch only; never rewrite a previously bound source.
        self.cfg['algorithm']['conditions_version']='tree_scientific_v1'
        self.cfg['limits']['max_gpus']=2
        for settings in self.cfg['search']['scopes'].values():
            settings['executor']={'kind':'mdak','gpus':1,'timeout_seconds':30,
                'job':{'num_gpus':1,'cluster':'fixture-pool'},
                'batch':{'infra':{'enabled':True,'max_active_episodes':4,'episodes_per_gpu':4,'provider_limit':8},'config':{}}}
        (self.root/'evolution.json').write_text(json.dumps(self.cfg))
        (self.src/'prompt.md').write_text('new scientific epoch')
        self.store.add_candidate('C1',self.src,parent_id='B0')
        first=enqueue_stage(self.store,self.cfg,'C1','dynamic',target_count=2,gpus_per_job=2,batch_size=2,active_episodes=8)
        self.assertEqual(first['scheduling_plan']['gpus_per_job'],2)
        for t in self.store.tasks():
            if t['kind']=='evaluate':
                self.assertEqual(t['spec']['gpus'],2)
                self.assertEqual(t['spec']['job']['num_gpus'],2)
                self.assertEqual(t['spec']['batch']['infra']['max_active_episodes'],8)
                self.assertTrue(t['spec']['scheduling_plan_revision'])
        before=len(self.store.tasks())
        with self.assertRaisesRegex(ValueError,'user GPU ceiling'):
            enqueue_stage(self.store,self.cfg,'C1','above-user-limit',target_count=3,gpus_per_job=3)
        self.assertEqual(len(self.store.tasks()),before)
        second=enqueue_stage(self.store,self.cfg,'C1','smaller-plan',target_count=3,gpus_per_job=1,batch_size=1,active_episodes=4)
        self.assertEqual(len(second['tasks']),2)
        self.assertEqual(sum(t['kind']=='smoke' for t in self.store.tasks()),2)


    def test_scope_dispatch_keeps_failed_other_scope_and_shared_sample_identity(self):
        first=enqueue_stage(self.store,self.cfg,'B0','initial',target_count=1)
        failed=next(t for t in self.store.tasks() if t['kind']=='smoke' and t['scope']=='a')
        self.store.db.execute("UPDATE tasks SET state='unavailable',failure=? WHERE id=?",(json.dumps({'code':'SMOKE_CODEX_FAIL'}),failed['id']))
        partial=enqueue_stage(self.store,self.cfg,'B0','b-next',target_count=3,scope='b')
        self.assertEqual({t['scope'] for t in partial['tasks']},{'b'})
        self.assertEqual(len(partial['tasks']),2)
        self.assertEqual(self.store.task(failed['id'])['state'],'unavailable')
        self.assertEqual(sum(t['kind']=='smoke' and t['scope']=='a' for t in self.store.tasks()),1)
        self.assertTrue(enqueue_stage(self.store,self.cfg,'B0','b-next',target_count=3,scope='b')['deduplicated'])
        with self.assertRaisesRegex(ValueError,'another frozen'):
            enqueue_stage(self.store,self.cfg,'B0','b-next',target_count=3)
        remaining=enqueue_stage(self.store,self.cfg,'B0','all-next',target_count=3)
        self.assertEqual({t['scope'] for t in remaining['tasks']},{'a'})
        units=[(t['scope'],u['episode_id']) for t in self.store.tasks() if t['kind']=='evaluate' for u in t['spec']['units']]
        self.assertEqual(len(units),len(set(units)))

    def test_scope_dispatch_validates_all_bindings_and_preserves_selection_gate(self):
        with self.assertRaisesRegex(ValueError,'required benchmark'):
            enqueue_stage(self.store,self.cfg,'B0','unknown',scope='unknown')
        with self.assertRaisesRegex(ValueError,'every required benchmark'):
            enqueue_stage(self.store,self.cfg,'B0','partial-selection',split='selection',scope='b')
        self.cfg['search']['scopes']['a']['model']='changed'
        with self.assertRaisesRegex(ValueError,'conditions changed'):
            enqueue_stage(self.store,self.cfg,'B0','bad-binding',scope='b')
        self.assertEqual(self.store.tasks(),[])

    def test_scope_dispatch_cli(self):
        import argparse
        root=argparse.ArgumentParser();parser(root.add_subparsers(dest='command',required=True))
        args=root.parse_args(['native-tools','enqueue-stage','--candidate','B0','--key','scoped-cli','--target','1','--scope','b'])
        self.assertEqual({t['scope'] for t in run(self.store,args)['tasks']},{'b'})

    def test_route_continuation_keeps_same_task_and_old_attempt(self):
        _,ids=self.research();receipt=tree.implement(self.store,self.cfg,ids[0])
        task=self.store.claim('fixture',self.cfg['limits'])
        original=deepcopy(task['spec'])
        self.store.finish(task['id'],task['attempt_id'],{'outcome':'cancelled',
            'failure':{'code':'PROCESS_CANCELLED','message':'Owner stops stale outer route'},
            'execution_model':{'model':original['model']},'release':{'process_group_released':True}})
        tree.materialize(self.store,self.cfg,task['id'])
        config=deepcopy(self.cfg);config['tree_search']['implementation']={
            'provider':'fixture','profile':'fixture','model':'new-outer','reasoning_effort':'high'}
        continued=tree.resume_implementation_route(self.store,config,task['id'],'Use authorized new model')
        self.assertEqual(continued['task_id'],task['id'])
        self.assertEqual(self.store.task(task['id'])['spec']['model'],'new-outer')
        self.assertEqual(self.store.task(task['id'])['candidate_id'],'B0')
        old=self.store.db.execute('SELECT result FROM attempts WHERE id=?',(task['attempt_id'],)).fetchone()
        self.assertEqual(json.loads(old['result'])['execution_model']['model'],original['model'])
        self.assertTrue(tree.resume_implementation_route(self.store,config,task['id'],'Same continuation')['deduplicated'])
        claimed=self.store.claim('new-launch',self.cfg['limits'])
        self.assertEqual(claimed['id'],task['id']);self.assertEqual(claimed['attempts'],2)
        self.assertEqual(claimed['spec']['model'],'new-outer')
        config['tree_search']['implementation']['model']='another'
        with self.assertRaisesRegex(ValueError,'cancelled, released'):
            tree.resume_implementation_route(self.store,config,task['id'],'Do not alter a live launch')

    def test_route_continuation_rejects_unreleased_or_unchanged_route_and_stopped_run(self):
        _,ids=self.research();receipt=tree.implement(self.store,self.cfg,ids[0]);task=self.store.claim('fixture',self.cfg['limits'])
        self.store.finish(task['id'],task['attempt_id'],{'outcome':'cancelled','failure':{'code':'PROCESS_CANCELLED','message':'fixture'},
            'release':{'process_group_released':False}})
        config=deepcopy(self.cfg);config['tree_search']['implementation']={
            'provider':'fixture','profile':'fixture','model':'new-outer','reasoning_effort':'high'}
        with self.assertRaisesRegex(ValueError,'cancelled, released'):
            tree.resume_implementation_route(self.store,config,task['id'],'No release')
        self.store.set_meta('status','stopped')
        with self.assertRaisesRegex(ValueError,'Inactive'):
            tree.resume_implementation_route(self.store,config,task['id'],'Keep stopped')


class StatisticsTests(unittest.TestCase):
    def setUp(self):
        self.scopes={s:{'model':'actor','episodes':[{'episode_id':s+str(i)} for i in range(5)]} for s in ('a','b')}
        self.nodes=[{'id':'B0','parent_id':None,'status':'active','initial_complete':True},
                    {'id':'C1','parent_id':'B0','status':'active','initial_complete':True,'inspiration_ids':['B0']}]

    def test_only_first_valid_comparable_dev_contributes(self):
        base={'candidate_id':'C1','scope':'a','model':'actor','split':'dev','episode_id':'a0','valid':True,'success':False}
        rows=[{**base,'valid':False},base,{**base,'success':True},{**base,'episode_id':'a1','split':'selection'},
              {**base,'episode_id':'a2','model':'other'},{**base,'episode_id':'a3','comparable':False}]
        stats=summarize(self.nodes,rows,self.scopes)
        self.assertEqual(stats['own']['C1']['a'],{'success':0,'failure':1})
        self.assertEqual(stats['clade']['B0']['a'],{'success':0,'failure':1})
        self.assertEqual(stats['duplicate_evaluations'],1)
        self.assertEqual(stats['valid_evaluations'],1)
        self.assertEqual(stats['ignored_evaluations'],4)

    def test_scope_weights_do_not_follow_sample_count_or_pending_failures(self):
        rows=[{'candidate_id':'C1','scope':'a','model':'actor','split':'dev','episode_id':'a'+str(i),'valid':True,'success':True} for i in range(5)]
        nodes=[{**n,'remaining':True,'target_count':3} for n in self.nodes]
        result=choose(nodes,rows,self.scopes,[],seed='stable',pending=[{'action':'expand','proposal_id':'P','candidate_id':'B0'}])
        self.assertEqual(result['statistics']['weights'],{'a':.5,'b':.5})
        self.assertEqual(result['statistics']['valid_evaluations'],5)
        self.assertEqual(result['statistics']['pending_expansions'],1)

    def test_reference_edges_do_not_create_clade_and_cycles_rejected(self):
        nodes=[*self.nodes,{'id':'C2','parent_id':'B0','inspiration_ids':['C1']}]
        row={'candidate_id':'C2','scope':'a','model':'actor','split':'dev','episode_id':'a0','valid':True,'success':True}
        stats=summarize(nodes,[row],self.scopes)
        self.assertEqual(stats['clade']['C1']['a']['success'],0)
        self.assertEqual(stats['clade']['B0']['a']['success'],1)
        with self.assertRaisesRegex(ValueError,'cycle'):summarize([{'id':'x','parent_id':'y'},{'id':'y','parent_id':'x'}],[],self.scopes)


if __name__=='__main__':unittest.main()
