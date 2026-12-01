"""Pure feedback geometry plus bridge lifecycle; no simulator/model invocation."""
import copy,json,math,sys,unittest
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from action_feedback import summarize,validate_motion_scales,VERSION,POSE_SOURCE
from backend import EpisodeBridge
SCALES={'forward_step_m':.17,'turn_degrees':30,'look_degrees':12}
def pose(x=0,yaw=0,status='tracked'):
 c,s=math.cos(math.radians(yaw)),math.sin(math.radians(yaw))
 return {'source':POSE_SOURCE,'tracking_status':status,'camera_to_world':[[c,0,s,x],[0,1,0,0],[-s,0,c,0],[0,0,0,1]]}
def feedback(action='MOVE_FORWARD',before=None,after=None,requested=None):
 before=pose()if before is None else before;after=[pose(.17)]if after is None else after;n=len(after)
 return summarize(action,n if requested is None else requested,n,SCALES,before,after,10,10+n)
class ActionFeedbackTests(unittest.TestCase):
 def test_stationary_estimate_is_zero_not_a_blocked_or_success_verdict(self):
  r=feedback(after=[pose()]);self.assertEqual(r['estimated_net_translation_m'],0);self.assertEqual(r['nominal_executed_translation_m'],.17);self.assertNotIn('blocked',json.dumps(r));self.assertNotIn('success',r)
 def test_net_displacement_not_travelled_path(self):
  r=feedback(after=[pose(1),pose(0)]);self.assertEqual(r['estimated_net_translation_m'],0);self.assertEqual(r['nominal_executed_translation_m'],.34)
 def test_turn_wrap_and_repeated_full_turn_are_net_angles(self):
  r=feedback('TURN_LEFT',pose(yaw=179),[pose(yaw=-179)]);self.assertAlmostEqual(r['estimated_net_rotation_degrees'],2)
  r=feedback('TURN_LEFT',pose(),[pose(yaw=n*30)for n in range(1,13)]);self.assertAlmostEqual(r['estimated_net_rotation_degrees'],0);self.assertEqual(r['nominal_executed_rotation_degrees'],360)
  r=feedback('TURN_RIGHT',pose(),[pose(yaw=-n*30)for n in range(1,8)]);self.assertAlmostEqual(r['estimated_net_rotation_degrees'],150)
 def test_scales_are_controller_owned_and_executed_count_drives_nominal(self):
  r=feedback(after=[pose(.17),pose(.34)],requested=20);self.assertEqual(r['requested_primitives'],20);self.assertEqual(r['executed_primitives'],2);self.assertEqual(r['nominal_executed_translation_m'],.34)
  self.assertEqual(feedback('LOOK_DOWN',after=[pose()])['nominal_executed_rotation_degrees'],12)
 def test_pre_pose_missing_or_untracked_is_unknown(self):
  for before in [{},pose(status='lost'),{**pose(),'source':'simulator_true_pose'}]:
   r=feedback(before=before);self.assertEqual(r['status'],'unknown');self.assertIsNone(r['estimated_net_translation_m'])
 def test_intermediate_tracking_loss_stays_unknown_even_after_recovery(self):
  r=feedback(after=[pose(.1,status='lost'),pose(.2)]);self.assertEqual(r['status'],'unknown');self.assertEqual(r['reason'],'tracking_unavailable_during_action')
 def test_reinitialization_or_malformed_rotation_is_unknown(self):
  m=pose();m['camera_to_world'][0][0]=2
  for after in [[pose(status='initialized')],[m]]:self.assertEqual(feedback(after=after)['status'],'unknown')
 def test_no_private_fields_or_matrix_copied_to_output(self):
  before=pose();before['private_goal']=[999,999,999];after=pose(.1);after['metrics']={'success':True};r=feedback(before=before,after=[after]);self.assertNotIn('private',json.dumps(r));self.assertNotIn('camera_to_world',r);self.assertNotIn('metrics',r)
 def test_sequence_discontinuity_rejected_as_unknown(self):
  r=summarize('MOVE_FORWARD',1,1,SCALES,pose(),[pose(.1)],1,99);self.assertEqual(r['reason'],'observation_sequence_discontinuity')
 def test_missing_scales_fails_without_defaults(self):
  with self.assertRaisesRegex(ValueError,'MOTION_SCALES'):summarize('MOVE_FORWARD',1,1,{},pose(),[pose()],0,1)
 def test_absent_look_scale_is_allowed_only_without_look_actions(self):
  scales={**SCALES,'look_degrees':None}
  validate_motion_scales(scales,['MOVE_FORWARD','TURN_LEFT','STOP'])
  r=summarize('TURN_LEFT',1,1,scales,pose(),[pose(yaw=30)],0,1)
  self.assertEqual(r['nominal_executed_rotation_degrees'],30)
  self.assertEqual(summarize('STOP',1,1,scales,pose(),[pose()],0,1)['nominal_executed_rotation_degrees'],0)
  with self.assertRaisesRegex(ValueError,'MOTION_SCALES'):validate_motion_scales(scales,['LOOK_UP'])
  with self.assertRaisesRegex(ValueError,'MOTION_SCALES'):summarize('LOOK_UP',1,1,scales,pose(),[pose()],0,1)
 def bridge(self,poses,max_steps=2):
  class Env:
   current_episode=SimpleNamespace(episode_id='e',scene_id='s');episode_over=False
   def reset(self):return {'rgb':'image','depth':'depth','gps':'SECRET_TRUE_POSE'}
   def step(self,action):return self.reset()
   def get_metrics(self):raise AssertionError('Private metrics must not be read during action')
   def get_agent_state(self):raise AssertionError('No simulator true pose')
   def close(self):pass
  class B(EpisodeBridge):
   def capture_pose(self):
    self.capture_timestamp=0;self.pose=copy.deepcopy(poses.pop(0));self.captures=getattr(self,'captures',0)+1
  c=dict(suite='hm3d_objectnav',unit_id='u',episode_id='e',scene_id='s',protocol_sha256='p',actions=['MOVE_FORWARD','TURN_LEFT','STOP'],max_steps=max_steps,wall_seconds=600,observation_keys=['rgb','depth'],action_feedback_version=VERSION,motion_scales=SCALES)
  b=B(Env(),c,lambda k,v:v,lambda r:None,lambda:0);b.admit();return b
 def test_partial_budget_and_duplicate_return_same_atomic_feedback(self):
  b=self.bridge([pose(),pose(.17),pose(.34)]);args={'action':'MOVE_FORWARD','repeat':20,'invocation_id':'same'};r=b.request('act',args);self.assertEqual(r['executed_primitives'],2);self.assertEqual(r['action_feedback']['nominal_executed_translation_m'],.34);self.assertEqual(b.captures,3);self.assertEqual(b.request('act',args),r);self.assertEqual(b.captures,3);self.assertNotIn('SECRET',json.dumps(r))
 def test_backend_preserves_intermediate_loss_without_extra_observations(self):
  b=self.bridge([pose(),pose(status='lost'),pose(.34)]);r=b.request('act',{'action':'MOVE_FORWARD','repeat':2,'invocation_id':'x'});self.assertEqual(r['action_feedback']['status'],'unknown');self.assertEqual(b.captures,3)

if __name__=='__main__':unittest.main()
