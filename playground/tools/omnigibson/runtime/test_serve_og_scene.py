"""CPU service tests with an explicit fake engine/policy; never production fallbacks."""
from pathlib import Path
from types import SimpleNamespace
import ast, hashlib, json, threading, time, urllib.request, urllib.error
import numpy as np
import pytest
from og_unified_transport import UnifiedState, PROTOCOL, start_http
from serve_og_scene import OgUnifiedBody, NativePolicyWorker, MeasuredRecorder, translation_obstructed, authored_metadata

class Clock:
    def __init__(self): self.value = 1000.0
    def __call__(self): return self.value

class FakeEngine:
    """Test-only measured sample source. No real robot or simulator is claimed."""
    def __init__(self, clock):
        self.clock=clock; self.physics_steps=self.control_steps=self.effort_applications=0
        self.floor_z=0.; self.robot_prim_path='/test/g1'; self.phase='preparation'; self.metadata={'testOnly':True,'authoredUnbounded':float('inf')}
        self.names=['left_hip_pitch_joint']+[f'test_upper_{i}' for i in range(42)]
        self.position=np.array([0,0,.78],dtype=np.float32); self.q=np.zeros(43,dtype=np.float32); self.dq=np.zeros(43,dtype=np.float32)
        self.callback=None; self.calls=[]; self.rays=[]; self.hit={}; self.capture_moves=False; self.velocity_spike_at=None
    @property
    def sim_time_s(self): return 12.0+self.physics_steps*.005
    def observe(self):
        velocity=[.3,0,0] if self.physics_steps==self.velocity_spike_at else [0,0,0]
        return {'joint_names':self.names,'joint_positions':self.q.copy(),'joint_velocities':self.dq.copy(),
            'root_position_world':self.position.copy(),'root_orientation_xyzw':[0,0,0,1],
            'root_linear_velocity_world':velocity,'root_linear_velocity_com_world':velocity,'root_angular_velocity_world':[0,0,0],
            'torso_orientation_xyzw':[0,0,0,1],'torso_angular_velocity_world':[0,0,0]}
    def audit_snapshot(self): return {'sceneJoints':{},'testOnly':True,'physicsSequence':self.physics_steps}
    def catalog(self): return {'/test/cabinet':{'id':'/test/cabinet','label':'test cabinet','joints':[]}}
    def hold_action(self): return np.concatenate([self.q.copy(),np.array([0,0,0,.75,0,0,0],dtype=np.float32)])
    def native_joint_observation(self): return self.q[None].copy()
    def set_physics_observer(self,callback): self.callback=callback
    def step(self,action50,control_source='test'):
        self.calls.append((control_source,np.asarray(action50).copy())); self.control_steps+=1
        for _ in range(4):
            self.physics_steps+=1; self.effort_applications+=1; self.clock.value+=.005
            if self.callback: self.callback()
    def capture(self):
        if self.capture_moves: self.physics_steps+=1
        rgb=np.arange(36,dtype=np.uint8).reshape(3,4,3)
        return {'rgb':rgb,'third_person':rgb.copy(),'depth':np.ones((3,4),dtype=np.float32),
            'physicsSequence':self.physics_steps,'simTimeS':self.sim_time_s,'capturedAtMs':int(time.time()*1000),
            'capturedMonotonicMs':int(self.clock()*1000)}
    def raycast_closest(self,origin,direction,distance): self.rays.append((origin,direction,distance)); return self.hit

class FakePolicy:
    """Synthetic unit-test output only; production CLI never constructs this."""
    def __init__(self,gate=None):
        self.protocol=SimpleNamespace(action_dim=50,action_horizon=50,action_chunk_length=50,
            observation_keys=['camera_obs.robot_head_cam_rgb','policy.robot_joint_pos'])
        self.gate=gate; self.reset_count=0; self.intents=[]; self.closed=False
        self.remote_client=SimpleNamespace(get_action=self.query)
    def reset(self): self.reset_count+=1
    def set_task_description(self,value): self.intents.append(value)
    def query(self,observation):
        if self.gate: assert self.gate.wait(2)
        action=np.zeros((1,50),dtype=np.float32); action[0,46]=.75
        return {'action':action}
    def get_action(self,env,observation): return self.remote_client.get_action(observation)['action']
    def shutdown_remote(self,kill_server=False): assert not kill_server; self.closed=True

