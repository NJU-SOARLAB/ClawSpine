import copy,math,sys,unittest
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from runtime_contract import binary32, conversion_proof, runtime_contract_matches
from manifest import digest

class RuntimeContractTests(unittest.TestCase):
    def setUp(self):
        self.requested={'sensors':{'rgb':{'hfov_degrees':79,'position_m':[0,.88,0],'orientation_radians':[0,0,0]}},'agent':{'height_m':.88,'radius_m':.18},'metrics':{'success_distance_m':.1}}
        self.actual=copy.deepcopy(self.requested);self.actual['sensors']['rgb']['position_m'][1]=binary32(.88)
        self.sources={'habitat_sim_bindings_sha256':'a'*64,'magnum_bindings_sha256':'b'*64}
    def proof(self):return conversion_proof(self.requested,self.actual,engine_sources=self.sources,engine_version='0.3.3')
    def test_decimal_to_exact_engine_representation_needs_proof(self):
        self.assertFalse(runtime_contract_matches(self.requested,self.actual))
        p=self.proof();self.assertTrue(runtime_contract_matches(self.requested,self.actual,p))
        self.assertEqual(p['conversions'][0]['requested'],.88)
        self.assertEqual(p['conversions'][0]['observed'],self.actual['sensors']['rgb']['position_m'][1])
    def test_smaller_than_typical_tolerance_still_rejected(self):
        self.actual['sensors']['rgb']['position_m'][1]=math.nextafter(binary32(.88),math.inf)
        with self.assertRaisesRegex(ValueError,'NOT_BINARY32'):self.proof()
    def test_numeric_score_and_body_changes_never_canonicalized(self):
        for path in [('metrics','success_distance_m'),('agent','radius_m')]:
            other=copy.deepcopy(self.actual);other[path[0]][path[1]]=binary32(other[path[0]][path[1]])
            with self.assertRaisesRegex(ValueError,'UNEXPLAINED'):conversion_proof(self.requested,other,engine_sources=self.sources,engine_version='0.3.3')
    def test_tampered_or_unbound_proof_rejected(self):
        for field in ['requested_sha256','effective_sha256','proof_sha256']:
            p=self.proof();p[field]='f'*64;self.assertFalse(runtime_contract_matches(self.requested,self.actual,p))
        p=self.proof();p['engine_sources']={};p['proof_sha256']=digest({k:v for k,v in p.items()if k!='proof_sha256'});self.assertFalse(runtime_contract_matches(self.requested,self.actual,p))
    def test_raw_actual_contract_is_preserved(self):
        before=copy.deepcopy(self.actual);self.proof();self.assertEqual(self.actual,before)

    def test_freeze_accepts_only_evidenced_engine_cast(self):
        from freeze import validate_freeze,GATES
        contract=copy.deepcopy(self.requested)
        contract.update(suite='hm3d_objectnav',max_primitive_steps=500,wall_seconds=600)
        contract['contract_sha256']=digest(contract)
        raw=copy.deepcopy(contract);raw['sensors']['rgb']['position_m'][1]=binary32(.88)
        protocol=dict(passed=True,contract=contract,runtime_contract=raw,sha256=contract['contract_sha256'],max_primitive_steps=500,sensor_sha256=digest(contract['sensors']),evaluator_sha256='e'*64)
        unit=dict(unit_id='synthetic',suite='hm3d_objectnav',scene='synthetic',cohort='dev',wall_seconds=600,subgoal_count=1,private={'episode':{}})
        receipts={gate:dict(passed=True,sha256='a'*64)for gate in GATES}
        receipts.update(protocols={'hm3d_objectnav':protocol},scenes={'synthetic':dict(passed=True,geometry_sha256='g',navmesh_sha256='n',episode_alignment_sha256='e',protocol_sha256s=[contract['contract_sha256']])})
        self.assertIn('PROTOCOL_RUNTIME_PARITY_MISSING:hm3d_objectnav',validate_freeze({'units':[unit]},{'suites':[]},receipts))
        protocol['runtime_conversion']=conversion_proof(contract,raw,engine_sources=self.sources,engine_version='0.3.3')
        self.assertEqual(validate_freeze({'units':[unit]},{'suites':[]},receipts),[])
        raw['metrics']['success_distance_m']=.100000001
        self.assertIn('PROTOCOL_RUNTIME_PARITY_MISSING:hm3d_objectnav',validate_freeze({'units':[unit]},{'suites':[]},receipts))

if __name__=='__main__':unittest.main()
