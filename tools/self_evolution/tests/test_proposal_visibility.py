"""Real bubblewrap/native-registration boundary checks; no model or GPU calls."""
import hashlib
import json
import shutil
import subprocess
import tempfile
import time
from pathlib import Path
import unittest
from unittest.mock import patch

from tools.self_evolution import controller as module
from tools.self_evolution.controller import Controller, initialize
from tools.self_evolution.tree_search import ensure_schema

ROOT=Path(__file__).resolve().parents[3]
NODE=Path('/home/user/.config/nvm/versions/node/v24.15.0/bin/node')


class ProposalVisibilityTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory(prefix='proposal-visible-',dir='/var/tmp');self.addCleanup(self.tmp.cleanup)
        self.base=Path(self.tmp.name);self.run=self.base/'run';self.workspace=self.base/'source'
        self.validator=self.workspace/'tools/self_evolution/validate_candidate.mjs';self.validator.parent.mkdir(parents=True)
        shutil.copyfile(ROOT/'tools/self_evolution/validate_candidate.mjs',self.validator)
        self.loaded=self.run/'runtime-revisions/exact/tools/self_evolution/controller.py'
        self.loaded.parent.mkdir(parents=True)
        shutil.copyfile(self.validator,self.loaded.with_name('validate_candidate.mjs'))
        cfg={'id':'proposal-boundary-fixture','deadline':time.time()+600,'limits':{'max_workers':2,'max_gpus':0},
            'agent_native':{'enabled':False,'workspace':str(self.workspace)},
            'search':{'enabled':False,'scopes':{'scope':{'model':'fixture','episodes':[],
                'candidate_preparation':{'node':str(NODE),'dependency_root':str(ROOT)}}}}}
        initialize(self.run,cfg);self.c=Controller(self.run);self.addCleanup(self.c.close)
        origin=self.base/'artifact';origin.mkdir();(origin/'prompt.md').write_text('Public navigation instructions')
        (origin/'candidate.json').write_text(json.dumps({'plugins':[]}))
        self.c.store.add_candidate('B0',origin,scope='scope')
        self.private=self.run/'private-evaluator.json';self.private.write_text('PRIVATE_EVALUATOR_SECRET')
        research=self.run/'research/source';research.mkdir(parents=True)
        self.facts=research/'facts.json';self.report=research/'report.md'
        self.facts.write_text(json.dumps({'run':{'id':'fixture','goal':'Public goal','private_answer':'PRIVATE_GOAL'},
            'scopes':['scope'],'private_answers':'PRIVATE_ANSWERS',
            'navigation_context':{'scope':{'benchmark':'fixture','public_dev_goal_examples':[{'instruction':'Go to the corridor','private_goal':'HIDDEN_LOCATION'}]}},
            'algorithm_versions':{'rows':[{'id':'B0','parent_id':None,'proposal':'Shared public mechanism','hidden_reference':'PRIVATE_REFERENCE'}]},
            'history_by_scope':{'scope':{'results':{'rows':[{'split':'dev','successes':0,'private_answer':'PRIVATE_METRIC'}, {'split':'selection','successes':999}]}}}}))
        self.report.write_text('PRIVATE_RAW_REPORT_NOT_EXPORTED')
        rid=self.c.store.enqueue('research',{'kind':'command','argv':['true'],'research_facts_file':str(self.facts)},max_attempts=1)
        result={'outcome':'completed','research_review':{'summary':'Public report summary','findings':[{'claim':'Public finding','status':'hypothesis','private':'PRIVATE_FINDING'}]},'artifacts':{'report':str(self.report)}}
        self.c.store.db.execute("UPDATE tasks SET state='done',result=? WHERE id=?",(json.dumps(result),rid))
        ensure_schema(self.c.store)
        body={'hypothesis':'Shared hypothesis','evidence_refs':[str(self.facts),str(self.report)],'implementation_outline':'One module','validation':'DEV','falsification':'No gain','private_answer':'PRIVATE_PROPOSAL'}
        self.c.store.db.execute('INSERT INTO tree_proposals VALUES(?,?,?,?,?,?,?,?,?,?,?)',('p1',rid,0,'B0',json.dumps(body),'implementing','fixture',None,None,time.time(),time.time()))
        tid=self.c.store.enqueue('proposal',{'kind':'codex','research':True,'tree_proposal_id':'p1','gpus':0,'prompt':str(self.facts)+' '+str(self.report)},scope='scope',candidate_id='B0',max_attempts=1)
        self.task=self.c.store.claim(self.c.owner,self.c.config['limits']);self.assertEqual(self.task['id'],tid)

    def spec(self):
        with patch.object(module,'__file__',str(self.loaded)):
            return self.c._spec(self.task)

    def test_same_revision_validator_and_sanitized_research_are_visible_in_real_isolation(self):
        if not shutil.which('bwrap') or not NODE.is_file():self.skipTest('bwrap and Node24 are needed for native isolation acceptance')
        spec=self.spec();provenance=spec['candidate_validation_provenance'];context=spec['public_research_context']
        self.assertEqual(provenance['validator'],str(self.validator))
        self.assertEqual(provenance['validator_sha256'],hashlib.sha256(self.loaded.with_name('validate_candidate.mjs').read_bytes()).hexdigest())
        self.assertEqual(provenance['dependency_root'],str(ROOT))
        self.assertEqual(len(provenance['modules']),3)
        self.assertNotIn(str(self.facts),spec['prompt']);self.assertNotIn(str(self.report),spec['prompt'])
        exported=Path(context['exported_facts']).read_text()+Path(context['exported_report']).read_text()
        self.assertNotIn('PRIVATE_',exported);self.assertNotIn('HIDDEN_LOCATION',exported)
        self.assertNotIn('selection',exported);self.assertIn('Public report summary',exported)
        self.assertNotIn(str(self.facts),exported);self.assertNotIn(str(self.report),exported)
        attempt=self.run/'attempts'/self.task['attempt_id']
        wrapper=['bwrap','--die-with-parent','--ro-bind','/','/','--dev-bind','/dev','/dev','--proc','/proc','--tmpfs','/tmp','--tmpfs',str(self.run),'--bind',str(attempt),str(attempt),'--chdir',spec['cwd'],'--']
        result=subprocess.run(wrapper+[str(NODE),str(self.validator),spec['cwd'],str(ROOT)],capture_output=True,text=True,timeout=30)
        self.assertEqual(result.returncode,0,result.stderr+result.stdout)
        native=json.loads(result.stdout);self.assertEqual(native['status'],'passed');self.assertEqual(native['model_calls'],0);self.assertEqual(native['gpu_submissions'],0)
        check="const fs=require('node:fs');let writable=true;try{fs.openSync(process.argv[1],'a')}catch(e){writable=false}console.log(JSON.stringify({validatorWritable:writable,privateVisible:fs.existsSync(process.argv[2]),factsVisible:fs.existsSync(process.argv[3]),rawReportVisible:fs.existsSync(process.argv[4])}));"
        observed=subprocess.run(wrapper+[str(NODE),'-e',check,str(self.validator),str(self.private),context['exported_facts'],str(self.report)],capture_output=True,text=True,timeout=10,check=True)
        self.assertEqual(json.loads(observed.stdout),{'validatorWritable':False,'privateVisible':False,'factsVisible':True,'rawReportVisible':False})

    def test_fresh_run_leaf_workspace_resolves_the_exact_source_validator(self):
        self.c.config['agent_native']['workspace']=str(self.workspace/'tools/self_evolution')
        spec=self.spec()
        self.assertEqual(spec['candidate_validation_provenance']['validator'],str(self.validator))
        self.assertEqual(spec['candidate_validation_provenance']['dependency_root'],str(ROOT))


    def test_mismatched_readable_validator_fails_before_paid_execution(self):
        self.validator.write_text('// wrong revision\n')
        self.c.config['search']['scopes']['scope']['candidate_preparation']['dependency_root']=str(self.workspace)
        with self.assertRaisesRegex(ValueError,'VALIDATOR_VISIBILITY'):self.spec()


if __name__=='__main__':unittest.main()
