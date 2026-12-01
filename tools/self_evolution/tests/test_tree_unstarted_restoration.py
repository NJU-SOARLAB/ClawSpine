"""CPU fixtures for restoring cancelled work without rerunning science."""
from copy import deepcopy
import json
import unittest

from tools.self_evolution import tree_search as tree
from tools.self_evolution.algorithm_coverage import enqueue_stage, projection
from tools.self_evolution.smoke import CHECKS, connection_task
from tools.self_evolution.store import dump
from tools.self_evolution.tests import test_tree_missing_recovery as missing_fixture


class UnstartedRestorationTests(unittest.TestCase):
    setUp = missing_fixture.MissingSampleRecoveryTests.setUp

    def cancelled(self, verdict='pass'):
        tid = enqueue_stage(self.store,self.cfg,'B0','initial',target_count=6)['tasks'][0]['id']
        task = self.store.task(tid);sid = task['dependencies'][0];smoke = self.store.task(sid)
        result = {'outcome':'completed' if verdict == 'pass' else 'infra_error',
                  'smoke_review':{'verdict':verdict,'contract':'actor-task-v2',
                    'checks':{**{k:'pass' for k in CHECKS},'actor_task':'pass' if verdict=='pass' else 'fail'},
                    'actor_task_evidence':'Synthetic public fixture',
                    'reviewer':{'provider':'krill','session_id':'fixture'}}}
        self.store.db.execute("UPDATE tasks SET state='done',result=? WHERE id=?",(dump(result),sid))
        spec = deepcopy(smoke['spec']);spec['preflight_task_id']='synthetic-preflight-id'
        with self.store.transaction():
            duplicate = self.store._enqueue_record('smoke',spec,scope='room',candidate_id='B0',dedupe_key='duplicate')
        self.store.db.execute("UPDATE tasks SET state='cancelled' WHERE id=?",(duplicate,))
        self.store.db.execute("UPDATE tasks SET state='cancelled',dependencies=? WHERE id=?",(dump([duplicate]),tid))
        return tid,sid,duplicate

    def test_same_task_and_reserved_samples_restored_with_equivalent_pass(self):
        tid,sid,duplicate = self.cancelled();before = self.store.task(tid)
        reservation = [tuple(r) for r in self.store.db.execute('SELECT * FROM tree_measurements')]
        smoke_before = self.store.task(duplicate)
        receipt = tree.restore_unstarted(self.store,self.cfg,tid,'Cancelled duplicate prerequisite repaired')
        after = self.store.task(tid)
        self.assertEqual(after['id'],tid);self.assertEqual(after['state'],'ready');self.assertEqual(after['attempts'],0)
        self.assertEqual(after['spec'],before['spec']);self.assertEqual(after['dependencies'],[sid])
        self.assertEqual(self.store.task(duplicate),smoke_before)
        self.assertEqual([tuple(r) for r in self.store.db.execute('SELECT * FROM tree_measurements')],reservation)
        self.assertEqual(receipt['replacements'],[{'original':duplicate,'restored':sid}])
        self.assertTrue(tree.restore_unstarted(self.store,self.cfg,tid,'Repeat request')['deduplicated'])
        self.assertEqual(sum(t['kind']=='evaluate' for t in self.store.tasks()),1)
        self.assertEqual(projection(self.store,{**self.cfg,'algorithm':{**self.cfg['algorithm'],'baseline_candidate_id':'B0'}})['baseline']['scopes'][0]['smoke']['state'],'passed')

    def test_failed_initial_smoke_cannot_be_replaced_by_later_pass(self):
        tid,sid,duplicate = self.cancelled('fail')
        first = self.store.task(sid)
        later = deepcopy(first['result']);later['outcome']='completed';later['smoke_review']['verdict']='pass'
        later['smoke_review']['checks']['actor_task']='pass'
        self.store.db.execute("UPDATE tasks SET state='done',result=? WHERE id=?",(dump(later),duplicate))
        with self.assertRaisesRegex(ValueError,'has not passed'):
            tree.restore_unstarted(self.store,self.cfg,tid,'Do not reinterpret an actual failure')
        self.assertEqual(self.store.task(tid)['state'],'cancelled')
        self.assertEqual(connection_task([self.store.task(duplicate),first])['id'],sid)

    def test_changed_connection_cannot_reuse_a_pass(self):
        tid,sid,duplicate = self.cancelled()
        changed = deepcopy(self.store.task(duplicate)['spec']);changed['batch']['config']['camera_width']=999
        self.store.db.execute('UPDATE tasks SET spec=? WHERE id=?',(dump(changed),duplicate))
        with self.assertRaisesRegex(ValueError,'has not passed'):
            tree.restore_unstarted(self.store,self.cfg,tid,'Connection conditions changed')

    def test_any_execution_or_recorded_row_prevents_restoration(self):
        tid,_,_ = self.cancelled()
        self.store.db.execute('UPDATE tasks SET attempts=1 WHERE id=?',(tid,))
        with self.assertRaisesRegex(ValueError,'no execution'):
            tree.restore_unstarted(self.store,self.cfg,tid,'Not unstarted')
        self.store.db.execute('UPDATE tasks SET attempts=0 WHERE id=?',(tid,))
        from unittest.mock import patch
        with patch.object(self.store,'evaluations',return_value=[{'candidate_id':'B0','scope':'room','model':'actor-fixture',
                'split':'dev','episode_id':'e0','valid':False}]):
            with self.assertRaisesRegex(ValueError,'Recorded samples'):
                tree.restore_unstarted(self.store,self.cfg,tid,'Invalid records still count as execution evidence')

    def test_closed_or_deadline_run_does_not_restore(self):
        tid,_,_ = self.cancelled()
        cfg = deepcopy(self.cfg);cfg['deadline']=1
        with self.assertRaisesRegex(ValueError,'deadline'):
            tree.restore_unstarted(self.store,cfg,tid,'Expired')
        self.store.db.execute("UPDATE candidates SET status='rejected' WHERE id='B0'")
        with self.assertRaisesRegex(ValueError,'Closed'):
            tree.restore_unstarted(self.store,self.cfg,tid,'Closed')

    def test_other_owner_and_missing_prerequisite_are_rejected(self):
        tid,_,_ = self.cancelled()
        original = self.store.task(tid)
        with self.store.transaction():
            other = self.store._enqueue_record('evaluate',original['spec'],scope='room',candidate_id='B0',dedupe_key='overlap')
        with self.assertRaisesRegex(ValueError,'overlapping'):
            tree.restore_unstarted(self.store,self.cfg,tid,'Overlap')
        self.store.db.execute('DELETE FROM tasks WHERE id=?',(other,))
        self.store.db.execute('UPDATE tasks SET dependencies=? WHERE id=?',(dump(['missing']),tid))
        with self.assertRaisesRegex(ValueError,'missing'):
            tree.restore_unstarted(self.store,self.cfg,tid,'Missing original prerequisite')


if __name__ == '__main__':unittest.main()