def setup(tmp_path,gate=None):
    clock=Clock(); state=UnifiedState('test-g1','test-scene','test-run',tmp_path,clock=clock)
    engine=FakeEngine(clock); policy=FakePolicy(gate)
    worker=NativePolicyWorker(state,lambda:policy); worker.pool.submit(worker.initialize).result()
    body=OgUnifiedBody(state,engine,worker); body.prepare(0)
    return state,engine,worker,body,policy

def admission(state,skill='navigate',episode='test-episode'):
    return {'identity':{'robotId':state.robot_id,'ownerId':'test-owner','runId':'test-hr-run','sourceSessionId':'test-session',
        'episodeId':episode,'physicalInvocationId':'test-call-'+episode},'coreReservationId':'test-call-'+episode,
        'skill':skill,'request':{'target':{'frame':'world','x':0,'y':0,'yaw':0}} if skill=='navigate' else {'intent':'Test a generic fixture operation'},
        'deadlineMs':int(time.time()*1000)+100000,'maxDurationMs':100000,'maxSimSteps':24000,'maxPolicyQueries':100}

def cleanup(state,worker,body):
    state.closed.set(); worker.close(2); body.recorder.close(); state.events.close(); state.audit.close()

def test_transport_copy_and_pure_navigation_are_source_identical():
    root=Path(__file__).parent; manifest=json.loads((root/'og-body-source-manifest.json').read_text())
    original_transport=Path('/reference/unified_transport.py').read_bytes()
    assert hashlib.sha256(original_transport).hexdigest()==manifest['transport']['sha256']
    assert (root/'og_unified_transport.py').read_bytes()==original_transport
    original=ast.parse(Path('/reference/serve_unified_scene.py').read_text())
    local=ast.parse((root/'og_native_navigation.py').read_text())
    names=set(manifest['navigation']['selectedNames'])
    def selected(tree):
        return [ast.dump(n,include_attributes=False) for n in tree.body if isinstance(n,ast.FunctionDef) and n.name in names
            or isinstance(n,ast.Assign) and any(isinstance(t,ast.Name) and t.id in names for t in n.targets)]
    assert selected(original)==selected(local)

def test_actual_stop_window_uses_each_physics_sample_and_release_after_entire_block(tmp_path):
    state,engine,worker,body,_=setup(tmp_path)
    try:
        request=admission(state); state.execute(request)
        assert body.tick()=='navigation-stop-requested'
        for _ in range(25): body.tick()
        assert engine.physics_steps==100
        assert state.execution['status']=='stopping'
        with pytest.raises(RuntimeError): state.drain({'identity':request['identity']})
        body.tick()
        assert engine.physics_steps==104 and state.execution['physicsSteps']==104
        assert state.execution['status']=='stopped'
        assert state.execution['measurements']['stableDurationS']>=.5
        assert state.execution['measurements']['navigation']['converged'] is True
        assert state.drain({'identity':request['identity']})['resourcesReleased'] is False
        assert state.drain({'identity':request['identity']},acknowledge=True)['resourcesReleased'] is True
        assert state.audit_snapshot['sequence']==104
    finally: cleanup(state,worker,body)

def test_a_single_nonquiet_substep_resets_stop_window(tmp_path):
    state,engine,worker,body,_=setup(tmp_path)
    try:
        state.execute(admission(state)); body.tick(); engine.velocity_spike_at=99
        for _ in range(27): body.tick()
        assert state.execution['status']=='stopping'
        for _ in range(24): body.tick()
        # Quiet resumes at sample 100; sample 200 is exactly .500 s later and
        # ends a control block. Unlike the initial window, no 204 rounding occurs.
        assert state.execution['status']=='stopped' and engine.physics_steps==200
    finally: cleanup(state,worker,body)

