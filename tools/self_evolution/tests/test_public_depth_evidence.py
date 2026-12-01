import importlib.util,unittest,tempfile,json,hashlib,struct,zlib,os
from pathlib import Path
from tools.self_evolution import public_depth_evidence as m
def chunk(t,b):return struct.pack('>I',len(b))+t+b+struct.pack('>I',zlib.crc32(t+b)&0xffffffff)
def png(color=0,bit=16):return b'\x89PNG\r\n\x1a\n'+chunk(b'IHDR',struct.pack('>IIBBBBB',3,3,bit,color,0,0,0))+chunk(b'IDAT',zlib.compress((b'\0'+b'\x03\xe8'*3)*3))+chunk(b'IEND',b'')
class Test(unittest.TestCase):
 def setUp(self):
  self.tmp=tempfile.TemporaryDirectory();self.root=Path(self.tmp.name);self.live=self.root/'live';self.out=self.root/'out';self.out.mkdir();self.objects=self.live/'instance/jail-trial/dsh-home/attachments/v1/file-objects';self.objects.mkdir(parents=True);self.data=png();self.h=hashlib.sha256(self.data).hexdigest();self.obj=self.objects/self.h[:2]/self.h;self.obj.parent.mkdir();self.obj.write_bytes(self.data)
  self.value={'unit_id':'u','observation_sequence':1,'depth':{'encoding':'depth_mm_u16','meters_per_unit':.001,'width':3,'height':3,'file':{'attachmentId':'sha256:'+self.h,'name':'depth-1-millimeters.png','bytes':len(self.data)}},'depth_intrinsics':[[1,0,1],[0,1,1],[0,0,1]]}
 def tearDown(self):self.tmp.cleanup()
 def snapshot(self,v=None):return {'records':[{'event':{'type':'tool/call','seq':1,'data':{'callId':'c','name':'observe'}}},{'event':{'type':'tool/result','seq':2,'data':{'message':{'content':[{'type':'tool-result','toolCallId':'c','isError':False,'content':[{'type':'text','text':json.dumps(v or self.value)}]}]}}}}]}
 def run_export(self,s=None):return m.collect_public_depth({'unit_id':'u'},self.live,self.out,s or self.snapshot())
 def test_exact_export_losttracking_and_unchangedsource(self):
  self.value['pose']={'tracking_status':'lost','camera_to_world':None};s=self.snapshot();before=json.dumps(s);r=self.run_export(s);self.assertEqual(len(r['exported']),1);self.assertEqual((self.out/'public-depth/1-depth.png').read_bytes(),self.data);self.assertEqual(json.dumps(s),before);self.assertEqual(self.obj.read_bytes(),self.data)
 def test_missing_honest_notfabricated(self):self.obj.unlink();r=self.run_export();self.assertEqual(r['unavailable'][0]['code'],'FileNotFoundError');self.assertEqual(r['exported'],[])
 def test_leaf_symlink_rejected(self):self.obj.unlink();other=self.root/'else';other.write_bytes(self.data);self.obj.symlink_to(other);r=self.run_export();self.assertEqual(r['exported'],[])
 def test_parent_symlink_rejected(self):self.obj.unlink();self.obj.parent.rmdir();other=self.root/'outside';other.mkdir();(other/self.h).write_bytes(self.data);self.obj.parent.symlink_to(other,target_is_directory=True);self.assertFalse(self.run_export()['exported'])
 def test_wronghash_orbytes(self):self.obj.write_bytes(b'x'*len(self.data));self.assertEqual(self.run_export()['unavailable'][0]['code'],'FILE_INTEGRITY')
 def test_rgb_as_depth_rejected(self):
  b=png(2,8);h=hashlib.sha256(b).hexdigest();p=self.objects/h[:2]/h;p.parent.mkdir(exist_ok=True);p.write_bytes(b);self.value['depth']['file'].update(attachmentId='sha256:'+h,bytes=len(b));self.assertEqual(self.run_export()['unavailable'][0]['code'],'CALIBRATED_DEPTH_PNG_REQUIRED')
 def test_path_calibration_foreign(self):
  for change in ['path','calibration','unit']:
   out=self.root/change;out.mkdir();v=json.loads(json.dumps(self.value))
   if change=='path':v['depth']['file']['name']='../../escape'
   if change=='calibration':v['depth']['meters_per_unit']=1
   if change=='unit':v['unit_id']='foreign'
   r=m.collect_public_depth({'unit_id':'u'},self.live,out,self.snapshot(v));self.assertFalse(r['exported']);self.assertTrue(r['issues'])
 def test_duplicates_exportonce_conflict_never(self):
  s=self.snapshot();s['records']+=self.snapshot()['records'];r=self.run_export(s);self.assertEqual(len(r['exported']),1);self.assertEqual(len(r['exported'][0]['source_events']),2)
  out=self.root/'conflict';out.mkdir();v=json.loads(json.dumps(self.value));v['depth']['file']['bytes']+=1;s=self.snapshot();s['records']+=self.snapshot(v)['records'];r=m.collect_public_depth({'unit_id':'u'},self.live,out,s);self.assertFalse(r['exported']);self.assertEqual(r['unavailable'][0]['code'],'SEQUENCE_CONFLICT')
 def test_unrelatedtool_or_error_notexported(self):
  for mode in ['tool','error']:
   out=self.root/mode;out.mkdir();s=self.snapshot()
   if mode=='tool':s['records'][0]['event']['data']['name']='untrusted'
   else:s['records'][1]['event']['data']['message']['content'][0]['isError']=True
   self.assertEqual(m.collect_public_depth({'unit_id':'u'},self.live,out,s)['references'],0)
 def test_crc_and_truncation(self):
  b=bytearray(self.data);b[29]^=1
  for v in [bytes(b),self.data[:-2],self.data+b'x']:
   with self.assertRaises(ValueError):m._png_header(v,3,3)
 def test_existing_destination_not_overwritten(self):
  d=self.out/'public-depth';d.mkdir();(d/'1-depth.png').write_bytes(b'original');r=self.run_export();self.assertFalse(r['exported']);self.assertEqual((d/'1-depth.png').read_bytes(),b'original')
if __name__=='__main__':unittest.main()
