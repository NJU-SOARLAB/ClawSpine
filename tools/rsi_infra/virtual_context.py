"""Experimental snapshot multiplexing over a bounded physical backend pool.

Snapshots are opaque bytes. The adapter must declare that they cover the entire
state relevant to its *declared workload*. This is not a generic robot snapshot
implementation and does not imply that a scene or manipulation state is portable.
"""

import asyncio
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Dict, List, Mapping, Optional, Sequence


@dataclass(frozen=True)
class SnapshotCapabilities:
    sim_clock_policy: str
    complete_snapshot: bool
    scope: str


@dataclass(frozen=True)
class ContextHandle:
    context_id: str
    generation: int


@dataclass(frozen=True)
class TransactionResult:
    context_id: str
    generation: int
    transaction_id: int
    lane_id: int
    value: Any
    snapshot_bytes: bytes
    metrics: Mapping[str, Any]


@dataclass(frozen=True)
class ContextEvent:
    sequence: int
    monotonic_seconds: float
    kind: str
    context_id: Optional[str]
    generation: Optional[int]
    transaction_id: Optional[int]
    details: Mapping[str, Any]


class StaleContextError(ValueError):
    pass


class InvalidContextError(RuntimeError):
    pass


class NoHealthyBackendError(RuntimeError):
    pass


class TransactionError(RuntimeError):
    def __init__(self, stage: str, cause: BaseException):
        super().__init__("backend transaction failed in %s: %s: %s" % (
            stage, type(cause).__name__, str(cause)))
        self.stage = stage
        self.cause_type = type(cause).__name__


@dataclass
class _Context:
    handle: ContextHandle
    snapshot: bytes
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    invalid_reason: Optional[str] = None


@dataclass
class _Outcome:
    result: Optional[TransactionResult] = None
    error: Optional[TransactionError] = None