def test_native_query_pauses_physics_renders_and_rejects_late_cancelled_action(tmp_path):
    gate=threading.Event(); state,engine,worker,body,policy=setup(tmp_path,gate)
    try:
        request=admission(state,'manipulate'); state.execute(request)
        assert body.tick()=='waiting-for-native-policy'
        end=time.monotonic()+1
        while state.execution['policyQueriesAttempted']!=1 and time.monotonic()<end: time.sleep(.005)
        assert state.execution['policyQueriesAttempted']==1
        old_frames=body.recorder.frame_sequence; engine.clock.value+=.3
        assert body.tick()=='waiting-for-native-policy' and engine.physics_steps==0
        assert body.recorder.frame_sequence>old_frames
        state.control({'protocol':PROTOCOL,'identity':request['identity'],'sequence':1,'command':'cancel','reason':'unit cancellation'})
        body.tick(); assert engine.physics_steps==4
        gate.set()
        for _ in range(30):
            body.tick()
            if state.execution['status']=='cancelled': break
        assert state.execution['status']=='cancelled'
        assert all(source=='measured-hold' for source,_ in engine.calls)
        assert state.execution['nativeControlSteps']==0 and state.execution['policyQueriesCompleted']==0
        assert policy.intents==[request['request']['intent']]
    finally: gate.set(); cleanup(state,worker,body)

def test_navigation_rule_is_original_three_rays_and_excludes_only_actual_robot(tmp_path):
    state,engine,worker,body,_=setup(tmp_path)
    try:
        action=engine.hold_action(); action[43]=.1
        engine.hit={'hit':True,'rigidBody':'/test/g1/pelvis'}
        assert translation_obstructed(engine,action) is False
        assert [row[0][2] for row in engine.rays]==[.2,.65,1.0]
        assert all(row[2]==.35 and row[0][0]==.2 for row in engine.rays)
        engine.hit={'hit':True,'rigidBody':'/test/cabinet'}
        assert translation_obstructed(engine,action) is True
    finally: cleanup(state,worker,body)

def test_camera_cannot_advance_physics_and_only_metadata_may_encode_infinity(tmp_path):
    state,engine,worker,body,_=setup(tmp_path)
    try:
        ready=json.loads((tmp_path/'ready.json').read_text())
        assert ready['sceneSessionMetadata']['authoredUnbounded']=={'$nonfinite':'Infinity'}
        engine.capture_moves=True
        with pytest.raises(RuntimeError,match='Camera capture advanced physics'): body.recorder.cameras()
    finally: cleanup(state,worker,body)

def test_same_authenticated_http_ingress_frames_cancel_drain_and_replay_rules(tmp_path):
    state,engine,worker,body,_=setup(tmp_path/'body')
    actor=tmp_path/'actor.token'; admin=tmp_path/'admin.token'
    actor.write_text('a'*64); admin.write_text('b'*64)
    server=start_http(state,actor,admin,0); port=server.server_address[1]
    def call(path,content=None,key='a'*64):
        request=urllib.request.Request(f'http://127.0.0.1:{port}/v1/'+path,
            data=None if content is None else json.dumps(content).encode(),headers={'Authorization':'Bearer '+key,'Content-Type':'application/json'})
        with urllib.request.urlopen(request,timeout=2) as response:
            return response.headers,response.read()
    try:
        with pytest.raises(urllib.error.HTTPError) as error: call('audit-snapshot')
        assert error.value.code==401
        _,audit=call('audit-snapshot',key='b'*64); assert json.loads(audit)['robotId']=='test-g1'
        _,description=call('describe'); assert json.loads(description)['protocol']==PROTOCOL
        headers,png=call('frame?kind=rgb'); assert png.startswith(b'\x89PNG\r\n\x1a\n')
        assert headers['X-Frame-Clock-Kind']=='linux-monotonic'
        _,depth=call('frame?kind=depth'); assert np.frombuffer(depth,dtype='<f4').shape==(12,)
        request=admission(state); _,value=call('execute',request); assert json.loads(value)['state']=='active'
        _,value=call('control',{'protocol':PROTOCOL,'identity':request['identity'],'sequence':1,'command':'cancel','reason':'test'})
        assert json.loads(value)['state']=='stopping'
        with pytest.raises(urllib.error.HTTPError) as error: call('drain',{'identity':request['identity']})
        assert error.value.code==409
        for _ in range(26): body.tick()
        _,value=call('drain',{'identity':request['identity']}); assert json.loads(value)['controllerQuiescent']
        _,value=call('acknowledge-core-release',{'identity':request['identity']}); assert json.loads(value)['resourcesReleased']
        with pytest.raises(urllib.error.HTTPError) as error: call('execute',request)
        assert error.value.code==400
        _,value=call('execute',admission(state,episode='next-test-episode')); assert json.loads(value)['state']=='active'
    finally: state.closed.set(); server.shutdown(); server.server_close(); cleanup(state,worker,body)

