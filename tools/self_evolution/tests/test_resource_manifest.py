import hashlib,json,tempfile,time,unittest
from pathlib import Path
from unittest.mock import patch
from types import SimpleNamespace
from tools.self_evolution.resource_preflight import audit_files,check_receipt,run

class ManifestTests(unittest.TestCase):
 def test_corruption_missing_and_broken_target_are_detected(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/"file";p.write_bytes(b"original");m={str(p):{"sha256":hashlib.sha256(b"original").hexdigest(),"bytes":8}}
   self.assertTrue(audit_files(m)["passed"])
   p.write_bytes(b"modified");self.assertFalse(audit_files(m)["passed"])
   p.unlink();self.assertFalse(audit_files(m)["passed"])
   p.symlink_to("missing");self.assertFalse(audit_files({str(p):{"symlink":"missing"}})["passed"])
 def test_receipts_bind_identity_freshness_and_content(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/"r";p.write_text(json.dumps({"passed":True,"observed_epoch":100,"cluster":"expected"}));b={"path":str(p),"sha256":hashlib.sha256(p.read_bytes()).hexdigest(),"max_age_seconds":100,"identity":{"cluster":"expected"}}
   self.assertTrue(check_receipt(b,now=150)["passed"])
   with self.assertRaisesRegex(ValueError,"STALE"):check_receipt(b,now=201)
   with self.assertRaisesRegex(ValueError,"IDENTITY"):check_receipt({**b,"identity":{"cluster":"other"}},now=150)
   p.write_text("{}");
   with self.assertRaisesRegex(ValueError,"HASH"):check_receipt(b,now=150)
 def test_probe_requires_same_job_terminal_success(self):
  with tempfile.TemporaryDirectory() as d:
   p=Path(d)/"probe";p.write_text(json.dumps({"passed":True,"observed_epoch":time.time(),"cluster":"bj4090","gpu_query":"RTX 4090 GPU-test","render_checks":[{"passed":True}],"job_id":42,"run_id":"expected-run"}))
   spec={"cluster":"bj4090","mdak_cli":"/fake/mdak","receipts":{"gpu_probe":{"path":str(p),"sha256":hashlib.sha256(p.read_bytes()).hexdigest()}}}
   for state,rid,valid in [("SUCCEEDED","expected-run",True),("SUBMITTED","expected-run",False),("SUCCEEDED","other",False)]:
    with patch("tools.self_evolution.resource_preflight.subprocess.run",return_value=SimpleNamespace(stdout=f"Status : {state}\nRun ID : {rid}")):
     if valid:self.assertTrue(run(spec)["passed"])
     else:
      with self.assertRaisesRegex(ValueError,"SCHEDULER"):run(spec)
if __name__=="__main__":unittest.main()
