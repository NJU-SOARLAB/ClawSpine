# SOARLAB-RSI-Infra concurrency prototype

This additive Python 3.9+ prototype separates episode scheduling from search
policy. It does not replace `tools/self_evolution/`, start services, change active
experiments, or migrate the existing dashboard. It is **not a production
distributed scheduler**.

## Boundaries

| Layer | Responsibilities | Current location |
| --- | --- | --- |
| Evolution strategy | Hypotheses, tree expansion, candidate selection, scoring decisions | Existing `tools/self_evolution/`; future search implementation |
| Infra control plane | Opaque task admission, group fairness, capacity, cancellation, factual events/results | `tools/rsi_infra/core.py` |
| Execution adapters | Frozen artifact loading, simulator lifecycle, native harness, observations/actions, stop acknowledgments | Injected `executor` and `cleanup`; demonstrations in `examples/` |
| Provider gateway | Actual model/endpoint, authentication, HTTP, retries and usage receipts | Adapter; prototype supplies an independent concurrency gate |
| Dashboard | Read factual events/results and strategy projections | Existing dashboard, unchanged; future consumer of infra API |

`group_id` is an opaque fairness key. An experiment may use candidate IDs as
groups and store candidate provenance in `metadata`; infra does not interpret
these values, compare candidates, compute benchmark success, or prune a tree.

## Minimal API

```python
from tools.rsi_infra import AdapterCapabilities, InfraScheduler, TaskSpec

async def execute(task, ctx):
    simulator = await acquire_episode_slot(task)  # adapter-owned persistent pool
    for _ in range(3):
        async with ctx.resource("gpu"):
            observation = await simulator.observe_and_step()
        # No GPU transaction lock is held while waiting for provider admission
        # or cloud output. The episode remains resident in its simulator slot.
        decision = await ctx.run_provider("qwen-plan", model_request, observation)
        await simulator.record_decision(decision)
    return {"artifact_uri": simulator.receipt_uri}

async def cleanup(task, ctx):
    await release_episode_slot_after_stop_ack(task.task_id)

scheduler = InfraScheduler(
    execute, cleanup=cleanup,
    max_active_episodes=8,
    provider_limits={"qwen-plan": 4},
    resource_limits={"gpu": 1},
    adapter=AdapterCapabilities("step_driven", compute_slicing=True),
)
scheduler.submit_many([
    TaskSpec("task-1", "opaque-group-1", "frozen-evaluation-key-1", payload={}),
    TaskSpec("task-2", "opaque-group-2", "frozen-evaluation-key-2", payload={}),
])
results = await scheduler.run()
```

The adapter functions in this example are intentionally application supplied.
The core does not know simulator, model, task-goal or search details.

| API | Contract |
| --- | --- |
| `submit_many(specs)` | Atomically enqueue descriptors and return canonical task IDs. No simulator, asyncio task, or provider request is created for queued work. |
| `await run()` | Drain queued work, admitting at most `max_active_episodes`. Accept additional submissions while draining. Returns all recorded results. A later submission can be drained with another `run()`. |
| `events(after_sequence=0)` | Poll factual events with monotonic timestamps. Bounded history; inspect `oldest_event_sequence` for missing history. |
| `await cancel(task_id)` | Cancel one pending/running episode and wait for its cleanup. Other episodes continue. Repeated cancellation cannot interrupt cleanup. |
| `capacity()` | Queue depth, active/peak episodes, quarantined slots, and each provider/resource's active, waiting, peak and timing counters. |
| `results()` | Structured per-task state, adapter output/error, queue/run/cleanup and resource/provider timings. |
| `ctx.resource(name)` | Short compute transaction gate; requires the adapter to declare safe step-driven compute slicing. |
| `ctx.provider(name)` / `ctx.run_provider(name, callable, ...)` | Separate provider concurrency gate. Callable is invoked only after admission. |

Idempotency lasts for one scheduler object's lifetime. Reusing the same key with
the same group/payload/metadata returns the first task ID, even after completion.
Conflicting reuse fails before any task in that submission batch is added.
Descriptors are copied on admission so caller mutation cannot change queued work.

Admission rotates across nonempty group queues, one task per group per round.
This is start fairness, not GPU-time fairness or preemption of long episodes.
Each resident episode preserves its own observation → inference → action
dependency. Thousands of queued tasks do not imply thousands of loaded scenes or
simultaneous HTTP requests.

## Simulator clock and release contracts

