"""Bounded registration regressions using retained public evidence; no paid work."""
import copy
import hashlib
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import research_corrections as m
import research_cycle as rc

RUN = Path(__file__).resolve().parents[2]
INPUT = 'control/reviews/review-20260920T050251Z-b9bf05/repair/input.json'

class ScientificDisposition(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.request = rc.read(RUN / INPUT)
        def copy_path(rel):
            rc.source_path(RUN, rel)
            dst = self.root / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(RUN / rel, dst)
        def nested(value):
            if isinstance(value, dict):
                if set(value) == {'path', 'sha256'}: copy_path(value['path'])
                for key, child in value.items():
                    if key == 'evidence_paths':
                        for p in child: copy_path(p)
                    else: nested(child)
            elif isinstance(value, list):
                for child in value: nested(child)
        for r in self.request['sources'].values(): copy_path(r['path'])
        for k in ('disposition','retention','handoff','result'):
            nested(rc.read(RUN/self.request['sources'][k]['path']))
        for p in ('control/jobs.json','control/active-review.json',
                  'control/research-cycle-state.json','control/research-knowledge.json'):
            copy_path(p)
        # Keep tests independent of subsequent registration or host review completion.
        c = rc.read(self.root/'control/research-cycle-state.json')
        # The authorized run may have advanced to a successor cycle. Exercise
        # the retained source cycle, never today's mutable current identity.
        if c['current']['id'] != self.request['cycle_id']:
            c['current'] = copy.deepcopy(next(x for x in c['history'] if x['id'] == self.request['cycle_id']))
        c['current'].pop('scientific_dispositions', None)
        c['current'].pop('latest_scientific_disposition', None)
        rc.save(self.root/'control/research-cycle-state.json', c)
        k = rc.read(self.root/'control/research-knowledge.json')
        k.pop('scientific_dispositions',None)
        rc.save(self.root/'control/research-knowledge.json',k)
        execution = rc.read(self.root/self.request['sources']['execution']['path'])
        rc.save(self.root/'control/active-review.json',dict(execution,status='running'))
        rc.save(self.root/'control/research-cycle-config.json', {'enabled':True})

    def snapshot(self):
        return {str(p.relative_to(self.root)):hashlib.sha256(p.read_bytes()).hexdigest()
                for p in self.root.rglob('*') if p.is_file() and not p.name.endswith('.lock')}

    def test_register_repeat_projection_no_launch_or_history_changes(self):
        before = rc.read(self.root/'control/research-cycle-state.json')
        jobs=(self.root/'control/jobs.json').read_bytes()
        sources={k:(self.root/r['path']).read_bytes() for k,r in self.request['sources'].items()}
        a=m.ingest_science(self.root,self.request)
        bstate=(self.root/'control/research-cycle-state.json').read_bytes()
        bknowledge=(self.root/'control/research-knowledge.json').read_bytes()
        b=m.ingest_science(self.root,self.request)
        self.assertEqual((a['status'],b['status']),('registered','already_registered'))
        self.assertEqual(bstate,(self.root/'control/research-cycle-state.json').read_bytes())
        self.assertEqual(bknowledge,(self.root/'control/research-knowledge.json').read_bytes())
        state=rc.read(self.root/'control/research-cycle-state.json');c=state['current']
        record=c['latest_scientific_disposition']
        self.assertEqual(c['status'],'needs_attention')
        self.assertEqual(len(c['scientific_dispositions']),1)
        self.assertEqual(rc.read(self.root/'reports/research-cycle.json')['current'],c)
        self.assertEqual(rc.read(self.root/'control/research-knowledge.json')['scientific_dispositions'][c['id']][a['key']],record)
        self.assertTrue(rc.dispatch(self.root)['blocked'])
        self.assertEqual(record['scientific_decision']['scientific_outcome'],'inconclusive')
        for k in ('scientific_dispositions','latest_scientific_disposition','next_owner','next_action'):
            c.pop(k,None);before['current'].pop(k,None)
        self.assertEqual(state,before)
        self.assertEqual(jobs,(self.root/'control/jobs.json').read_bytes())
        for k,source in sources.items():self.assertEqual(source,(self.root/self.request['sources'][k]['path']).read_bytes())

    def test_wrong_cycle_hash_job_and_ordinary_text_rejected_without_writes(self):
        variants=[]
        for key,value in [('cycle_id','wrong'),('job_id',999),('parent_job_id',999),('kind','oversight-text')]:
            q=copy.deepcopy(self.request);q[key]=value;variants.append(q)
        q=copy.deepcopy(self.request);q['sources']['disposition']['sha256']='0'*64;variants.append(q)
        variants.append({'summary':'completed; improved'})
        for q in variants:
            with self.subTest(q=q.get('kind')):
                old=self.snapshot()
                with self.assertRaises(ValueError):m.ingest_science(self.root,q)
                self.assertEqual(old,self.snapshot())

    def test_private_holdout_escape_and_alias_rejected(self):
        for p in ('private/data.json','holdout/data.json','../outside.json'):
            q=copy.deepcopy(self.request);q['sources']['disposition']['path']=p
            with self.assertRaises(ValueError):m.ingest_science(self.root,q)
            with self.assertRaises(ValueError):m.check_public_references(self.root,{'evidence_paths':[p]})
        rc.save(self.root/'private/hidden.json',{})
        (self.root/'alias.json').symlink_to('private/hidden.json')
        with self.assertRaises(ValueError):m.check_public_references(self.root,{'path':'alias.json','sha256':'0'*64})

    def test_source_science_identity_and_current_owner_required(self):
        for field,val in [('status','failed'),('task_kind','repair'),('reasoning_effort','high'),('session_id','wrong')]:
            q=copy.deepcopy(self.request);ref=q['sources']['completion'];p=self.root/ref['path'];old=p.read_bytes()
            d=rc.read(p);d[field]=val;rc.save(p,d);ref['sha256']=hashlib.sha256(p.read_bytes()).hexdigest()
            with self.assertRaisesRegex(ValueError,'Completed science'):m.ingest_science(self.root,q)
            p.write_bytes(old)
        p=self.root/'control/active-review.json';d=rc.read(p);d['review_id']='other';rc.save(p,d)
        with self.assertRaisesRegex(ValueError,'serialized'):m.ingest_science(self.root,self.request)

    def test_existing_key_rejects_changed_request(self):
        m.ingest_science(self.root,self.request)
        q=copy.deepcopy(self.request);q['unbound_extra']='changed'
        old=(self.root/'control/research-cycle-state.json').read_bytes()
        with self.assertRaisesRegex(ValueError,'already bound'):m.ingest_science(self.root,q)
        self.assertEqual(old,(self.root/'control/research-cycle-state.json').read_bytes())

    def test_pending_recovery_is_not_consumed_by_registration(self):
        rc.save(self.root/'control/research-cycle-request.json',
                {'kind':'implementation_recovery','event_id':'new-unconsumed'})
        old=self.snapshot()
        with self.assertRaisesRegex(ValueError,'Pending research request'):
            m.ingest_science(self.root,self.request)
        self.assertEqual(old,self.snapshot())

if __name__=='__main__':unittest.main()
