"""No worker/model/network calls; exercise real state/knowledge/project paths."""
import copy
import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import research_corrections as m
import research_cycle as rc

class Corrections(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.request = {'kind': m.KIND, 'cycle_id': 'cycle', 'job_id': 2,
            'parent_job_id': 1, 'attempt': 'attempt2', 'recovery_task_id': 'recovery', 'sources': {}}
        def put(k, p, v):
            rc.save(self.root / p, v)
            ref = {'path': p, 'sha256': hashlib.sha256((self.root / p).read_bytes()).hexdigest()}
            if k: self.request['sources'][k] = ref
            return ref
        decision = put(None, 'decision.json', {'validation_plan': 'Original and,'})
        self.request['decision'] = decision
        put('superseded_diagnosis', 'old.json', {'cause': 'wrong'})
        correction = put('correction', 'correction.json', {'job_id': 2, 'attempt': 'attempt2',
            'previous_claim': {'status': 'RETRACTED_AS_UNSUPPORTED', 'source': 'old.json'}})
        result = {'summary': 'not science', 'evidence_paths': ['correction.json']}
        resultref = put('result', 'control/reviews/completed/result.json', result)
        put('completion', 'control/reviews/completed/completion.json', {'review_id': 'completed',
            'status': 'completed', 'task_kind': 'repair', 'session_id': 'SID', 'result': result})
        put('authorization', 'control/reviews/current/oversight-task.json', {'id': 'authorized',
            'task_kind': 'repair', 'max_gpu_hours': 0, 'expected_primary_review_id': 'completed',
            'evidence': [resultref, correction]})
        put('execution', 'control/reviews/current/execution.json', {'review_id': 'current',
            'session_id': 'SID', 'execution_mode': 'persistent-stage-resume', 'oversight_action_id': 'authorized'})
        put('terminal', 'terminal.json', {'job_id': 2, 'status': 'FAILED'})
        put('outcomes', 'outcomes.json', {'denominator': 16, 'executed': 0,
            'outcomes': [{'status': 'UNRUN_UNKNOWN'} for _ in range(16)]})
        # Actual ledger row and current ownership are independently checked.
        jobs = [dict(job_id=n, cycle_id='cycle', status='FAILED', reserved_gpu_hours=.25,
            actual_gpu_hours=None, attempt='attempt'+str(n), parent_job_id=1,
            oversight_task_id='recovery') for n in (1, 2)]
        put(None, 'control/jobs.json', {'jobs': jobs})
        put(None, 'control/active-review.json', {'review_id': 'current', 'session_id': 'SID', 'status': 'running'})
        put(None, 'control/research-cycle-config.json', {'enabled': True})
        put(None, 'control/research-cycle-state.json', {'current': {'id': 'cycle', 'status': 'needs_attention',
            'failure': 'old', 'launches': 2, 'max_launches': 2, 'budget': {'gpu_hours': 2},
            'decision_path': decision['path'], 'decision_sha256': decision['sha256'],
            'implementation_attempts': [{'receipt_path': 'frozen-result.json'}]}, 'history': [{'id': 'old', 'status': 'failed'}], 'findings': []})
        put(None, 'frozen-result.json', {'status': 'needs_more_work', 'outcome': 'inconclusive'})

    def test_actual_ingestion_projection_idempotent_and_no_promotion(self):
        frozen = (self.root/'frozen-result.json').read_bytes()
        jobs = (self.root/'control/jobs.json').read_bytes()
        first = m.ingest(self.root, self.request)
        before = (self.root/'control/research-cycle-state.json').read_bytes()
        second = m.ingest(self.root, self.request)
        self.assertEqual(first['status'], 'registered')
        self.assertEqual(second['status'], 'already_registered')
        self.assertEqual(before, (self.root/'control/research-cycle-state.json').read_bytes())
        state = rc.read(self.root/'control/research-cycle-state.json')['current']
        self.assertEqual((state['launches'], state['max_launches'], state['budget']), (2,2,{'gpu_hours':2}))
        self.assertEqual(state['status'], 'needs_attention')
        self.assertIsNone(state['latest_engineering_correction']['facts']['worker_import_crossed'])
        self.assertIsNone(state['latest_engineering_correction']['facts']['actual_provider_calls'])
        self.assertEqual(state['latest_engineering_correction']['facts']['total_reserved_gpu_hours'], .5)
        self.assertEqual(len(state['engineering_corrections']), 1)
        self.assertEqual(len(rc.read(self.root/'control/research-knowledge.json')['engineering_corrections']['cycle']),1)
        self.assertEqual(rc.read(self.root/'reports/research-cycle.json')['current'], state)
        self.assertEqual(frozen, (self.root/'frozen-result.json').read_bytes())
        self.assertEqual(jobs, (self.root/'control/jobs.json').read_bytes())
        self.assertTrue(rc.dispatch(self.root)['blocked'])

    def test_wrong_cycle_and_hash_rejected_without_mutation(self):
        for change in ('cycle', 'hash'):
            q=copy.deepcopy(self.request)
            if change=='cycle':q['cycle_id']='wrong'
            else:q['sources']['correction']['sha256']='0'*64
            before=(self.root/'control/research-cycle-state.json').read_bytes()
            with self.assertRaises(ValueError):m.ingest(self.root,q)
            self.assertEqual(before,(self.root/'control/research-cycle-state.json').read_bytes())

    def test_ordinary_oversight_cannot_advance_experiment(self):
        for result in ({'summary':'improved'}, {'kind':'implementation','cycle_id':'cycle'}):
            with self.assertRaisesRegex(ValueError,'Explicit'):m.ingest(self.root,result)
        self.assertEqual(rc.read(self.root/'control/research-cycle-state.json')['current']['launches'],2)
        self.assertTrue(rc.dispatch(self.root)['blocked'])

    def test_job_task_and_owner_mismatch_rejected(self):
        for field,value in [('recovery_task_id','wrong'),('attempt','wrong'),('job_id',99)]:
            q=copy.deepcopy(self.request);q[field]=value
            with self.assertRaises(ValueError):m.ingest(self.root,q)
        rc.save(self.root/'control/active-review.json',{'status':'running','review_id':'someone-else','session_id':'other'})
        with self.assertRaisesRegex(ValueError,'serialized'):m.ingest(self.root,self.request)

    def test_private_holdout_and_escape_guards_unchanged(self):
        for p in ('private/data.json','holdout/data.json','../outside.json'):
            q=copy.deepcopy(self.request);q['sources']['correction']['path']=p
            with self.assertRaises(ValueError):m.ingest(self.root,q)
        (self.root/'private').mkdir();rc.save(self.root/'private/x.json',{})
        (self.root/'alias.json').symlink_to('private/x.json')
        with self.assertRaises(ValueError):m.bound(self.root,{'path':'alias.json','sha256':'0'*64})

if __name__ == '__main__': unittest.main()