* A **step-driven** adapter explicitly permits its simulation clock to stay still
  while the model responds. It may opt into short compute transaction gates.
* A **continuous** adapter must keep physics and control running during model
  waits, using appropriately reserved external simulator capacity. It may use
  the provider gate, but cannot opt into this prototype's compute slicing gate.
  The scheduler never inserts an implicit physics pause or changes time limits.
* GPU and provider gate scopes cannot overlap within an episode. Provider calls
  can wait for capacity without holding a GPU transaction lock. Resident simulator
  memory remains allocated; it is bounded separately by episode capacity.
* A blocking simulator API must execute in an explicitly managed worker process
  or another cancellation-aware transport. Cancelling `asyncio.to_thread` does
  not stop its underlying GPU work. The adapter must await a physical stop/idle
  acknowledgment before its cleanup returns and a worker becomes reusable.
* `cleanup` is called once for every started episode, including execution failure
  and cancellation. It is not called for work cancelled before admission. A
  cleanup failure is retained separately from any execution error and quarantines
  that resident slot. If all slots are quarantined, `run()` returns with remaining
  tasks still queued and emits `capacity_blocked`. Recovery is an explicit future
  service capability; this prototype never invents a successful release.

Gate `hold_seconds` measures transaction wall time, including transport and GPU
readback. It is **not** GPU kernel time or GPU utilization. Sum timings only across
disjoint stages when constructing a per-task time partition; overlapping episodes
must not be added and called end-to-end wall time. Actual GPU utilization needs
device-attributed telemetry joined to these monotonic event intervals.

## Validation and limits

Run CPU-only contract tests from the repository root:

```sh
python3 -m unittest discover -s tools/rsi_infra/tests -v
```

Tests cover 1,000 queued descriptors with four resident executors, cross-group
fairness, separate provider/GPU bounds, idempotency, live admission, pending and
running cancellation, cleanup acknowledgment/quarantine and clock declarations.
These checks do not prove robot execution, cloud-provider capacity or GPU speedup.
Any `examples/` hardware experiment must retain actual configured model/device
IDs and fixed workload evidence separately from benchmark scores.

The prototype is single-process, in-memory and cooperative asyncio. It has no
durable leases, restart recovery, distributed token accounting, model quota
discovery, RPM/TPM limits, adaptive concurrency, retry policy, fairness weights,
artifact storage or authenticated service API. Results, idempotency records and
task descriptors remain in memory; only event history is bounded. Future service
work should provide persistence and explicit lease renewal/stop receipts before
production deployment. The core never changes an existing benchmark's simulator
clock semantics, wall-clock limits or scoring rules.

## Native DSH compatibility bridge

`native_bridge.py` is the opt-in process bridge for frozen native adapter batches.
The existing md_ai_kit bootstrap selects it when `batch.infra.enabled` is true:

```json
{
  "infra": {
    "enabled": true,
    "max_active_episodes": 4,
    "episodes_per_gpu": 2,
    "provider_limit": 8,
    "actor_uid_base": 61001
  }
}
```

The bridge uses `InfraScheduler` candidate-group admission, independent native
processes, bounded resident slots, and atomic per-episode progress. Each task
can override the shared batch config with a `native_config` object (for example
artifact, candidate_id, model, split and runtime_index). Task IDs must be unique
within the allocation; the default fairness group is its effective candidate ID.
The actor still receives only the original public native envelope. Each active
lane receives a different actor UID, mutable directory and selected GPU UUID.

GPU visibility must exactly match the scheduler allocation. The Habitat adapter
selects the lane's visible device index and checks its actual EGL→CUDA UUID after
construction; multi-card renderers cannot fall back to a requested index. Native
GPU transactions use the adapter's per-allocation/device short lock, released
during model waits. The core reports these as adapter-owned transactions, never
as measured core GPU hold times. Residency is bounded by both logical capacity
and allocated cards × episodes per card.

An allocation-local streaming HTTP permit endpoint admits real upstream model
requests through `ctx.provider("navigation")`. The native proxy holds the permit
socket from request admission until upstream completion/abort. Requests within
one episode are serialized; independent episodes share `provider_limit`. This
is not an account-global RPM/TPM gateway; the outer orchestrator must divide an
account's concurrency allowance across allocations. Credentials are inherited
privately and are not saved in task descriptors or events.

