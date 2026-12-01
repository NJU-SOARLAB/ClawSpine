import base64,json,sys,tempfile,time,unittest
from pathlib import Path
from types import SimpleNamespace
sys.path[:0]=[str(Path(__file__).resolve().parents[1]),str(Path(__file__).resolve().parents[2]/'habitat')]
from socket_gateway import Gateway
from attestation import sign
class GatewayBoundaryTests(unittest.TestCase):
 def setup_gateway(self,root):
  g=Gateway.__new__(Gateway);g.config={'unit_id':'synthetic','state_dir':str(root)};g.key=b'synthetic-key';g.seen={};g.last_sequence=-1;g.end=time.monotonic()+30;g.current_position=None;g.incoming=root/'incoming';g.incoming.mkdir();g.memory=SimpleNamespace(provider=SimpleNamespace(deadline=None),observe=lambda **kwargs:None);return g
 def obs(self,g):
  x=dict(unit_id='synthetic',observation_sequence=0,timestamp_seconds=1.,pose={'source':'estimated_rgbd_orb_pnp_v1','camera_convention':'optical','tracking_status':'initialized','camera_to_world':[[1,0,0,0],[0,1,0,0],[0,0,1,0],[0,0,0,1]],'quality':{}},frames={s:{'media_type':'image/png','data_base64':base64.b64encode(b'synthetic-image').decode(),'encoding':'depth_mm_u16','meters_per_unit':.001}for s in ['rgb','depth']},intrinsics=[[1,0,0],[0,1,0],[0,0,1]],depth_intrinsics=[[1,0,0],[0,1,0],[0,0,1]],rgb_depth_registered=True);x['observation_hmac']=sign(x,g.key);return x
 def test_authenticated_ingest_and_idempotence(self):
  with tempfile.TemporaryDirectory()as d:
   g=self.setup_gateway(Path(d));x=self.obs(g);r=g.request('ingest',{'observation':x},10);self.assertTrue(r['admitted']);self.assertTrue(g.request('ingest',{'observation':x},10)['duplicate']);self.assertEqual(len(g.seen),1)
 def test_forged_observation_and_arbitrary_api_rejected(self):
  with tempfile.TemporaryDirectory()as d:
   g=self.setup_gateway(Path(d));x=self.obs(g);x['frames']['rgb']['data_base64']='forged'
   with self.assertRaisesRegex(ValueError,'ATTESTATION'):g.request('ingest',{'observation':x},10)
   with self.assertRaisesRegex(ValueError,'METHOD'):g.request('init',{'model':'other','path':'/private'},10)
   self.assertFalse(list(g.incoming.iterdir()))
 def test_cross_instance_and_future_state_cannot_be_injected(self):
  with tempfile.TemporaryDirectory()as d:
   g=self.setup_gateway(Path(d));x=self.obs(g);x['unit_id']='different';x['observation_hmac']=sign(x,g.key)
   with self.assertRaisesRegex(ValueError,'ATTESTATION'):g.request('ingest',{'observation':x},10)
   with self.assertRaisesRegex(ValueError,'UNKNOWN_QUERY_FIELD'):g.request('query',{'tool':'search_views','arguments':{},'state_dir':'/private'},10)
if __name__=='__main__':unittest.main()