class VirtualContextPool:
    """Multiplex logical contexts; never retain a physical lane during model wait.

    All APIs run on one asyncio event-loop thread. Every transaction restores its
    own snapshot, runs a callback, saves the new snapshot, then returns the lane.
    Different transactions of one logical context are serialized. Exceptions
    quarantine both the lane and the context. Once physical work starts, caller
    cancellation drains it before any lane can be reused.

    An adapter callback must await real backend completion. Cancelling a Python
    task cannot drain a detached process, background thread, or unawaited RPC.
    The pool deliberately has no force-release timeout or inferred reset policy.
    """

    def __init__(self, backends: Sequence[Any], *,
                 restore: Callable[[Any, bytes], Awaitable[None]],
                 save: Callable[[Any], Awaitable[bytes]],
                 capabilities: SnapshotCapabilities,
                 event_history_limit: int = 10000):
        if capabilities.sim_clock_policy != "step_driven" or not capabilities.complete_snapshot:
            raise ValueError("virtual contexts require explicit complete, step-driven snapshots")
        if not isinstance(capabilities.scope, str) or not capabilities.scope.strip():
            raise ValueError("adapter must declare the snapshot workload scope")
        if not backends:
            raise ValueError("at least one physical backend is required")
        if len({id(backend) for backend in backends}) != len(backends):
            raise ValueError("each physical backend object must be unique")
        if event_history_limit < 1:
            raise ValueError("event history capacity must be positive")
        self.capabilities = capabilities
        self._backends = tuple(backends)
        self._restore = restore
        self._save = save
        self._contexts = {}  # type: Dict[str, _Context]
        self._available = deque(range(len(backends)))
        self._condition = asyncio.Condition()
        self._quarantined = {}  # type: Dict[int, str]
        self._events = deque(maxlen=event_history_limit)
        self._sequence = 0
        self._next_transaction = 0
        self._in_flight = 0
        self._active_physical = 0
        self._peak_physical = 0
        self._idle = asyncio.Event()
        self._idle.set()
        self._counters = {
            "transactions_submitted": 0, "transactions_completed": 0,
            "transactions_failed": 0, "transactions_cancelled": 0,
            "transactions_rejected": 0,
            "cancelled_transactions_drained": 0,
            "restore_bytes_submitted": 0, "save_bytes_returned": 0,
        }

    def _emit(self, kind, handle=None, transaction_id=None, **details):
        self._sequence += 1
        self._events.append(ContextEvent(
            self._sequence, time.monotonic(), kind,
            handle.context_id if handle else None,
            handle.generation if handle else None,
            transaction_id, details,
        ))

    @staticmethod
    def _validate_snapshot(snapshot):
        if not isinstance(snapshot, bytes):
            raise TypeError("snapshots must be immutable bytes serialized by the adapter")

    def _lookup(self, handle):
        if not isinstance(handle, ContextHandle):
            raise TypeError("a ContextHandle is required")
        record = self._contexts.get(handle.context_id)
        if record is None or record.handle.generation != handle.generation:
            raise StaleContextError("context handle is unknown or has a stale generation")
        return record

    def create_context(self, context_id: str, initial_snapshot: bytes) -> ContextHandle:
        self._validate_snapshot(initial_snapshot)
        if not isinstance(context_id, str) or not context_id:
            raise ValueError("context_id must be a nonempty opaque string")
        if context_id in self._contexts:
            raise ValueError("context already exists; use replace_context to change generation")
        handle = ContextHandle(context_id, 1)
        self._contexts[context_id] = _Context(handle, initial_snapshot)
        self._emit("context_created", handle, snapshot_bytes=len(initial_snapshot))
        return handle

    async def replace_context(self, handle: ContextHandle, snapshot: bytes) -> ContextHandle:
        """Explicitly replace a logical state after all of its current work drains.

        This does not recover a quarantined physical backend. Already queued
        operations using the previous handle fail their generation check.
        """
        self._validate_snapshot(snapshot)
        record = self._lookup(handle)
        async with record.lock:
            if self._lookup(handle) is not record:
                raise StaleContextError("context was replaced while waiting")
            replacement = ContextHandle(handle.context_id, handle.generation + 1)
            self._contexts[handle.context_id] = _Context(replacement, snapshot)
            self._emit("context_replaced", replacement, snapshot_bytes=len(snapshot))
            return replacement

    def snapshot(self, handle: ContextHandle) -> bytes:
        """Return the last committed immutable snapshot, never uncommitted state."""
        return self._lookup(handle).snapshot

    def events(self, after_sequence: int = 0) -> List[ContextEvent]:
        return [event for event in self._events if event.sequence > after_sequence]

    def capacity(self) -> Dict[str, Any]:
        return {
            "logical_contexts": len(self._contexts),
            "invalid_contexts": sorted(key for key, ctx in self._contexts.items() if ctx.invalid_reason),
            "physical_lanes": len(self._backends),
            "available_lanes": len(self._available),
            "active_physical_lanes": self._active_physical,
            "peak_physical_lanes": self._peak_physical,
            "quarantined_lanes": dict(self._quarantined),
            "transactions_in_flight": self._in_flight,
            "snapshot_bytes_resident": sum(len(ctx.snapshot) for ctx in self._contexts.values()),
            "counters": dict(self._counters),
            "snapshot_scope": self.capabilities.scope,
            "event_sequence": self._sequence,
            "oldest_event_sequence": self._events[0].sequence if self._events else None,
        }

    async def drain(self):
        """Wait for all currently submitted transactions, including queued ones."""
        await self._idle.wait()

    async def _take_lane(self):
        async with self._condition:
            try:
                while not self._available:
                    if len(self._quarantined) == len(self._backends):
                        raise NoHealthyBackendError("all physical backends are quarantined")
                    await self._condition.wait()
                return self._available.popleft()
            except asyncio.CancelledError:
                # A cancelled waiter must pass its wakeup to the next waiter.
                if self._available:
                    self._condition.notify(1)
                raise

    async def _return_lane(self, lane_id, error=None):
        async with self._condition:
            if error is None:
                self._available.append(lane_id)
            else:
                self._quarantined[lane_id] = str(error)
            self._active_physical -= 1
            if len(self._quarantined) == len(self._backends):
                self._condition.notify_all()
            elif self._available:
                self._condition.notify(1)

    async def _execute(self, record, lane_id, transaction_id, operation,
                       started_at, context_wait, lane_wait):
        backend = self._backends[lane_id]
        metrics = {
            "context_wait_seconds": context_wait, "lane_wait_seconds": lane_wait,
            "restore_seconds": 0.0, "operation_seconds": 0.0, "save_seconds": 0.0,
            "restore_bytes_submitted": len(record.snapshot), "save_bytes_returned": 0,
        }
        self._active_physical += 1
        self._peak_physical = max(self._peak_physical, self._active_physical)
        self._emit("transaction_started", record.handle, transaction_id, lane_id=lane_id)
        stage = "restore"
        stage_started = time.monotonic()
        self._counters["restore_bytes_submitted"] += len(record.snapshot)
        try:
            await self._restore(backend, record.snapshot)
            metrics["restore_seconds"] = time.monotonic() - stage_started
            self._emit("snapshot_restored", record.handle, transaction_id, lane_id=lane_id,
                       snapshot_bytes=len(record.snapshot))
            stage, stage_started = "operation", time.monotonic()
            value = await operation(backend)
            metrics["operation_seconds"] = time.monotonic() - stage_started
            stage, stage_started = "save", time.monotonic()
            snapshot = await self._save(backend)
            self._validate_snapshot(snapshot)
            metrics["save_seconds"] = time.monotonic() - stage_started
            metrics["save_bytes_returned"] = len(snapshot)
            self._counters["save_bytes_returned"] += len(snapshot)
            record.snapshot = snapshot
        except (Exception, asyncio.CancelledError) as exc:
            metrics[stage + "_seconds"] = time.monotonic() - stage_started
            error = TransactionError(stage, exc)
            record.invalid_reason = str(error)
            self._counters["transactions_failed"] += 1
            self._emit("backend_quarantined", record.handle, transaction_id,
                       lane_id=lane_id, error=str(error), metrics=metrics)
            await self._return_lane(lane_id, error)
            return _Outcome(error=error)
        metrics["total_seconds"] = time.monotonic() - started_at
        result = TransactionResult(record.handle.context_id, record.handle.generation,
                                   transaction_id, lane_id, value, snapshot, metrics)
        self._counters["transactions_completed"] += 1
        await self._return_lane(lane_id)
        self._emit("transaction_completed", record.handle, transaction_id,
                   lane_id=lane_id, metrics=metrics)
        return _Outcome(result=result)

    async def transact(self, handle: ContextHandle,
                       operation: Callable[[Any], Awaitable[Any]]) -> TransactionResult:
        record = self._lookup(handle)
        started_at = time.monotonic()
        self._next_transaction += 1
        transaction_id = self._next_transaction
        self._in_flight += 1
        self._idle.clear()
        self._counters["transactions_submitted"] += 1
        self._emit("transaction_queued", handle, transaction_id)
        physical_task = None
        try:
            async with record.lock:
                if self._lookup(handle) is not record:
                    raise StaleContextError("context was replaced while waiting")
                if record.invalid_reason:
                    raise InvalidContextError(record.invalid_reason)
                context_wait = time.monotonic() - started_at
                lane_started = time.monotonic()
                lane_id = await self._take_lane()
                lane_wait = time.monotonic() - lane_started
                physical_task = asyncio.create_task(self._execute(
                    record, lane_id, transaction_id, operation,
                    started_at, context_wait, lane_wait,
                ))
                try:
                    outcome = await asyncio.shield(physical_task)
                except asyncio.CancelledError:
                    self._emit("cancellation_draining", handle, transaction_id, lane_id=lane_id)
                    # Cancellation of the caller must never abort an unacknowledged
                    # physical transaction and let a late reply reach its successor.
                    while not physical_task.done():
                        try:
                            await asyncio.shield(physical_task)
                        except asyncio.CancelledError:
                            continue
                    outcome = physical_task.result()
                    self._counters["cancelled_transactions_drained"] += 1
                    self._emit("cancellation_drained", handle, transaction_id,
                               lane_id=lane_id, committed=outcome.error is None,
                               error=str(outcome.error) if outcome.error else None)
                    raise
                if outcome.error:
                    raise outcome.error
                return outcome.result
        except asyncio.CancelledError:
            self._counters["transactions_cancelled"] += 1
            self._emit("transaction_cancelled", handle, transaction_id,
                       physical_started=physical_task is not None)
            raise
        except (StaleContextError, InvalidContextError, NoHealthyBackendError) as exc:
            self._counters["transactions_rejected"] += 1
            self._emit("transaction_rejected", handle, transaction_id, error=str(exc))
            raise
        finally:
            self._in_flight -= 1
            if self._in_flight == 0:
                self._idle.set()
