import copy
import json
import unittest
import tempfile
from pathlib import Path
from types import SimpleNamespace
from tools.self_evolution.smoke_provenance import memory_projection, bounded_provenance, clip_fields, digest
from tools.self_evolution.native_adapter import NativeAdapter

class Projection(unittest.TestCase):
    def fixture(self, full=True):
        path='evidence/frames/f0.jpg' if full else 'evidence/crops/o0.jpg'
        ref={'attachmentId':'sha256:'+'1'*64,'mediaType':'image/jpeg','name':path.split('/')[-1],'width':640,'height':480,'bytes':400}
        entries=[{'tool':'search_objects','call_id':'call','snapshot_version':1,'is_error':False,'results':[{'frame_id':'f0','time_seconds':0,'image_path':path,'observation_id':'unit:0','mapping':'unique_observation_timestamp_within_1us','position_3d':[1,2,3],'private_goal':'secret'}],'image_delivery':[{'relative_path':path,'width':640,'height':480}]}]
        events=[{'type':'tool/call','seq':10,'data':{'callId':'call'}},{'type':'tool/result','seq':11,'data':{'message':{'content':[{'type':'tool-result','toolCallId':'call','content':[{'type':'image','attachment':ref}]}]}}}]
        wire=[{'http_status':200,'request_sha256':'2'*64,'image_sha256s':['1'*64]}]
        return entries,events,wire
    def test_full_frame_and_hash_survive_adapter_without_private_fields(self):
        for full,kind in [(True,'full_frame'),(False,'crop')]:
            with self.subTest(kind=kind):
                args=self.fixture(full);before=copy.deepcopy(args)
                value=bounded_provenance(memory_projection(*args));call=value['calls'][0]
                self.assertEqual(args,before)
                self.assertEqual(call['images'][0]['image_kind'],kind)
                self.assertEqual(call['images'][0]['HTTP200_request_hashes'],['2'*64])
                self.assertEqual(call['frame_records'][0]['observation_id'],'unit:0')
                self.assertNotIn('private_goal',json.dumps(value))
                self.assertNotIn('position_3d',json.dumps(value));self.assertNotIn('verdict',call)

    def test_missing_or_conflicting_image_join_is_unresolved(self):
        cases=[(name,None) for name in ('missing','name','width','count')]
        cases += [('path',path) for path in ['/etc/passwd','../f0.jpg','evidence/frames/../../secret','file:///x','evidence/frames/a/b.jpg']]
        for change,path in cases:
            with self.subTest(change=change,path=path):
                a,b,c=self.fixture()
                if change=='missing':a[0]['image_delivery']=[]
                elif change=='name':a[0]['image_delivery'][0]['relative_path']='evidence/frames/f1.jpg'
                elif change=='width':a[0]['image_delivery'][0]['width']=10
                elif change=='count':a[0]['image_delivery'].append(a[0]['image_delivery'][0])
                else:
                    a[0]['results'][0]['image_path']=path
                    a[0]['image_delivery'][0]['relative_path']=path
                call=memory_projection(a,b,c)['calls'][0]
                self.assertEqual(call['images'][0]['delivery_join' if change=='missing' else 'image_kind'],'unresolved')
                if change=='path':self.assertNotIn('image_path',call['frame_records'][0])

    def test_missing_images_and_empty_error_keep_missing_evidence_explicit(self):
        for error in (False,True):
            with self.subTest(error=error):
                a,b,c=self.fixture();b[1]['data']['message']['content'][0]['content']=[]
                if error:a[0].update(snapshot_version=None,is_error=True,results=[],image_delivery=[])
                call=memory_projection(a,b,c)['calls'][0]
                self.assertEqual(call['images'],[])
                if error:
                    self.assertTrue(call['is_error']);self.assertIsNone(call['snapshot_version'])
                    self.assertEqual(call['frame_records'],[])
    def test_non200_and_cancelled_not_successful_request(self):
        for mods in [{'http_status':429},{'cancellation_reason':'abort'}]:
            a,b,c=self.fixture();c[0].update(mods);self.assertEqual(memory_projection(a,b,c)['calls'][0]['images'][0]['HTTP200_request_hashes'],[])
    def test_bounded_and_explicit_truncation(self):
        a,b,c=self.fixture();a[0]['results']*=100;v=bounded_provenance(memory_projection(a*20,b,c));self.assertEqual(len(v['calls']),16);self.assertTrue(v['truncated']);self.assertTrue(v['calls'][0]['truncated']);self.assertEqual(v['calls'][0]['upstream_counts']['frame_records'],100)
    def test_bad_structure_rejected(self):
        for value in [None,[],{}, {'schema':'other'}]:self.assertIsNone(bounded_provenance(value))
    def test_text_length_digest_stays_original_after_two_projections(self):
        text='图'*3000+'suffix';v=clip_fields({'description':text},['description']);w=clip_fields(v,['description'],1000);m=w['_text_projection']['description'];self.assertEqual(m['original_characters'],len(text));self.assertEqual(m['shown_characters'],1000);self.assertTrue(m['truncated']);self.assertEqual(m['sha256'],digest(text))
    def test_lists_mark_dropped_and_clipped_fields(self):
        v=clip_fields({'ids':['x'*600]*40},['ids']);self.assertEqual(len(v['ids']),32);self.assertTrue(v['_text_projection']['ids']['truncated'])
    def test_native_adapter_bundle_retains_public_provenance_and_original_text_digest(self):
        original = 'observation ' * 500
        raw = {'model': clip_fields({'description': original}, ['description']),
               'memory': {'provenance': memory_projection(*self.fixture())}}
        with tempfile.TemporaryDirectory() as directory:
            row = NativeAdapter._with_smoke_evidence(SimpleNamespace(smoke_limits={}), {}, {},
                Path(directory), {'integration_evidence': raw}, None)
        evidence = row['smoke_evidence']
        self.assertEqual(evidence['model']['_text_projection']['description']['sha256'], digest(original))
        self.assertEqual(evidence['memory']['provenance']['calls'][0]['images'][0]['image_kind'], 'full_frame')
        self.assertNotIn('private_goal', json.dumps(evidence))
