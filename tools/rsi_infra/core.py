"""In-memory concurrency prototype; no search policy or benchmark scoring.

An executor owns one episode. Its context meters provider calls separately from
short GPU sections. Queued TaskSpecs do not create simulator instances or Tasks.
Only cooperative asyncio adapters are supported; blocking simulator APIs belong
in explicitly managed worker processes, with cancellation acknowledged there.
"""

import asyncio
import copy
import time
from collections import OrderedDict, deque
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Dict, Iterable, List, Mapping, Optional


@dataclass(frozen=True)
class TaskSpec:
    task_id: str
    group_id: str
    idempotency_key: str
    payload: Mapping[str, Any] = field(default_factory=dict)
    metadata: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class AdapterCapabilities:
    """The adapter declares its clock contract; the scheduler never pauses it.

    continuous adapters may use provider capacity, but must independently keep
    physics/control alive and cannot opt into the short compute slicing gate.
    """

    sim_clock_policy: str
    compute_slicing: bool = False

    def __post_init__(self):
        if self.sim_clock_policy not in ("step_driven", "continuous"):
            raise ValueError("sim_clock_policy must be step_driven or continuous")
        if self.compute_slicing and self.sim_clock_policy != "step_driven":
            raise ValueError("compute slicing requires an explicitly step-driven adapter")


