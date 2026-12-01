"""Missing-sample intent fixtures; never execute md_ai_kit or a model."""
import argparse
from copy import deepcopy
import json
from pathlib import Path
import tempfile
import time
import unittest

from tools.self_evolution.controller import initialize
from tools.self_evolution.store import Store
from tools.self_evolution import tree_search as tree
from tools.self_evolution.native_tools import parser, run


class MissingSampleRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)/'run'
        executor={'kind':'mdak','gpus':1,'timeout_seconds':100,'job':{'num_gpus':1,'cluster':'fixture'},
                  'batch':{'config':{},'runtime_foundation':'/frozen/foundation-A','infra':{'enabled':True,'max_active_episodes':2}}}
        self.cfg={'id':'missing-sample-cpu','deadline':time.time()+3600,'limits':{'max_workers':4,'max_gpus':2},
            'algorithm':{'mode':'shared','required_scopes':['room'],'common_runtime_sha256':'frozen-A','conditions_version':'tree_scientific_v1'},
            'agent_native':{'enabled':True,'goal':'CPU fixture'},'tree_search':{'enabled':True},'search':{'enabled':False,'scopes':{'room':{'model':'actor-fixture',
                'episodes':[{'episode_id':'e'+str(i),'instruction':'Public goal'} for i in range(6)],
                'executor':executor,'smoke':{'timeout_seconds':5,'review_seconds':5}}}}}
        initialize(self.root,self.cfg);self.store=Store(self.root);self.addCleanup(self.store.close)
        source=Path(self.tmp.name)/'source';source.mkdir();(source/'prompt.md').write_text('Frozen algorithm')
        self.store.add_candidate('B0',source);tree.ensure_schema(self.store)

    def failed(self, valid=5, released=True):
        from tools.self_evolution.algorithm_coverage import enqueue_stage
        receipt=enqueue_stage(self.store,self.cfg,'B0','original',target_count=6,batch_size=6)
        tid=receipt['tasks'][0]['id']
        self.store.db.execute("UPDATE tasks SET state='done' WHERE kind='smoke'")
        claimed=self.store.claim('fixture',self.cfg['limits']);self.assertEqual(claimed['id'],tid)
        rows=[{'model':'actor-fixture','split':'dev','episode_id':'e'+str(i),'valid':True,'success':i==0,'metrics':{}} for i in range(valid)]
        result={'outcome':'infra_error','failure':{'code':'LOCAL_PROTOCOL_ERROR','message':'Synthetic stopped sample','retryable':False},
                'evaluations':rows,'release':{'scheduler_released':released}}
        self.store.finish(tid,claimed['attempt_id'],result)
        return self.store.task(tid),claimed['attempt_id']

    def test_five_valid_one_missing_queues_only_one_and_preserves_records(self):
        original,attempt=self.failed()
        attempt_before=dict(self.store.db.execute('SELECT * FROM attempts WHERE id=?',(attempt,)).fetchone())
        reservations=[tuple(row) for row in self.store.db.execute('SELECT * FROM tree_measurements')]
        receipt=tree.retry_missing(self.store,self.cfg,original['id'],'Protocol recovered under identical frozen conditions')
        new=self.store.task(receipt['recovery_task_id'])
        self.assertEqual([u['episode_id'] for u in new['spec']['units']],['e5'])
        self.assertEqual(receipt['excluded_valid_episode_ids'],['e0','e1','e2','e3','e4'])
        self.assertEqual(new['state'],'ready');self.assertEqual(new['attempts'],0)
        for key in ('model','algorithm_binding','batch','job','split'):
            self.assertEqual(new['spec'][key],original['spec'][key])
        self.assertEqual(new['spec']['tree_missing_recovery']['source_attempt_id'],attempt)
        self.assertEqual(self.store.task(original['id']),original)
        self.assertEqual(dict(self.store.db.execute('SELECT * FROM attempts WHERE id=?',(attempt,)).fetchone()),attempt_before)
        self.assertEqual([tuple(row) for row in self.store.db.execute('SELECT * FROM tree_measurements')],reservations)
        again=tree.retry_missing(self.store,self.cfg,original['id'],'Repeated operator command')
        self.assertTrue(again['deduplicated']);self.assertEqual(again['recovery_task_id'],new['id'])
        self.assertEqual(sum(t['kind']=='evaluate' for t in self.store.tasks()),2)
        with self.assertRaisesRegex(ValueError,'tree-retry-missing'):self.store.resume(original['id'])

    def test_other_inflight_recovery_is_not_queued_twice(self):
        original,_=self.failed()
        spec=deepcopy(original['spec']);spec['units']=spec['units'][-1:]
        spec['tree_missing_recovery']={'source_task_id':'another-related-task','source_attempt_id':'another-attempt'}
        existing=self.store.enqueue('evaluate',spec,scope=original['scope'],candidate_id='B0',max_attempts=1,dedupe_key='already-recovering')
        receipt=tree.retry_missing(self.store,self.cfg,original['id'],'Observe existing recovery')
        self.assertIsNone(receipt['recovery_task_id']);self.assertEqual(receipt['missing_episode_ids'],[])
        self.assertEqual(receipt['excluded_active_episode_ids'],['e5']);self.assertIn(existing,receipt['active_recovery_task_ids'])
        self.assertEqual(sum(t['kind']=='evaluate' for t in self.store.tasks()),2)

    def test_waiting_existing_recovery_recomputes_after_it_fails(self):
        original,_=self.failed()
        spec=deepcopy(original['spec']);spec['units']=spec['units'][-1:]
        existing=self.store.enqueue('evaluate',spec,scope=original['scope'],candidate_id='B0',max_attempts=1,dedupe_key='existing-inflight')
        waiting=tree.retry_missing(self.store,self.cfg,original['id'],'Observe the other attempt')
        self.assertEqual(waiting['recovery_state'],'waiting_existing_recovery')
        self.assertIsNone(waiting['recovery_task_id'])
        self.store.db.execute("UPDATE tasks SET state='done' WHERE kind='smoke'")
        claimed=self.store.claim('other',self.cfg['limits']);self.assertEqual(claimed['id'],existing)
        self.store.finish(existing,claimed['attempt_id'],{'outcome':'infra_error','failure':{'code':'TRANSIENT_FIXTURE','retryable':False},'release':{'scheduler_released':False}})
        still_waiting=tree.retry_missing(self.store,self.cfg,original['id'],'Unknown remote release still owns the sample')
        self.assertEqual(still_waiting['recovery_state'],'waiting_existing_recovery')
        self.store.set_meta('remote_reconciliation:'+claimed['attempt_id'],{'terminal':True,'state':'FAILED'})
        resumed=tree.retry_missing(self.store,self.cfg,original['id'],'The other attempt has now released')
        self.assertTrue(resumed['recomputed_after_wait']);self.assertEqual(resumed['recovery_state'],'ready')
        self.assertEqual(resumed['missing_episode_ids'],['e5'])
        self.assertEqual(len(self.store.task(resumed['recovery_task_id'])['spec']['units']),1)
        again=tree.retry_missing(self.store,self.cfg,original['id'],'Repeat after enqueue')
        self.assertEqual(again['recovery_task_id'],resumed['recovery_task_id']);self.assertTrue(again['deduplicated'])
        events=self.store.db.execute("SELECT COUNT(*) FROM events WHERE type='tree_missing_samples_recovery' AND task_id=?",(original['id'],)).fetchone()[0]
        self.assertEqual(events,2)


    def test_changed_runtime_or_model_is_rejected_without_tasks(self):
        original,_=self.failed();before=len(self.store.tasks())
        changed=deepcopy(self.cfg);changed['search']['scopes']['room']['executor']['batch']['runtime_foundation']='/new/foundation-B'
        with self.assertRaisesRegex(ValueError,'conditions changed'):tree.retry_missing(self.store,changed,original['id'],'A new runtime is not comparable')
        changed=deepcopy(self.cfg);changed['search']['scopes']['room']['model']='another-model'
        with self.assertRaisesRegex(ValueError,'conditions changed'):tree.retry_missing(self.store,changed,original['id'],'Do not change model')
        self.assertEqual(len(self.store.tasks()),before)

    def test_unreleased_or_expired_source_cannot_spawn_recovery(self):
        original,_=self.failed(released=False)
        with self.assertRaisesRegex(ValueError,'allocation is released'):tree.retry_missing(self.store,self.cfg,original['id'],'Unknown release')
        self.cfg['deadline']=time.time()-1
        with self.assertRaisesRegex(ValueError,'deadline'):tree.retry_missing(self.store,self.cfg,original['id'],'Too late')
        self.assertEqual(sum(t['kind']=='evaluate' for t in self.store.tasks()),1)

    def test_collection_failure_requires_same_job_receipt_before_new_measurement(self):
        original,_=self.failed()
        issue={'code':'RESULT_COLLECTION_FAILED','message':'Lost only the file transfer','retryable':False}
        self.store.db.execute('UPDATE tasks SET failure=? WHERE id=?',(json.dumps(issue),original['id']))
        with self.assertRaisesRegex(ValueError,'original collected result first'):
            tree.retry_missing(self.store,self.cfg,original['id'],'Do not duplicate a potentially completed episode')
        self.assertEqual(sum(t['kind']=='evaluate' for t in self.store.tasks()),1)


    def test_no_valid_samples_can_still_resume_existing_task(self):
        original,_=self.failed(valid=0)
        self.store.resume(original['id'])
        self.assertEqual(self.store.task(original['id'])['state'],'ready')
        self.assertEqual(self.store.task(original['id'])['max_attempts'],2)


    def test_full_valid_batch_has_no_missing_work_and_cli_reaches_same_queue(self):
        original,_=self.failed(valid=6)
        root=argparse.ArgumentParser();parser(root.add_subparsers(dest='command',required=True))
        args=root.parse_args(['native-tools','tree-retry-missing','--task',original['id'],'--reason','Only inspect missing work'])
        receipt=run(self.store,args)
        self.assertIsNone(receipt['recovery_task_id']);self.assertEqual(receipt['missing_episode_ids'],[])
        self.assertEqual(sum(t['kind']=='evaluate' for t in self.store.tasks()),1)


if __name__=='__main__':unittest.main()
