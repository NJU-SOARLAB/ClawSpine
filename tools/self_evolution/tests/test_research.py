"""Independent research fixtures: no providers, network or GPU work."""
import hashlib
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from tools.self_evolution.controller import initialize
from tools.self_evolution.research import _facts, enqueue, projection, validate_result
from tools.self_evolution.store import Store


class ResearchTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)/'run'
        self.cfg={'id':'research-fixture','deadline':time.time()+3600,'limits':{'max_workers':2,'max_gpus':0},
            'research_agent':{'enabled':True,'execution':{'provider':'krill','profile':'krill','model':'gpt-6-astra','reasoning_effort':'low'}},
            'search':{'scopes':{'r2r':{'model':'qwen','episodes':[]},'rxr':{'model':'qwen','episodes':[]}}}}
        initialize(self.root,self.cfg);self.store=Store(self.root);self.addCleanup(self.store.close)

    def test_stable_key_preserves_facts_and_route_with_fresh_session(self):
        first=enqueue(self.store,self.cfg,'Research actual public failures','request-1')
        task=self.store.task(first['task_id']);spec=task['spec'];before=Path(first['facts_file']).stat().st_mtime_ns
        again=enqueue(self.store,self.cfg,'Research actual public failures','request-1')
        self.assertTrue(again['deduplicated']);self.assertEqual(first['task_id'],again['task_id'])
        self.assertEqual(Path(first['facts_file']).stat().st_mtime_ns,before)
        self.assertEqual(spec['model'],'gpt-6-astra');self.assertEqual(spec['reasoning_effort'],'low')
        self.assertTrue(spec['native_research']);self.assertTrue(spec['final_response_file'])
        self.assertEqual(task['kind'],'research');self.assertEqual(task['max_attempts'],1)
        self.assertEqual(spec['sandbox'],'workspace-write');self.assertEqual(spec['gpus'],0)
        self.assertNotIn('resume_session_id',spec);self.assertNotIn('native_controller',spec)
        self.assertNotEqual(Path(spec['cwd']),self.root)
        with self.assertRaisesRegex(ValueError,'another request'):enqueue(self.store,self.cfg,'Different request','request-1')

    def test_stop_deadline_and_explicit_route_are_checked_before_dispatch(self):
        for status in ['paused','stopped','finished']:
            self.store.set_meta('status',status)
            with self.assertRaises(ValueError):enqueue(self.store,self.cfg,'Research','blocked-'+status)
        self.store.set_meta('status','ready');self.cfg['deadline']=time.time()-1
        with self.assertRaises(ValueError):enqueue(self.store,self.cfg,'Research','expired')
        self.cfg['deadline']=time.time()+60;self.cfg['research_agent']['execution'].pop('model')
        with self.assertRaises(ValueError):enqueue(self.store,self.cfg,'Research','no-route')
        self.assertEqual(self.store.tasks(),[])

    def test_large_history_is_complete_on_disk_without_growing_inline_context(self):
        facts=_facts(self.store,self.cfg,'Compare history',['r2r','rxr'])
        marker='PUBLIC_HISTORY_ONLY_ON_DISK'
        facts['tree_search']={'enabled':False,'nodes':[{'reason':marker+'x'*1000} for _ in range(500)]}
        with patch('tools.self_evolution.research._facts',return_value=facts):
            receipt=enqueue(self.store,self.cfg,'Compare history','large-history')
        task=self.store.task(receipt['task_id']);spec=task['spec']
        data=Path(receipt['facts_file']).read_bytes()
        self.assertEqual(json.loads(data),facts)
        self.assertGreater(len(data),500000)
        self.assertEqual(spec['research_facts_sha256'],hashlib.sha256(data).hexdigest())
        self.assertIn(spec['research_facts_sha256'],spec['prompt'])
        self.assertNotIn(marker,spec['prompt'])
        self.assertLess(len(spec['prompt']),20000)
        self.assertIn('history_by_scope',spec['prompt'])
        self.assertIn('for every required scope',spec['prompt'])
        self.assertIn(facts['limits'],spec['prompt'])
        self.assertEqual(spec['model'],'gpt-6-astra')
        again=enqueue(self.store,self.cfg,'Compare history','large-history')
        self.assertTrue(again['deduplicated'])
        self.assertEqual(Path(receipt['facts_file']).read_bytes(),data)
        self.assertEqual(self.store.evaluations(),[])

    def test_context_keeps_all_scopes_but_omits_hidden_answers_and_credentials(self):
        memory=Path(self.tmp.name)/'memory.json'
        memory.write_text(json.dumps({'state_dir':str(Path(self.tmp.name)/'memory-state'),
            'banks':{'engineering':'eng','research-dev':'dev'},'api_key':'MUST_NOT_COPY_KEY'}))
        self.cfg['memory']={'config_file':str(memory)}
        self.cfg['agent_native']={'goal':'Improve general navigation from user goals and feedback'}
        self.cfg['search']['scopes']['r2r']['episodes']=[{'instruction':'Go through the hallway and stop at the stairs.','private_answer':'MUST_NOT_COPY_GOAL'}]
        for scope in ('r2r','rxr'):
            self.store.db.execute('INSERT INTO candidates VALUES(?,?,?,?,?,?,?)',(scope,None,scope,'/candidate-artifact','Public mechanism hypothesis','active',0))
            for split in ('dev','selection','holdout'):
                self.store.db.execute('INSERT INTO evaluations(task_id,attempt_id,candidate_id,scope,model,split,episode_id,valid,success,metrics,failure,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
                    (scope,scope,scope,scope,'qwen',split,'HIDDEN_EPISODE_'+split,1,1,'{"hidden":"HIDDEN_ANSWER"}',None,1))
        receipt=enqueue(self.store,self.cfg,'Compare history','global')
        task=self.store.task(receipt['task_id']);text=Path(receipt['facts_file']).read_text();facts=json.loads(text)
        self.assertEqual(set(facts['history_by_scope']),{'r2r','rxr'})
        self.assertEqual({r['split'] for r in facts['history_by_scope']['r2r']['results']['rows']},{'dev','selection'})
        self.assertEqual(facts['memory']['bank_ids'],['eng','dev'])
        self.assertEqual(facts['history_by_scope']['r2r']['candidates']['rows'][0]['proposal'],'Public mechanism hypothesis')
        self.assertIn('source_docs',facts['evidence_roots'])
        self.assertEqual(facts['run']['goal'],self.cfg['agent_native']['goal'])
        self.assertEqual(facts['task_context']['r2r']['public_dev_goal_examples'][0]['instruction'],'Go through the hallway and stop at the stairs.')
        for secret in ['MUST_NOT_COPY_KEY','HIDDEN_ANSWER','HIDDEN_EPISODE','MUST_NOT_COPY_GOAL']:
            self.assertNotIn(secret,text);self.assertNotIn(secret,task['spec']['prompt'])
        self.assertEqual(task['spec']['research_memory_write_roots'],[str(Path(self.tmp.name)/'memory-state')])
        self.assertTrue((Path(self.tmp.name)/'memory-state').is_dir())
        self.assertIn('/tools/self_evolution/memory.py',task['spec']['prompt'])

    def test_receipt_validation_projection_and_no_candidate_registration(self):
        receipt=enqueue(self.store,self.cfg,'Research','review')
        task=self.store.claim('fixture',self.cfg['limits']);self.assertEqual(task['id'],receipt['task_id'])
        self.store.heartbeat(task['id'],'fixture',{'session_id':'research-sid'})
        self.assertEqual(projection(self.store,self.cfg)['current_session_id'],'research-sid')
        path=Path(task['spec']['cwd'])/'recall.json';path.write_text(json.dumps({'available':True,'backend':'hindsight','scope':'research-dev','data':{'results':[]}}))
        result={'outcome':'completed','session_id':'research-sid','research_review':{
            'summary':'Evidence supports testing a general module','findings':[],
            'proposals':[{'scope':'r2r','hypothesis':'Improve progress recall','evidence_refs':['facts.json'],
                          'implementation_outline':'General memory retrieval module','validation':'Compare fixed public DEV','falsification':'No reduction in repeated failed moves'}],
            'memory':{'status':'used','receipts':[{'action':'recall','scope':'research-dev','receipt_path':str(path)}],'limitations':[]}},
            'artifacts':{'report':str(path)}}
        validated=validate_result(task,result);self.assertEqual(validated['outcome'],'completed')
        self.assertEqual(validated['research_review']['memory']['receipts'][0]['available'],True)
        self.store.finish(task['id'],task['attempt_id'],validated)
        self.assertEqual(self.store.candidates(),[]);self.assertEqual(self.store.evaluations(),[])
        view=projection(self.store,self.cfg);self.assertEqual(view['state'],'done')
        self.assertEqual(view['latest_review']['session_id'],'research-sid')
        result['research_review']['memory']['receipts'][0]['receipt_path']=str(path.parent/'missing.json')
        invalid=validate_result(task,result)
        self.assertEqual(invalid['failure']['code'],'INVALID_RESEARCH_REVIEW');self.assertFalse(invalid['failure']['retryable'])
        failed={'outcome':'external_blocked','failure':{'code':'ORIGINAL','message':'original'}}
        self.assertIs(validate_result(task,failed),failed)

    def test_shared_research_requires_one_proposal_covering_all_benchmarks(self):
        self.cfg['algorithm']={'mode':'shared','required_scopes':['r2r','rxr'],'common_runtime_sha256':'runtime'}
        receipt=enqueue(self.store,self.cfg,'Propose one general mechanism','shared')
        task=self.store.task(receipt['task_id'])
        self.assertIn('"benchmark_scopes":'+json.dumps(['r2r','rxr']),task['spec']['prompt'])
        self.assertNotIn('__SCOPE_FIELD__',task['spec']['prompt'])
        base={'outcome':'completed','research_review':{'summary':'Unified mechanism','findings':[],
            'proposals':[{'scope':'r2r','hypothesis':'Public feedback memory','evidence_refs':['DEV report'],
                          'implementation_outline':'One module','validation':'Both fixed benchmark sets','falsification':'No improvement'}],
            'memory':{'status':'not_configured','receipts':[],'limitations':[]}}}
        self.assertEqual(validate_result(task,base)['outcome'],'infra_error')
        p=base['research_review']['proposals'][0];p.pop('scope');p['benchmark_scopes']=['r2r','rxr']
        self.assertEqual(validate_result(task,base)['outcome'],'completed')


if __name__=='__main__':unittest.main()