def test_owner_watchdog_and_unknown_stop_do_not_invent_completion(tmp_path):
    state,engine,worker,body,_=setup(tmp_path)
    try:
        request=admission(state); state.execute(request); engine.clock.value+=1.01; state.tick()
        assert state.execution['status']=='stopping' and state.execution['_outcome']=='failed'
        assert state.execution['controllerQuiescent'] is False
        with pytest.raises(RuntimeError): state.drain({'identity':request['identity']})
        for _ in range(26): body.tick()
        assert state.execution['status']=='failed'
        assert state.execution['resourcesReleased'] is False
    finally: cleanup(state,worker,body)

def test_slow_physics_refreshes_real_frames_on_wall_clock_not_twenty_substeps(tmp_path):
    state,engine,worker,body,_=setup(tmp_path)
    try:
        request=admission(state); request['request']['target']['x']=1.0
        state.execute(request)
        original_step=engine.step
        def slow_step(action,control_source='test'):
            # Four real test samples still span .02 sim seconds, but .72 wall
            # seconds. The old 20-physics-step cadence leaves a >3-second gap.
            original_step(action,control_source)
            engine.clock.value+=.70
        engine.step=slow_step
        previous_frame=body.recorder.frame_sequence
        for heartbeat in range(1,5):
            state.control({'protocol':PROTOCOL,'identity':request['identity'],'sequence':heartbeat,'command':'heartbeat'})
            assert body.tick()=='physics-stepped'
            assert body.recorder.frame_sequence==previous_frame+1
            previous_frame=body.recorder.frame_sequence
            frame=body.recorder.latest_frame
            assert frame['physicsSequence']==engine.physics_steps
            assert frame['clock']['capturedMonotonicMs']==int(engine.clock()*1000)
            assert all(stream['healthy'] for stream in state.stream_health())
        assert engine.physics_steps==16 and engine.control_steps==4
        assert state.execution['navigationControlSteps']==4
        # Read-only rendering did not fabricate additional physics or commands.
        assert state.execution['physicsSteps']==16 and len(engine.calls)==4
    finally: cleanup(state,worker,body)

def test_render_scheduler_uses_capture_time_not_later_artifact_write_time(tmp_path):
    state,engine,worker,body,_=setup(tmp_path)
    try:
        capture=body.recorder.cameras
        def slow_artifacts():
            capture()
            engine.clock.value+=.30
        body.recorder.cameras=slow_artifacts
        body.render_if_due()
        actual_stamp=body.recorder.latest_frame['clock']['capturedMonotonicMs']/1000
        assert body.last_render==actual_stamp
        old=body.recorder.frame_sequence
        body.render_if_due()
        assert body.recorder.frame_sequence==old+1
        assert engine.physics_steps==0
    finally: cleanup(state,worker,body)
