import copy,json,sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from attestation import sign,verify
class ObservationAttestationTests(unittest.TestCase):
 def fixture(self):return dict(unit_id='synthetic',observation_sequence=0,timestamp_seconds=1.25,pose={'source':'estimated','x':0.0},frames={'rgb':{'data_base64':'abcd'}},intrinsics=[[112.0,0,112],[0,112,112],[0,0,1]],depth_intrinsics=[[128,0,128],[0,128,128],[0,0,1]],rgb_depth_registered=True)
 def test_wire_numeric_roundtrip_and_elapsed_not_sensor_fact(self):
  x=self.fixture();x['observation_hmac']=sign(x,b'fixture-key');x['pose']['x']=0;x['intrinsics'][0][0]=112;x['elapsed_seconds']=99
  self.assertTrue(verify(x,b'fixture-key'))
 def test_negative_zero_survives_actual_node_roundtrip(self):
  import subprocess
  x=self.fixture();x['pose']['x']=-0.0;x['observation_hmac']=sign(x,b'fixture-key')
  import shutil
  node=shutil.which('node')
  self.assertIsNotNone(node, 'Node 24 is required for protocol parity')
  response=subprocess.run([str(node),'-e',"let x='';process.stdin.on('data',b=>x+=b);process.stdin.on('end',()=>process.stdout.write(JSON.stringify(JSON.parse(x))))"],input=json.dumps(x),capture_output=True,text=True,check=True)
  self.assertTrue(verify(json.loads(response.stdout),b'fixture-key'))
 def test_forged_pixels_pose_identity_and_model_key_rejected(self):
  x=self.fixture();x['observation_hmac']=sign(x,b'fixture-key')
  for field,replacement in [('unit_id','other'),('pose',{'source':'true_pose','x':1}),('frames',{'rgb':{'data_base64':'forged'}}),('observation_sequence',1)]:
   y=copy.deepcopy(x);y[field]=replacement;self.assertFalse(verify(y,b'fixture-key'))
  self.assertFalse(verify(x,b'another-instance'))
if __name__=='__main__':unittest.main()
