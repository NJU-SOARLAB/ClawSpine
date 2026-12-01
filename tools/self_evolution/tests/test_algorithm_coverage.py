"""Shared candidate coverage and scheduling using local recorded fixtures only."""
import json
from pathlib import Path
import tempfile
import time
import unittest

from tools.self_evolution.algorithm_coverage import enqueue_evaluations,projection
from tools.self_evolution.controller import initialize
from tools.self_evolution.smoke import CHECKS
from tools.self_evolution.store import Store


class AlgorithmCoverageTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)/'run'
        self.cfg={'id':'shared-coverage','deadline':time.time()+3600,'limits':{'max_workers':4,'max_gpus':0},
            'agent_native':{'enabled':True,'goal':'Compare one shared algorithm'},
            'algorithm':{'mode':'shared','required_scopes':['r2r','rxr'],'common_runtime_sha256':'fixture-runtime',
                         'current_candidate_id':'C1','baseline_candidate_id':'B0'},
            'search':{'enabled':False,'scopes':{scope:{'model':'qwen','batch_size':2,
                'episodes':[{'episode_id':f'{scope}-d{i}','instruction':'Public DEV'} for i in range(3)],
                'selection':{'episodes':[{'episode_id':f'{scope}-s{i}','instruction':'Public selection'} for i in range(2)]},
                'executor':{'kind':'command','argv':['true'],'gpus':0,'timeout_seconds':10},
                'smoke':{'timeout_seconds':5,'review_seconds':5}} for scope in ['r2r','rxr']}}}
        initialize(self.root,self.cfg);self.store=Store(self.root);self.addCleanup(self.store.close)
        src=Path(self.tmp.name)/'artifact';src.mkdir();(src/'prompt.md').write_text('One general navigation algorithm')
        self.store.add_candidate('B0',src)
        (src/'prompt.md').write_text('One improved general navigation algorithm')
        self.store.add_candidate('C1',src,parent_id='B0',proposal='General memory improvement')

    def record(self,identifier,scope,split,valid=True):
        self.store.db.execute('INSERT INTO evaluations(task_id,attempt_id,candidate_id,scope,model,split,episode_id,valid,success,metrics,failure,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
            (identifier,identifier+'-1','C1',scope,'qwen',split,identifier,int(valid),0 if valid else None,'{}',None,time.time()))

    def smoke_result(self,scope,state='done',verdict='pass'):
        task=next(t for t in self.store.tasks() if t['kind']=='smoke' and t['scope']==scope)
        result={'outcome':'completed','smoke_review':{'verdict':verdict,'checks':{k:'pass' for k in CHECKS},
            'reviewer':{'provider':'krill','session_id':'fixture'}}}
        self.store.db.execute('UPDATE tasks SET state=?,result=?,failure=? WHERE id=?',
            (state,json.dumps(result),None if verdict=='pass' else json.dumps({'code':'SMOKE_CODEX_FAIL'}),task['id']))
        return task

    def test_every_required_scope_uses_same_candidate_and_selection_waits_for_dev(self):
        result=enqueue_evaluations(self.store,self.cfg,'C1','fixed-plan')
        self.assertEqual(len(result['tasks']),6)
        tasks=self.store.tasks();self.assertEqual(len([t for t in tasks if t['kind']=='smoke']),2)
        hashes={t['spec']['algorithm_binding']['artifact_sha256'] for t in tasks}
        self.assertEqual(len(hashes),1);self.assertEqual({t['candidate_id'] for t in tasks},{'C1'})
        for scope in ['r2r','rxr']:
            dev={t['id'] for t in tasks if t['kind']=='evaluate' and t['scope']==scope and t['spec']['split']=='dev'}
            selection=next(t for t in tasks if t['kind']=='evaluate' and t['scope']==scope and t['spec']['split']=='selection')
            self.assertTrue(dev.issubset(selection['dependencies']))
        before=len(tasks);again=enqueue_evaluations(self.store,self.cfg,'C1','fixed-plan')
        self.assertTrue(again['deduplicated']);self.assertEqual(len(self.store.tasks()),before)
        # Caller key changes do not authorize repeated evaluation of a frozen plan.
        repeated=enqueue_evaluations(self.store,self.cfg,'C1','different-caller')
        self.assertEqual(repeated['tasks'],result['tasks']);self.assertEqual(len(self.store.tasks()),before)
        failed=result['tasks'][0]['id']
        self.store.db.execute("UPDATE tasks SET state='unavailable' WHERE id=?",(failed,))
        enqueue_evaluations(self.store,self.cfg,'C1','yet-another-caller')
        self.assertEqual(self.store.task(failed)['state'],'unavailable');self.assertEqual(len(self.store.tasks()),before)

    def test_invalid_measurement_and_missing_whole_benchmark_never_complete(self):
        enqueue_evaluations(self.store,self.cfg,'C1','fixed-plan')
        self.smoke_result('r2r');self.smoke_result('rxr')
        self.store.db.execute("UPDATE tasks SET state='done' WHERE kind='evaluate'")
        for split,units in [('dev',self.cfg['search']['scopes']['r2r']['episodes']),('selection',self.cfg['search']['scopes']['r2r']['selection']['episodes'])]:
            for i,unit in enumerate(units):self.record(unit['episode_id'],'r2r',split,not(split=='dev' and i==0))
        current=projection(self.store,self.cfg)['current'];rows={r['scope']:r for r in current['scopes']}
        self.assertEqual(rows['r2r']['dev']['valid'],2);self.assertEqual(rows['r2r']['dev']['invalid'],1)
        self.assertEqual(rows['r2r']['dev']['missing'],1);self.assertFalse(current['coverage_complete'])
        self.assertEqual(rows['rxr']['dev']['valid'],0);self.assertEqual(rows['rxr']['dev']['missing'],3)
        self.assertEqual(rows['rxr']['selection']['missing'],2)

    def test_actor_scored_failures_are_valid_and_history_does_not_revoke_new_pass(self):
        enqueue_evaluations(self.store,self.cfg,'C1','fixed-plan')
        old=self.smoke_result('r2r',state='unavailable',verdict='fail')
        self.store.db.execute("UPDATE tasks SET updated_at=1 WHERE id=?",(old['id'],))
        # A separately recorded new runtime smoke may supersede the old failed
        # observation; the failed task and its result remain untouched.
        spec={**old['spec'],'fixture_new_runtime':'revision-2'}
        new=self.store.enqueue('smoke',spec,scope='r2r',candidate_id='C1',max_attempts=1)
        result={'outcome':'completed','smoke_review':{'verdict':'pass','checks':{k:'pass' for k in CHECKS},'reviewer':{'provider':'krill','session_id':'fixture-new'}}}
        self.store.db.execute("UPDATE tasks SET state='done',result=? WHERE id=?",(json.dumps(result),new))
        self.smoke_result('rxr');self.store.db.execute("UPDATE tasks SET state='done' WHERE kind='evaluate'")
        for scope in ['r2r','rxr']:
            for split,units in [('dev',self.cfg['search']['scopes'][scope]['episodes']),('selection',self.cfg['search']['scopes'][scope]['selection']['episodes'])]:
                for unit in units:self.record(unit['episode_id'],scope,split)
        view=projection(self.store,self.cfg);self.assertTrue(view['current']['coverage_complete'])
        self.assertEqual(view['current']['state'],'complete')
        self.assertEqual(self.store.task(old['id'])['state'],'unavailable')
        self.assertEqual(view['current']['scopes'][0]['smoke']['task_ids'],[old['id'],new])

    def test_missing_registration_stop_and_changed_plan_are_explicit(self):
        self.store.db.execute("DELETE FROM candidate_benchmarks WHERE candidate_id='C1' AND scope='rxr'")
        row=projection(self.store,self.cfg)['current']['scopes'][1]
        self.assertFalse(row['registered']);self.assertEqual(row['state'],'blocked')
        with self.assertRaisesRegex(ValueError,'missing required'):enqueue_evaluations(self.store,self.cfg,'C1','missing')
        self.assertEqual(self.store.tasks(),[])
        self.store.set_meta('status','stopped')
        with self.assertRaisesRegex(ValueError,'Inactive'):enqueue_evaluations(self.store,self.cfg,'B0','stopped')
        self.store.set_meta('status','ready');enqueue_evaluations(self.store,self.cfg,'B0','frozen')
        self.cfg['search']['scopes']['rxr']['batch_size']=1
        with self.assertRaisesRegex(ValueError,'another frozen plan'):enqueue_evaluations(self.store,self.cfg,'B0','frozen')

    def test_explicit_selection_and_rejection_do_not_rewrite_old_results(self):
        self.store.set_meta('current_algorithm_candidate','B0')
        self.assertEqual(projection(self.store,self.cfg)['current_candidate_id'],'B0')
        for status in ['rejected','superseded','retired']:
            self.store.db.execute("UPDATE candidates SET status=? WHERE id='B0'",(status,))
            view=projection(self.store,self.cfg)
            self.assertEqual(view['current']['state'],'closed');self.assertEqual(view['current']['disposition'],status)
            with self.assertRaisesRegex(ValueError,'Closed'):enqueue_evaluations(self.store,self.cfg,'B0',status)
        self.assertEqual(self.store.tasks(),[])

    def test_changed_second_scope_conditions_fail_before_creating_any_task(self):
        self.cfg['search']['scopes']['rxr']['model']='different-model'
        with self.assertRaisesRegex(ValueError,'conditions changed'):enqueue_evaluations(self.store,self.cfg,'C1','changed')
        self.assertEqual(self.store.tasks(),[])


if __name__=='__main__':unittest.main()