@dataclass(frozen=True)
class Event:
    sequence: int
    monotonic_seconds: float
    task_id: Optional[str]
    group_id: Optional[str]
    kind: str
    details: Mapping[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class TaskResult:
    task_id: str
    group_id: str
    status: str
    output: Any
    error: Optional[Mapping[str, str]]
    metrics: Mapping[str, Any]


@dataclass
class _Record:
    spec: TaskSpec
    queued_at: float
    state: str = "queued"
    started_at: Optional[float] = None
    task: Optional[asyncio.Task] = None
    entered: bool = False
    cleaning: bool = False
    cancel_requested: bool = False
    result: Optional[TaskResult] = None


class _Gate:
    def __init__(self, limit: int):
        if not isinstance(limit, int) or isinstance(limit, bool) or limit < 1:
            raise ValueError("capacity must be a positive integer")
        self.limit = limit
        self.semaphore = asyncio.Semaphore(limit)
        self.active = 0
        self.peak = 0
        self.waiting = 0
        self.acquisitions = 0
        self.wait_seconds = 0.0
        self.hold_seconds = 0.0

    def snapshot(self):
        return {key: getattr(self, key) for key in (
            "limit", "active", "peak", "waiting", "acquisitions",
            "wait_seconds", "hold_seconds",
        )}


class ExecutionContext:
    """Per-episode resource accounting and cancellation-aware capacity gates."""

    def __init__(self, scheduler: "InfraScheduler", record: _Record):
        self._scheduler = scheduler
        self._record = record
        self._held = set()
        self._using = set()
        self._live = True
        self.timings = {}  # type: Dict[str, Dict[str, float]]

    @property
    def task_id(self):
        return self._record.spec.task_id

    def emit(self, kind: str, **details):
        self._scheduler._emit(kind, self._record, details)

    @asynccontextmanager
    async def _acquire(self, kind: str, name: str, gates):
        if not self._live:
            raise RuntimeError("episode context has already closed")
        key = kind + ":" + name
        if key in self._using:
            raise RuntimeError("resource gates are not reentrant: " + key)
        if kind == "provider" and any(k.startswith("resource:") for k in self._using):
            raise RuntimeError("release compute resources before waiting for a provider")
        if kind == "resource" and any(k.startswith("provider:") for k in self._using):
            raise RuntimeError("release provider capacity before entering compute resources")
        if name not in gates:
            raise KeyError("unconfigured " + key)
        self._using.add(key)
        gate = gates[name]
        started_wait = time.monotonic()
        metrics = self.timings.setdefault(key, {
            "wait_seconds": 0.0, "hold_seconds": 0.0, "acquisitions": 0,
        })
        gate.waiting += 1
        self.emit("capacity_wait", capacity=key)
        try:
            await gate.semaphore.acquire()
        except BaseException:
            self._using.remove(key)
            raise
        finally:
            waited = time.monotonic() - started_wait
            gate.waiting -= 1
            gate.wait_seconds += waited
            metrics["wait_seconds"] += waited
        acquired_at = time.monotonic()
        gate.active += 1
        gate.peak = max(gate.peak, gate.active)
        gate.acquisitions += 1
        metrics["acquisitions"] += 1
        self._held.add(key)
        self.emit("capacity_acquired", capacity=key, wait_seconds=waited)
        try:
            yield
        finally:
            held = time.monotonic() - acquired_at
            self._held.remove(key)
            self._using.remove(key)
            gate.active -= 1
            gate.hold_seconds += held
            metrics["hold_seconds"] += held
            gate.semaphore.release()
            self.emit("capacity_released", capacity=key, hold_seconds=held)

    def resource(self, name: str = "gpu"):
        if not self._scheduler.adapter.compute_slicing:
            raise RuntimeError("adapter has not declared step-driven compute slicing")
        return self._acquire("resource", name, self._scheduler._resources)

    def provider(self, name: str):
        return self._acquire("provider", name, self._scheduler._providers)

    async def run_provider(self, name: str, operation: Callable[..., Awaitable[Any]],
                           *args, **kwargs):
        """Create the operation after admission; no waiting coroutine is leaked."""
        async with self.provider(name):
            return await operation(*args, **kwargs)


class InfraScheduler:
    """Round-robin admission across opaque groups, independent capacity gates.

    All calls must originate on one event-loop thread. run() drains currently
    queued and concurrently submitted work and returns when both queue and active
    work are empty. Call run() again after a later submission. There is no durable
    service, retry, scoring, candidate selection, or implicit simulator pause.
    """

    def __init__(self, executor: Callable[[TaskSpec, ExecutionContext], Awaitable[Any]],
                 *, max_active_episodes: int,
                 provider_limits: Optional[Mapping[str, int]] = None,
                 resource_limits: Optional[Mapping[str, int]] = None,
                 adapter: AdapterCapabilities,
                 cleanup: Optional[Callable[[TaskSpec, ExecutionContext], Awaitable[None]]] = None,
                 max_queued: int = 100000, event_history_limit: int = 10000):
        if not isinstance(max_active_episodes, int) or isinstance(max_active_episodes, bool) or max_active_episodes < 1:
            raise ValueError("max_active_episodes must be a positive integer")
        if max_queued < 1 or event_history_limit < 1:
            raise ValueError("queue and event capacities must be positive")
        self.executor = executor
        self.cleanup = cleanup
        self.adapter = adapter
        self.max_active_episodes = max_active_episodes
        self.max_queued = max_queued
        self._providers = {k: _Gate(v) for k, v in (provider_limits or {}).items()}
        self._resources = {k: _Gate(v) for k, v in (resource_limits or {}).items()}
        self._records = {}  # type: Dict[str, _Record]
        self._idempotency = {}  # type: Dict[str, str]
        self._groups = OrderedDict()
        self._active = {}  # type: Dict[str, asyncio.Task]
        self._quarantined = set()
        self._queued = 0
        self._active_peak = 0
        self._running = False
        self._changed = asyncio.Event()
        self._sequence = 0
        self._events = deque(maxlen=event_history_limit)

    def _emit(self, kind, record=None, details=None):
        self._sequence += 1
        spec = record.spec if record else None
        self._events.append(Event(
            self._sequence, time.monotonic(), spec.task_id if spec else None,
            spec.group_id if spec else None, kind, details or {},
        ))

    @staticmethod
    def _equivalent(left, right):
        return (left.group_id == right.group_id and left.payload == right.payload
                and left.metadata == right.metadata)

    def submit_many(self, specs: Iterable[TaskSpec]) -> List[str]:
        """Atomically accept descriptors; duplicate keys return the canonical id.

        Reusing a key with different group/payload/metadata or a task id with a
        different key is an error, including after completion. No task starts yet.
        """
        staged = {}  # type: Dict[str, TaskSpec]
        keys = dict(self._idempotency)
        canonical = []
        for original in specs:
            spec = copy.deepcopy(original)
            if not isinstance(spec, TaskSpec) or not all(
                isinstance(x, str) and x for x in (spec.task_id, spec.group_id, spec.idempotency_key)
            ):
                raise ValueError("TaskSpec needs nonempty task, group and idempotency ids")
            if spec.idempotency_key in keys:
                task_id = keys[spec.idempotency_key]
                existing = staged.get(task_id) or self._records[task_id].spec
                if not self._equivalent(existing, spec):
                    raise ValueError("idempotency key conflicts with an earlier task")
                other = staged.get(spec.task_id) or (
                    self._records[spec.task_id].spec if spec.task_id in self._records else None
                )
                if other and other.idempotency_key != spec.idempotency_key:
                    raise ValueError("task id already belongs to a different idempotency key")
                canonical.append(task_id)
                continue
            if spec.task_id in self._records or spec.task_id in staged:
                raise ValueError("task id already belongs to a different idempotency key")
            keys[spec.idempotency_key] = spec.task_id
            staged[spec.task_id] = spec
            canonical.append(spec.task_id)
        if self._queued + len(staged) > self.max_queued:
            raise ValueError("queue capacity exceeded")
        for spec in staged.values():
            record = _Record(spec, time.monotonic())
            self._records[spec.task_id] = record
            self._idempotency[spec.idempotency_key] = spec.task_id
            self._groups.setdefault(spec.group_id, deque()).append(spec.task_id)
            self._queued += 1
            self._emit("queued", record)
        self._changed.set()
        return canonical

    def _pop(self):
        while self._groups:
            group_id, queue = self._groups.popitem(last=False)
            record = self._records[queue.popleft()]
            if queue:
                self._groups[group_id] = queue
            if record.state == "queued":
                self._queued -= 1
                return record
        return None

    def capacity(self) -> Dict[str, Any]:
        return {
            "queued": self._queued,
            "active_episodes": len(self._active),
            "max_active_episodes": self.max_active_episodes,
            "peak_active_episodes": self._active_peak,
            "quarantined_episodes": sorted(self._quarantined),
            "available_episode_slots": max(0, self.max_active_episodes - len(self._active) - len(self._quarantined)),
            "max_queued": self.max_queued,
            "providers": {k: v.snapshot() for k, v in self._providers.items()},
            "resources": {k: v.snapshot() for k, v in self._resources.items()},
            "adapter": {"sim_clock_policy": self.adapter.sim_clock_policy,
                        "compute_slicing": self.adapter.compute_slicing},
            "event_sequence": self._sequence,
            "oldest_event_sequence": self._events[0].sequence if self._events else None,
        }

    def events(self, after_sequence: int = 0) -> List[Event]:
        """Bounded history. Compare capacity.oldest_event_sequence for a gap."""
        return [event for event in self._events if event.sequence > after_sequence]

    def results(self) -> List[TaskResult]:
        return [record.result for record in self._records.values() if record.result is not None]

    async def cancel(self, task_id: str) -> bool:
        record = self._records.get(task_id)
        if record is None or record.result is not None:
            return False
        if record.state == "queued":
            self._queued -= 1
            record.state = "cancelled"
            elapsed = time.monotonic() - record.queued_at
            record.result = TaskResult(task_id, record.spec.group_id, "cancelled", None, None, {
                "queue_seconds": elapsed, "total_seconds": elapsed,
                "run_seconds": 0.0, "cleanup_seconds": 0.0, "capacities": {},
                "cleanup_state": "not_started", "cleanup_error": None,
            })
            self._emit("cancelled", record, {"before_start": True})
        elif record.task is not None:
            first_cancel = not record.cancel_requested
            record.cancel_requested = True
            if record.entered and not record.cleaning and first_cancel:
                record.task.cancel()
            # A second cancel must not interrupt the first cancellation's cleanup.
            await asyncio.shield(record.task)
        self._changed.set()
        return True

    async def _execute(self, record):
        record.entered = True
        context = ExecutionContext(self, record)
        output, error, status = None, None, "succeeded"
        try:
            if record.cancel_requested:
                raise asyncio.CancelledError()
            output = await self.executor(record.spec, context)
        except asyncio.CancelledError:
            status = "cancelled"
        except Exception as exc:
            status, error = "failed", {"type": type(exc).__name__, "message": str(exc)}
        cleanup_started = time.monotonic()
        record.cleaning = True
        cleanup_state, cleanup_error = "not_configured", None
        if self.cleanup is not None:
            try:
                await self.cleanup(record.spec, context)
                cleanup_state = "acknowledged"
            except Exception as exc:
                cleanup_state = "failed"
                cleanup_error = {"type": type(exc).__name__, "message": str(exc)}
                self._quarantined.add(record.spec.task_id)
                if error is None:
                    error = cleanup_error
                self._emit("cleanup_failed", record, {"error": str(exc)})
                # Cancellation stays visible; a successful episode with failed
                # cleanup cannot claim truthful resource release.
                if status == "succeeded":
                    status = "failed"
        finished = time.monotonic()
        if record.cancel_requested and status == "succeeded":
            status = "cancelled"
        context._live = False
        record.state = status
        record.result = TaskResult(record.spec.task_id, record.spec.group_id, status, output, error, {
            "queue_seconds": record.started_at - record.queued_at,
            "run_seconds": cleanup_started - record.started_at,
            "cleanup_seconds": finished - cleanup_started,
            "total_seconds": finished - record.queued_at,
            "capacities": context.timings,
            "cleanup_state": cleanup_state, "cleanup_error": cleanup_error,
        })
        self._emit(status, record)
        self._changed.set()

    async def run(self) -> List[TaskResult]:
        if self._running:
            raise RuntimeError("only one run() may drain a scheduler")
        self._running = True
        waiter = None
        try:
            while self._queued or self._active:
                self._changed.clear()
                for task_id, task in list(self._active.items()):
                    if task.done():
                        task.result()
                        del self._active[task_id]
                while self._queued and len(self._active) + len(self._quarantined) < self.max_active_episodes:
                    record = self._pop()
                    if record is None:
                        break
                    record.state = "running"
                    record.started_at = time.monotonic()
                    task = asyncio.create_task(self._execute(record), name="rsi:" + record.spec.task_id)
                    record.task = task
                    self._active[record.spec.task_id] = task
                    self._active_peak = max(self._active_peak, len(self._active))
                    self._emit("started", record)
                if not self._active:
                    if self._queued:
                        self._emit("capacity_blocked", details={
                            "reason": "all episode slots require cleanup recovery",
                            "quarantined_episodes": sorted(self._quarantined),
                        })
                    break
                waiter = asyncio.create_task(self._changed.wait())
                await asyncio.wait(list(self._active.values()) + [waiter],
                                   return_when=asyncio.FIRST_COMPLETED)
                if not waiter.done():
                    waiter.cancel()
                await asyncio.gather(waiter, return_exceptions=True)
                waiter = None
        except asyncio.CancelledError:
            # Drain all cleanup before propagating scheduler cancellation.
            await asyncio.gather(*(self.cancel(task_id) for task_id in list(self._records)),
                                 return_exceptions=True)
            raise
        finally:
            if waiter is not None and not waiter.done():
                waiter.cancel()
                await asyncio.gather(waiter, return_exceptions=True)
            self._active = {k: v for k, v in self._active.items() if not v.done()}
            self._running = False
        return self.results()
