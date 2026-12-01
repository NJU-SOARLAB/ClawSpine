"""Shared source identity across benchmark conditions; synthetic CPU receipts only."""
from copy import deepcopy
import json
from pathlib import Path
import tempfile
import unittest

from tools.self_evolution.candidate import manifest
from tools.self_evolution.candidate_scope import SHARED_SCOPE, binding_for, candidate_scopes, conditions_snapshot
from tools.self_evolution.store import Store


class CandidateScopeTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)/'run';self.root.mkdir()
        self.source=Path(self.tmp.name)/'algorithm';self.source.mkdir();(self.source/'prompt.md').write_text('One general algorithm')
        self.cfg={'algorithm':{'mode':'shared','required_scopes':['r2r','rxr'],'baseline_candidate_id':'B0',
            'current_candidate_id':'B0','common_runtime_sha256':'common-runtime'},
            'search':{'enabled':False,'scopes':{scope:{'model':'qwen','benchmark':scope,
                'runtime_revision':'same-runtime','episodes':[{'episode_id':scope+'-dev','instruction':'Public task'}],
                'selection':{'episodes':[{'episode_id':scope+'-selection'}],'baseline_id':'B0'},
                'smoke':{'timeout_seconds':5,'review_seconds':5},
                'executor':{'kind':'command','argv':['true'],'gpus':0}}
                for scope in ('r2r','rxr')}}}
        self.save();self.store=Store(self.root);self.addCleanup(self.store.close)

    def save(self):
        (self.root/'evolution.json').write_text(json.dumps(self.cfg))

    def spec(self,scope):
        s=self.cfg['search']['scopes'][scope]
        return {**deepcopy(s['executor']),'model':s['model'],'split':'dev','units':s['episodes']}

    def test_one_capture_one_hash_and_two_benchmark_bindings(self):
        self.store.add_candidate('B0',self.source)
        rows=self.store.candidates();self.assertEqual(len(rows),1)
        self.assertEqual(rows[0]['scope'],SHARED_SCOPE)
        self.assertEqual(rows[0]['scopes'],['r2r','rxr'])
        expected=manifest(self.root/'candidates/B0')['sha256']
        self.assertEqual(rows[0]['artifact_sha256'],expected)
        bindings=list(self.store.db.execute('SELECT * FROM candidate_benchmarks'))
        self.assertEqual(len(bindings),2);self.assertEqual({r['artifact_sha256'] for r in bindings},{expected})
        self.assertEqual(candidate_scopes(self.store,'B0'),['r2r','rxr'])
        self.assertEqual(len(list((self.root/'candidates').iterdir())),1)

    def test_same_candidate_runs_both_scopes_with_distinct_denominators(self):
        self.store.add_candidate('B0',self.source)
        ids={scope:self.store.enqueue('evaluate',self.spec(scope),scope=scope,candidate_id='B0') for scope in ('r2r','rxr')}
        before={scope:self.store.task(tid)['spec'] for scope,tid in ids.items()}
        hashes={s['algorithm_binding']['artifact_sha256'] for s in before.values()};self.assertEqual(len(hashes),1)
        self.assertNotEqual(before['r2r']['algorithm_binding']['conditions_sha256'],before['rxr']['algorithm_binding']['conditions_sha256'])
        self.assertEqual(len([t for t in self.store.tasks() if t['kind']=='smoke']),2)
        for _ in range(4):
            task=self.store.claim('cpu-fixture',{'max_workers':2,'max_gpus':0})
            self.assertIsNotNone(task)
            if task['kind']=='smoke':
                result={'outcome':'completed','smoke_review':{'verdict':'pass','contract':'actor-task-v2',
                    'checks':{k:'pass' for k in ('observation','model','tools','action','memory','evaluator','stop_release','actor_task')},
                    'actor_task_evidence':'CPU fixture, not real navigation','reviewer':{'provider':'krill','session_id':'fixture-sid'}}}
            else:
                result={'outcome':'completed','evaluations':[{'episode_id':task['scope']+'-dev','model':'qwen','split':'dev',
                         'valid':True,'success':task['scope']=='r2r'}]}
            self.store.finish(task['id'],task['attempt_id'],result)
        rows=self.store.evaluations();self.assertEqual(len(rows),2)
        self.assertEqual({r['candidate_id'] for r in rows},{'B0'});self.assertEqual({r['scope'] for r in rows},{'r2r','rxr'})
        self.assertEqual(before,{scope:self.store.task(tid)['spec'] for scope,tid in ids.items()})

    def test_source_condition_and_actual_executor_changes_rejected_before_new_tasks(self):
        self.store.add_candidate('B0',self.source)
        altered=self.spec('r2r');altered['argv']=['different-runtime']
        with self.assertRaisesRegex(ValueError,'executor differs'):
            self.store.enqueue('evaluate',altered,scope='r2r',candidate_id='B0')
        wrong=self.spec('r2r');wrong['model']='different-model'
        with self.assertRaisesRegex(ValueError,'model differs'):
            self.store.enqueue('evaluate',wrong,scope='r2r',candidate_id='B0')
        wrong_units=deepcopy(self.spec('r2r'));wrong_units['units'][0]['instruction']='Use a different answer'
        with self.assertRaisesRegex(ValueError,'units differ'):
            self.store.enqueue('evaluate',wrong_units,scope='r2r',candidate_id='B0')
        self.cfg['search']['scopes']['r2r']['episodes'][0]['instruction']='Changed public goal';self.save()
        with self.assertRaisesRegex(ValueError,'conditions changed'):
            self.store.enqueue('evaluate',self.spec('r2r'),scope='r2r',candidate_id='B0')
        (self.root/'candidates/B0/prompt.md').write_text('Changed source')
        with self.assertRaisesRegex(ValueError,'source changed'):
            self.store.enqueue('evaluate',self.spec('rxr'),scope='rxr',candidate_id='B0')
        self.assertEqual(self.store.tasks(),[])

    def test_shared_candidate_and_parent_cannot_be_scope_specific(self):
        with self.assertRaisesRegex(ValueError,'one benchmark'):self.store.add_candidate('bad',self.source,scope='r2r')
        with self.assertRaisesRegex(ValueError,'parent'):self.store.add_candidate('bad-parent',self.source,parent_id='missing')
        self.store.add_candidate('B0',self.source)
        with self.assertRaisesRegex(ValueError,'already exists'):self.store.add_candidate('B0',self.source)
        with self.assertRaisesRegex(ValueError,'already registered'):self.store.add_candidate('alias',self.source,parent_id='B0')
        self.assertFalse((self.root/'candidates/alias').exists())
        (self.source/'prompt.md').write_text('One revised general algorithm')
        self.store.add_candidate('C1',self.source,parent_id='B0')
        self.assertEqual(self.store.candidates()[-1]['parent_id'],'B0')
        self.assertEqual(candidate_scopes(self.store,'C1'),['r2r','rxr'])


    def test_condition_snapshot_does_not_store_credentials_or_private_cohorts(self):
        self.cfg['search']['scopes']['r2r']['executor']['private_provider']={'api_key':'do-not-persist'}
        self.cfg['search']['scopes']['r2r']['selection']['episodes'][0]['private_answer']='do-not-project'
        snapshot=conditions_snapshot(self.cfg,'r2r');text=json.dumps(snapshot)
        self.assertNotIn('do-not-persist',text);self.assertNotIn('do-not-project',text)
        self.assertEqual(snapshot['model'],'qwen')

    def test_internal_generated_child_gets_both_bindings(self):
        self.store.add_candidate('B0',self.source)
        (self.source/'prompt.md').write_text('Generated common mechanism')
        with self.store.transaction():
            self.store._candidate('generated',str(self.source),'','B0','Global proposal')
        self.assertEqual(candidate_scopes(self.store,'generated'),['r2r','rxr'])
        self.assertEqual(self.store.candidates()[-1]['scope'],SHARED_SCOPE)

    def test_tree_epoch_separates_capacity_but_keeps_cluster_model_and_render_frozen(self):
        self.cfg['tree_search']={'enabled':True}
        self.cfg['algorithm']['conditions_version']='tree_scientific_v1'
        for settings in self.cfg['search']['scopes'].values():
            settings['executor']={'kind':'mdak','gpus':1,'job':{'num_gpus':1,'cluster':'original-pool'},
                'batch':{'infra':{'enabled':True,'max_active_episodes':4,'episodes_per_gpu':4,'provider_limit':8},
                         'config':{'render_width':480,'actor_model':'qwen'}}}
        self.save();self.store.add_candidate('B0',self.source)
        before=binding_for(self.store,'B0','r2r',self.cfg)
        spec=self.spec('r2r');spec['gpus']=2;spec['job']['num_gpus']=2
        spec['batch']['infra']['max_active_episodes']=8
        spec['scheduling_plan_revision']='agent-chosen-placement'
        self.assertEqual(binding_for(self.store,'B0','r2r',self.cfg,spec),before)
        for mutate in (lambda s:s['job'].update(cluster='different-pool'),
                       lambda s:s['batch']['config'].update(render_width=240),
                       lambda s:s.update(model='different-model'),
                       lambda s:s['batch']['infra'].update(enabled=False)):
            changed=deepcopy(spec);mutate(changed)
            with self.assertRaises(ValueError):binding_for(self.store,'B0','r2r',self.cfg,changed)
        changed=deepcopy(self.cfg);changed['algorithm'].pop('conditions_version')
        with self.assertRaisesRegex(ValueError,'conditions changed'):binding_for(self.store,'B0','r2r',changed)

    def test_existing_epoch_does_not_allow_capacity_hash_changes(self):
        self.store.add_candidate('B0',self.source)
        changed=self.spec('r2r');changed['gpus']=1
        with self.assertRaisesRegex(ValueError,'executor differs'):binding_for(self.store,'B0','r2r',self.cfg,changed)

    def test_tree_smoke_identity_is_stable_under_declared_capacity_changes(self):
        from tools.self_evolution.smoke import runtime_identity
        base={'algorithm_binding':{'conditions_version':'tree_scientific_v1','conditions_sha256':'frozen'},
              'gpus':1,'job':{'num_gpus':1,'cluster':'pool'},'batch':{'infra':{'enabled':True,'max_active_episodes':4},'config':{'width':480}},
              'scheduling_plan_revision':'first'}
        changed=deepcopy(base);changed['gpus']=2;changed['job']['num_gpus']=2
        changed['batch']['infra']['max_active_episodes']=8;changed['scheduling_plan_revision']='second'
        self.assertEqual(runtime_identity('r2r',base),runtime_identity('r2r',changed))
        self.assertEqual(runtime_identity('r2r',base),runtime_identity('r2r',{**base, 'preflight_task_id':'t-prerequisite'}))
        changed['batch']['config']['width']=240
        self.assertNotEqual(runtime_identity('r2r',base),runtime_identity('r2r',changed))
        old=deepcopy(base);old['algorithm_binding'].pop('conditions_version')
        changed=deepcopy(old);changed['gpus']=2
        self.assertNotEqual(runtime_identity('r2r',old),runtime_identity('r2r',changed))


if __name__=='__main__':unittest.main()