Cancellation first closes that task's permits, then drains the owned process
and its recorded nested process groups. A lane is reusable only after physical
process release; failed release quarantines capacity. CPU tests exercise real
subprocess bounds, fairness, independent bindings, incremental output, provider
permits and descendant cleanup. They do not prove a native GPU navigation result.
This first bridge retains each episode's own backend and rebuilds its environment;
it does not claim simulator snapshots, persistent scene reuse or distributed
restart recovery. `VirtualContextPool` remains separately scoped as below.

## Optional virtual contexts over bounded physical backends

`virtual_context.py` is an additional isolated prototype for adapters that can
serialize all state relevant to a declared **step-driven workload**. It permits
1,024 logical contexts to share a small physical backend pool. Waiting for model
output consumes only a logical context and its serialized snapshot; the physical
backend is returned after each restore → execute → save transaction.

```python
from tools.rsi_infra.virtual_context import (
    SnapshotCapabilities, VirtualContextPool,
)

pool = VirtualContextPool(
    backends=persistent_backend_pool,
    restore=restore_opaque_bytes,      # async (backend, bytes) -> None
    save=save_opaque_bytes,            # async (backend) -> bytes
    capabilities=SnapshotCapabilities(
        sim_clock_policy="step_driven",
        complete_snapshot=True,
        scope="adapter-declared fixed-workload state",
    ),
)
handle = pool.create_context("opaque-task-id", initial_snapshot_bytes)
receipt = await pool.transact(handle, observe_and_step)
decision = await model_request(receipt.value)  # physical backend already returned
receipt = await pool.transact(handle, apply_decision)
```

The callback must await actual physical completion and return a materialized
observation/result, not a mutable reference to the borrowed backend. Transactions
for the same context are serialized. `replace_context(handle, bytes)` waits for
its current transaction and returns a new generation; stale handles are rejected.
`snapshot(handle)` returns the last committed immutable bytes. `capacity()` reports
logical contexts, physical lane counts, quarantines and serialized bytes;
`events()` carries context ID, generation, transaction ID and monotonic timestamp.
Per-transaction receipts contain context/lane wait, restore/execute/save timing,
and exact serialized bytes passed to restore and returned by save.

Cancellation before physical admission executes nothing. Cancellation after
admission waits for the physical operation and save to finish, including repeated
cancellation requests, before any successor can reuse that backend. The logical
snapshot may therefore advance even though the caller receives `CancelledError`;
the cancellation receipt records whether it committed. This is a drain contract,
not an attempt to undo physical work. A restore, callback or save exception
quarantines the backend and invalidates the logical context. No partial snapshot
is published. If all backends fail, queued transactions receive an explicit
`NoHealthyBackendError`; the pool does not silently recreate or reset them.

Snapshot support is an adapter assertion, not a simulator guarantee inferred by
infra. For a static Habitat navigation fixture, an adapter may declare only the
agent/sensor state needed by its fixed workload. That declaration does **not**
cover a manipulation scene with changing objects, contacts, dynamics, controllers
or random state. Continuous-clock or incomplete-snapshot adapters are rejected.
General simulation-in-the-loop workloads can keep dedicated resident backends
and still use the separate provider scheduler until a valid snapshot interface
exists. This prototype does not replace physical resource leases, interprocess
reply correlation, durable snapshots or simulator-specific snapshot validation.

## Measured examples

The independent experiment and its limits are documented in
[the concurrency proposal](../../docs/self-evolution/rsi-infra-concurrency-20260929.md).
`examples/habitat_demo.py` runs a fixed-action, unscored transport fixture using
persistent Habitat child processes. It supports controlled model-delay phases and
real provider image/tool requests, keeping GPU operations outside model waits.
It requires prepared scene assets, a scheduler allocation and private credentials.
It is not a replacement robot agent or the native DSH benchmark driver.

`examples/provider_probe.py` is an optional standalone provider capacity probe;
its route JSON uses credential environment references. Avoid putting credential
values in the config, logs or artifact tree. CPU tests require no provider key,
GPU or optional HTTP client.

`examples/concurrency_ladder.py` multiplexes declared static Habitat snapshots over
bounded physical lanes, measures logical task windows separately from resident
backends, and checks the current EGL device against allocated CUDA UUIDs.
`examples/residency_probe.py` measures actual independent-process memory growth
and stops admitting new processes before the next measured allocation lacks
headroom. It does not deliberately force driver OOM or claim a hardware maximum.
`examples/async_model_client.py` exposes real image requests with send/receive
trace timestamps. PNG compression is configurable without changing image pixels.
All three are experiments, not an implementation of complete dynamic robot state.
