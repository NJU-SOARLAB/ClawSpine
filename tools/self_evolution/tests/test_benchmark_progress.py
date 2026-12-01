"""Owner benchmark summary uses only durable CPU facts and never schedules work."""
import json
from pathlib import Path
import tempfile
import unittest

from tools.self_evolution.benchmark_progress import summarize
from tools.self_evolution.store import Store


class BenchmarkProgressTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.store=Store(Path(self.temp.name));self.addCleanup(self.store.close)
        self.config={'search':{'scopes':{'r2r':{'model':'qwen'},'rxr':{'model':'qwen'},'empty':{'model':'qwen'}}}}

    def task(self, identifier, *, scope='r2r', kind='evaluate', state='done', updated=10,
             candidate='candidate', dependencies=(), attempts=1, code=None):
        self.store.db.execute('INSERT INTO tasks(id,dedupe_key,kind,scope,candidate_id,spec,dependencies,state,priority,attempts,max_attempts,available_at,created_at,updated_at,failure,result) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
            (identifier,identifier,kind,scope,candidate,json.dumps({'prompt':'private prompt'}),json.dumps(dependencies),
             state,0,attempts,1,0,1,updated,json.dumps({'code':code,'message':'private full error'}) if code else None,None))

    def measurement(self, identifier, *, scope='r2r', model='qwen', valid=True, at=20):
        self.store.db.execute('INSERT INTO evaluations(task_id,attempt_id,candidate_id,scope,model,split,episode_id,valid,success,metrics,failure,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
            (identifier,identifier+'-1','candidate',scope,model,'dev',identifier,int(valid),0,
             json.dumps({'hidden_score':'never expose'}),None,at))

    def test_every_scope_survives_recent_history_and_empty_scopes_are_visible(self):
        self.task('old-rxr',scope='rxr',updated=1);self.measurement('old-rxr',scope='rxr',at=2)
        for i in range(30):self.task('recent-'+str(i),updated=100+i)
        self.task('unconfigured-scope',scope='other',updated=200)
        before=self.store.db.total_changes
        result=summarize(self.store,self.config,now=500);rows={row['scope']:row for row in result['scopes']}
        self.assertEqual(set(rows),{'r2r','rxr','empty'});self.assertEqual(result['observed_at'],500)
        self.assertEqual(rows['rxr']['latest_task']['id'],'old-rxr');self.assertEqual(rows['rxr']['last_measurement_at'],2)
        self.assertEqual(rows['empty']['measurement_count'],0);self.assertIsNone(rows['empty']['latest_task'])
        self.assertIsNone(rows['empty']['last_valid_measurement_at'])
        self.assertFalse(rows['empty']['has_active_work']);self.assertEqual(self.store.db.total_changes,before)

    def test_measurement_receipts_model_binding_and_ready_running_are_distinct(self):
        self.task('queued',state='ready',updated=30);self.task('executing',state='running',updated=40)
        self.store.db.execute("UPDATE tasks SET failure='null' WHERE id='executing'")
        self.task('owner',kind='controller',state='running',updated=999)
        self.task('integrity',kind='integrity',state='running',updated=1000)
        self.measurement('valid',at=21);self.measurement('invalid',valid=False,at=25)
        self.measurement('other-model',model='different',at=900)
        row=summarize(self.store,self.config,now=50)['scopes'][0]
        self.assertEqual(row['measurement_count'],2);self.assertEqual(row['valid_count'],1)
        self.assertEqual(row['last_measurement_at'],25);self.assertEqual(row['latest_task']['id'],'executing')
        self.assertEqual(row['last_valid_measurement_at'],21)
        self.assertEqual(row['active_work_counts'],{'ready':1,'running':1})
        self.assertEqual(row['active_work']['ready'][0]['id'],'queued');self.assertTrue(row['has_active_work'])
        for private in ['private prompt','private full error','hidden_score']:
            self.assertNotIn(private,json.dumps(row))

    def test_only_current_dependency_blocks_survive_recovery_and_retirement(self):
        self.task('blocked-smoke',kind='smoke',state='unavailable',code='SMOKE_CODEX_FAIL')
        self.task('dependent',state='unavailable',attempts=0,dependencies=['blocked-smoke'],code='DEPENDENCY_UNAVAILABLE')
        self.task('old-failed-smoke',kind='smoke',state='unavailable',candidate='old',code='SMOKE_CODEX_FAIL')
        self.task('old-dependent',state='unavailable',attempts=0,candidate='old',dependencies=['old-failed-smoke'],code='DEPENDENCY_UNAVAILABLE')
        self.store.db.execute('INSERT INTO candidates VALUES(?,?,?,?,?,?,?)',('old',None,'r2r','/fixture','history','retired',0))
        self.task('waiting-on-service',state='waiting_external',code='QUOTA',updated=50)
        row=summarize(self.store,self.config)['scopes'][0]
        blocks={block['id']:block for block in row['unresolved_blocks']}
        self.assertEqual(set(blocks),{'blocked-smoke','waiting-on-service'})
        self.assertEqual(blocks['blocked-smoke']['blocked_task_ids'],['dependent'])
        self.assertFalse(row['has_active_work'])
        self.store.db.execute("UPDATE tasks SET state='done' WHERE id IN ('blocked-smoke','waiting-on-service')")
        self.assertEqual(summarize(self.store,self.config)['scopes'][0]['unresolved_blocks'],[])
        # Retirement cannot hide live work with an old failed prerequisite.
        self.store.db.execute("UPDATE tasks SET state='ready' WHERE id='old-dependent'")
        self.assertEqual(summarize(self.store,self.config)['scopes'][0]['unresolved_blocks'][0]['id'],'old-failed-smoke')

    def test_declared_baseline_replacement_and_bounded_details_preserve_counts(self):
        self.config['search']['scopes']['r2r']['selection']={'baseline_id':'fixed',
            'baseline_revision':{'original_id':'old','current_id':'fixed','superseded_ids':['old']}}
        self.task('old-smoke',kind='smoke',state='unavailable',candidate='old',code='SMOKE_CODEX_FAIL')
        self.task('abandoned',state='unavailable',attempts=0,candidate='old',dependencies=['old-smoke'],code='DEPENDENCY_UNAVAILABLE')
        for i in range(10):
            self.task('external-'+str(i),state='waiting_external',code='QUOTA',updated=30+i)
            self.task('ready-'+str(i),state='ready',updated=50+i)
        row=summarize(self.store,self.config)['scopes'][0]
        self.assertEqual(row['unresolved_blocks_count'],10);self.assertTrue(row['unresolved_blocks_truncated'])
        self.assertEqual(len(row['unresolved_blocks']),8)
        self.assertEqual(row['active_work_counts']['ready'],10);self.assertTrue(row['active_work_truncated']['ready'])
        self.assertNotIn('old-smoke',[block['id'] for block in row['unresolved_blocks']])


if __name__=='__main__':unittest.main()
