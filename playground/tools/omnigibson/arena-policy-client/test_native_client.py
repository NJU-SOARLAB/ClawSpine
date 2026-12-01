"""Actual CPU/ZMQ wire tests with explicitly synthetic test replies, not a VLA/robot trial."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import argparse, ast, hashlib, importlib.util, importlib.metadata, json, sys, threading, time
import numpy as np
import pytest
import torch
import zmq
from arena_policy_client import ActionChunkingClientSidePolicy, ActionChunkingState, MessageSerializer, RemotePolicyConfig, create_g1_policy

ROOT = Path(__file__).parent
ARENA = Path("/workspace")

def native_module(name, file):
    spec = importlib.util.spec_from_file_location(name, file)
    result = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(result)
    return result

class TestWireServer:
    __test__ = False
    def __init__(self, *, action_dim=50, delay_action=0, bad_chunk=False):
        self.context = zmq.Context(); self.ready = threading.Event(); self.stop = threading.Event()
        self.messages = []; self.raw_messages = []; self.chunk_number = 0
        self.action_dim, self.delay_action, self.bad_chunk = action_dim, delay_action, bad_chunk
        self.thread = threading.Thread(target=self.run, daemon=True)
        self.thread.start(); assert self.ready.wait(2)

    def run(self):
        socket = self.context.socket(zmq.REP)
        socket.setsockopt(zmq.RCVTIMEO, 50); socket.setsockopt(zmq.SNDTIMEO, 100); socket.setsockopt(zmq.LINGER, 0)
        self.port = socket.bind_to_random_port("tcp://127.0.0.1"); self.ready.set()
        serializer = native_module("native_serializer_server", ARENA / "isaaclab_arena/remote_policy/message_serializer.py").MessageSerializer
        try:
            while not self.stop.is_set():
                try: data = socket.recv()
                except zmq.Again: continue
                self.raw_messages.append(data)
                request = serializer.from_bytes(data); self.messages.append(request)
                endpoint = request["endpoint"]
                if endpoint == "ping": response = {"status": "ok"}
                elif endpoint == "get_init_info": response = {"status": "success", "config": {"action_dim": self.action_dim,
                    "action_horizon": 50, "action_chunk_length": 50, "observation_keys": ["camera_obs.robot_head_cam_rgb", "policy.robot_joint_pos"]}}
                elif endpoint == "set_task_description": response = {"status": "task_description_set"}
                elif endpoint == "reset": self.chunk_number = 0; response = {"status": "reset_success"}
                elif endpoint == "get_action":
                    time.sleep(self.delay_action)
                    chunk = np.arange(2500, dtype=np.float32).reshape(1, 50, 50) + self.chunk_number * 10000
                    self.chunk_number += 1
                    if self.bad_chunk: chunk[0, 0, 0] = np.nan
                    response = {"action": chunk, "testSyntheticReply": True}
                else: response = {"error": "unexpected test endpoint"}
                try: socket.send(serializer.to_bytes(response))
                except zmq.Again: pass
        finally:
            socket.close(linger=0); self.context.term()

    def close(self):
        self.stop.set(); self.thread.join(2); assert not self.thread.is_alive()

@pytest.fixture
def server():
    value = TestWireServer()
    yield value
    value.close()

def observation(step=0):
    # Test arrays only. Production receives measured RGB/proprioception from OG.
    return {"camera_obs": {"robot_head_cam_rgb": torch.arange(8 * 12 * 3, dtype=torch.int64).remainder(256).to(torch.uint8).reshape(1, 8, 12, 3)},
        "policy": {"robot_joint_pos": torch.full((1, 43), step * 0.01, dtype=torch.float32)},
        "not_sent": {"testExtra": True}}

def test_no_simulation_import_and_source_class_integrity():
    assert not torch.cuda.is_available(), "Run this checker without GPU devices"
    assert not any(name == "omni" or name == "carb" or name.startswith("isaaclab") or name.startswith("isaacsim") for name in sys.modules)
    manifest = json.loads((ROOT / "source-manifest.json").read_text())
    for entry in manifest["files"]:
        original = (ARENA / entry["source"]).read_bytes(); vendored = (ROOT / entry["vendored"]).read_bytes()
        assert hashlib.sha256(original).hexdigest() == entry["sourceSha256"]
        assert hashlib.sha256(vendored).hexdigest() == entry["vendoredSha256"]
        old = [ast.dump(n, include_attributes=False) for n in ast.parse(original).body if isinstance(n, (ast.ClassDef, ast.FunctionDef))]
        new = [ast.dump(n, include_attributes=False) for n in ast.parse(vendored).body if isinstance(n, (ast.ClassDef, ast.FunctionDef))]
        assert old == new
    print(json.dumps({"nativeModulesVerified": len(manifest["files"]), "simulationImported": False, "gpuAvailable": False,
        "runtimeVersions": {name: importlib.metadata.version(name) for name in ["torch", "numpy", "msgpack", "pyzmq", "gymnasium", "pytest"]}}))

def test_native_msgpack_bytes_and_decoding_are_exact():
    original = native_module("native_serializer_test", ARENA / "isaaclab_arena/remote_policy/message_serializer.py").MessageSerializer
    payload = {"endpoint": "get_action", "data": {"observation": {"camera_obs.robot_head_cam_rgb": np.arange(36, dtype=np.uint8).reshape(1, 3, 4, 3),
        "policy.robot_joint_pos": np.linspace(-1, 1, 43, dtype=np.float32).reshape(1, 43)}}, "scalar": np.float32(0.5)}
    assert MessageSerializer.to_bytes(payload) == original.to_bytes(payload)
    decoded = original.from_bytes(MessageSerializer.to_bytes(payload))
    for key, value in payload["data"]["observation"].items():
        np.testing.assert_array_equal(decoded["data"]["observation"][key], value)
    with pytest.raises(ValueError): MessageSerializer.to_bytes({"array": np.asarray([object()], dtype=object)})

def test_native_chunk_state_parity_including_last_row_and_partial_reset():
    original_type = native_module("native_chunk_state", ARENA / "isaaclab_arena/policy/action_chunking.py").ActionChunkingState
    actual, original = [kind(1, 50, 50, 50, "cpu") for kind in [ActionChunkingState, original_type]]
    calls = [0, 0]
    def fetch(index):
        calls[index] += 1
        return torch.arange(2500, dtype=torch.float32).reshape(1, 50, 50) + calls[index] * 10000
    for step in range(176):
        if step == 125: actual.reset(); original.reset()
        left, right = actual.get_action(lambda: fetch(0)), original.get_action(lambda: fetch(1))
        assert torch.equal(left, right)
        assert torch.equal(actual.current_action_index, original.current_action_index)
        assert torch.equal(actual.env_requires_new_chunk, original.env_requires_new_chunk)
        assert torch.equal(actual.current_action_chunk, original.current_action_chunk)
    assert calls == [5, 5]

def test_real_zmq_handshake_task_reset_observation_and_chunk_parity(server):
    client = create_g1_policy("127.0.0.1", server.port, 1000)
    original_state_type = native_module("native_chunk_wire_reference", ARENA / "isaaclab_arena/policy/action_chunking.py").ActionChunkingState
    reference = original_state_type(1, 50, 50, 50, "cpu"); count = 0
    def fetch():
        nonlocal count
        chunk = torch.arange(2500, dtype=torch.float32).reshape(1, 50, 50) + count * 10000; count += 1; return chunk
    try:
        assert (client.protocol.action_dim, client.protocol.action_horizon, client.protocol.action_chunk_length) == (50, 50, 50)
        client.reset(); client.set_task_description("打开我面前的柜门。")
        for step in range(176):
            if step == 125:
                client.reset(); client.set_task_description("检查完后把门关好。")
                reference.reset(); count = 0
            actual = client.get_action(None, observation(step))
            assert torch.equal(actual, reference.get_action(fetch))
        assert client.stats_snapshot() == {"queryAttempts": 5, "queryResponses": 5, "returnedActions": 176,
            "resets": 2, "taskDescriptionUpdates": 2, "epochReturnedActions": 51,
            "scope": "Actual RPC attempts/responses and delivered chunk rows; not robot or task success"}
        requests = [r for r in server.messages if r["endpoint"] == "get_action"]
        assert len(requests) == 5
        for request, step in zip(requests, [0, 50, 100, 125, 175]):
            packed = request["data"]["observation"]
            assert set(packed) == {"camera_obs.robot_head_cam_rgb", "policy.robot_joint_pos"}
            assert packed["camera_obs.robot_head_cam_rgb"].dtype == np.uint8
            np.testing.assert_array_equal(packed["policy.robot_joint_pos"], observation(step)["policy"]["robot_joint_pos"].numpy())
        assert [r["data"] for r in server.messages if r["endpoint"] == "set_task_description"] == [
            {"task_description": "打开我面前的柜门。"}, {"task_description": "检查完后把门关好。"}]
        assert [r["data"] for r in server.messages if r["endpoint"] == "reset"] == [{"env_ids": [0], "options": None}] * 2
        assert server.messages[0] == {"endpoint": "ping"}
        assert server.messages[1] == {"endpoint": "get_init_info", "data": {"requested_action_mode": "chunk"}}
        print(json.dumps({"scope": "CPU-native-ZMQ-chunk-protocol-not-real-model-or-robot", "wireActionQueries": 5,
            "deliveredRows": 176, "resets": 2, "exactChunkParity": True, "exactCallerIntents": True}))
    finally: client.shutdown_remote(kill_server=False)
    assert not any(r["endpoint"] == "kill" for r in server.messages)

def test_scope_guards_and_worker_ownership_do_not_issue_fake_queries(server):
    client = create_g1_policy("127.0.0.1", server.port, 1000)
    try:
        with pytest.raises(RuntimeError, match="exact caller intent"): client.get_action(None, observation())
        with pytest.raises(ValueError): client.set_task_description(None)
        client.reset(); client.set_task_description("Move toward the counter")
        with ThreadPoolExecutor(1) as pool:
            with pytest.raises(RuntimeError, match="one worker thread"): pool.submit(client.get_action, None, observation()).result()
        broken = observation(); broken["policy"]["robot_joint_pos"] = torch.zeros((1, 29))
        with pytest.raises(ValueError): client.get_action(None, broken)
        assert client.stats_snapshot()["queryAttempts"] == 0
        client.get_action(None, observation())
        with pytest.raises(RuntimeError, match="Reset native client chunks"): client.set_task_description("A different intent")
        with pytest.raises(ValueError): client.shutdown_remote(kill_server=True)
    finally: client.shutdown_remote(kill_server=False)

def test_bad_handshake_and_nonfinite_action_are_rejected():
    server = TestWireServer(action_dim=49)
    try:
        with pytest.raises(ValueError, match="50D"): create_g1_policy("127.0.0.1", server.port, 1000)
    finally: server.close()
    server = TestWireServer(bad_chunk=True)
    client = create_g1_policy("127.0.0.1", server.port, 1000)
    try:
        client.reset(); client.set_task_description("Test malformed reply rejection")
        with pytest.raises(ValueError, match="nonfinite"): client.get_action(None, observation())
        assert client.stats_snapshot()["queryResponses"] == 1
        assert client.stats_snapshot()["returnedActions"] == 0
    finally: client.shutdown_remote(False); server.close()

def test_timeout_closes_poisoned_req_socket_without_retry_or_hanging_shutdown():
    server = TestWireServer(delay_action=0.2)
    client = create_g1_policy("127.0.0.1", server.port, 50)
    try:
        client.reset(); client.set_task_description("Test late response")
        started = time.monotonic()
        with pytest.raises(zmq.Again): client.get_action(None, observation())
        client.shutdown_remote(False)
        assert time.monotonic() - started < 0.5
        with pytest.raises(RuntimeError, match="closed"): client.get_action(None, observation())
        assert client.stats_snapshot()["queryAttempts"] == 1
        assert client.stats_snapshot()["queryResponses"] == 0
    finally: client.shutdown_remote(False); server.close()

def test_disconnected_init_is_bounded_and_remote_addresses_are_denied():
    for host in ["example.com", "172.20.0.1", "localhost"]:
        with pytest.raises(ValueError, match="loopback"): create_g1_policy(host, 28557, 50)
    context = zmq.Context(); socket = context.socket(zmq.REP)
    port = socket.bind_to_random_port("tcp://127.0.0.1"); socket.close(0); context.term()
    started = time.monotonic()
    with pytest.warns(UserWarning, match="Failed to ping"):
        with pytest.raises(RuntimeError, match="Failed to connect"): create_g1_policy("127.0.0.1", port, 50)
    assert time.monotonic() - started < 0.5

def test_native_from_args_and_outer_owner_ticket_wrapper_remain_compatible(server):
    parser = ActionChunkingClientSidePolicy.add_args_to_parser(argparse.ArgumentParser())
    args = parser.parse_args(["--remote_host", "127.0.0.1", "--remote_port", str(server.port), "--remote_timeout_ms", "1000", "--policy_device", "cpu"])
    args.num_envs = 1
    client = ActionChunkingClientSidePolicy.from_args(args)
    try:
        client.reset(); client.set_task_description("Test cancelled ownership")
        original = client.remote_client.get_action
        owner = {"active": True}
        def checked_query(observation):
            if not owner["active"]: raise RuntimeError("owner was already cancelled")
            result = original(observation)
            # A deliberate TEST-only owner cancellation after real wire reply.
            owner["active"] = False
            if not owner["active"]: raise RuntimeError("late result rejected")
            return result
        client.remote_client.get_action = checked_query
        with pytest.raises(RuntimeError, match="late result"): client.get_action(None, observation())
        assert client.stats_snapshot()["queryAttempts"] == 1
        assert client.stats_snapshot()["queryResponses"] == 1
        assert client.stats_snapshot()["returnedActions"] == 0
        assert bool(client._chunking_state.env_requires_new_chunk.all())
    finally: client.shutdown_remote(False)
