"""Resource-bounded socket seam; native endpoint/serialization logic is unchanged."""
import threading
import zmq
from .vendor.remote_policy.policy_client import PolicyClient

class BoundedPolicyClient(PolicyClient):
    def __init__(self, config):
        if config.host != "127.0.0.1" or type(config.port) is not int or not 1024 <= config.port <= 65535:
            raise ValueError("The private G1 policy client requires an explicit loopback port")
        if type(config.timeout_ms) is not int or not 1 <= config.timeout_ms <= 120000:
            raise ValueError("Native RPC timeout must be 1..120000 ms")
        self._owner_thread = threading.get_ident()
        self._closed = False
        super().__init__(config)
        self._socket.setsockopt(zmq.SNDTIMEO, config.timeout_ms)
        self._socket.setsockopt(zmq.LINGER, 0)
        self._socket.setsockopt(zmq.MAXMSGSIZE, 32 * 1024 * 1024)

    def _require_owner(self):
        if threading.get_ident() != self._owner_thread:
            raise RuntimeError("Native ZMQ client must be constructed, queried and closed by one worker thread")

    def call_endpoint(self, endpoint, data=None, requires_input=True):
        self._require_owner()
        if self._closed:
            raise RuntimeError("Native policy connection is closed; create a new client, never reuse a timed-out REQ socket")
        try:
            return super().call_endpoint(endpoint, data, requires_input)
        except zmq.ZMQError:
            # No retries or stale response recovery. The body owns cancellation.
            self.close()
            raise

    def close(self):
        self._require_owner()
        if self._closed:
            return
        self._closed = True
        self._socket.close(linger=0)
        self._context.term()
