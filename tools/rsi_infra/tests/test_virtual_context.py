import asyncio
import unittest

from tools.rsi_infra.virtual_context import (
    InvalidContextError, NoHealthyBackendError, SnapshotCapabilities,
    StaleContextError, TransactionError, VirtualContextPool,
)


CAPS = SnapshotCapabilities("step_driven", True, "opaque-counter CPU fixture")


class Backend:
    def __init__(self):
        self.state = 0
        self.busy = False


async def restore(backend, snapshot):
    if backend.busy:
        raise AssertionError("backend reused before prior operation drained")
    backend.state = int.from_bytes(snapshot, "big")
    await asyncio.sleep(0)


async def save(backend):
    await asyncio.sleep(0)
    return backend.state.to_bytes(8, "big")


def make_pool(count=4, **kwargs):
    return VirtualContextPool([Backend() for _ in range(count)], restore=restore,
                              save=save, capabilities=CAPS, **kwargs)


async def increment(backend):
    backend.busy = True
    previous = backend.state
    await asyncio.sleep(0)
    backend.state += 1
    backend.busy = False
    return previous


class VirtualContextTests(unittest.IsolatedAsyncioTestCase):
    async def test_1024_logical_contexts_share_only_four_physical_lanes(self):
        pool = make_pool()
        handles = [pool.create_context(str(i), (i * 100).to_bytes(8, "big")) for i in range(1024)]
        results = await asyncio.gather(*(pool.transact(handle, increment) for handle in handles))
        self.assertEqual([result.value for result in results], [i * 100 for i in range(1024)])
        for i, handle in enumerate(handles):
            self.assertEqual(int.from_bytes(pool.snapshot(handle), "big"), i * 100 + 1)
        stats = pool.capacity()
        self.assertEqual(stats["logical_contexts"], 1024)
        self.assertEqual(stats["peak_physical_lanes"], 4)
        self.assertEqual(stats["available_lanes"], 4)
        self.assertEqual(stats["transactions_in_flight"], 0)
        self.assertEqual(stats["snapshot_bytes_resident"], 8192)
        self.assertEqual(stats["counters"]["restore_bytes_submitted"], 8192)
        self.assertEqual(stats["counters"]["save_bytes_returned"], 8192)

    async def test_one_context_transactions_are_serialized_and_state_is_saved(self):
        pool = make_pool()
        handle = pool.create_context("same", bytes(8))
        results = await asyncio.gather(*(pool.transact(handle, increment) for _ in range(20)))
        self.assertEqual([r.value for r in results], list(range(20)))
        self.assertEqual(int.from_bytes(pool.snapshot(handle), "big"), 20)
        self.assertEqual(pool.capacity()["peak_physical_lanes"], 1)

    async def test_waiting_for_model_holds_no_backend(self):
        pool = make_pool(1)
        first = pool.create_context("first", bytes(8))
        second = pool.create_context("second", (100).to_bytes(8, "big"))
        model_wait, model_done = asyncio.Event(), asyncio.Event()

        async def episode():
            await pool.transact(first, increment)
            model_wait.set()
            await model_done.wait()
            await pool.transact(first, increment)

        task = asyncio.create_task(episode())
        await model_wait.wait()
        result = await pool.transact(second, increment)
        self.assertEqual(result.value, 100)
        self.assertEqual(pool.capacity()["available_lanes"], 1)
        model_done.set()
        await task
        self.assertEqual(int.from_bytes(pool.snapshot(first), "big"), 2)

    async def test_cancel_drains_physical_work_before_next_context_can_restore(self):
        pool = make_pool(1)
        first = pool.create_context("first", bytes(8))
        second = pool.create_context("second", (100).to_bytes(8, "big"))
        operating, release, successor_started = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def slow(backend):
            backend.busy = True
            operating.set()
            await release.wait()
            backend.state += 10
            backend.busy = False
            return "late reply for first context"

        async def successor(backend):
            successor_started.set()
            return await increment(backend)

        task = asyncio.create_task(pool.transact(first, slow))
        await operating.wait()
        task.cancel()
        following = asyncio.create_task(pool.transact(second, successor))
        await asyncio.sleep(0)
        task.cancel()  # repeated cancel must not abort the physical drain
        await asyncio.sleep(0)
        self.assertFalse(task.done())
        self.assertFalse(successor_started.is_set())
        self.assertEqual(pool.capacity()["available_lanes"], 0)
        release.set()
        with self.assertRaises(asyncio.CancelledError):
            await task
        result = await following
        self.assertEqual(result.value, 100)
        self.assertEqual(int.from_bytes(pool.snapshot(first), "big"), 10)
        self.assertEqual(int.from_bytes(pool.snapshot(second), "big"), 101)
        self.assertEqual(pool.capacity()["counters"]["cancelled_transactions_drained"], 1)
        await pool.drain()

    async def test_cancel_queued_transaction_never_executes_and_preserves_snapshot(self):
        pool = make_pool(1)
        first = pool.create_context("first", bytes(8))
        second = pool.create_context("second", (100).to_bytes(8, "big"))
        operating, release = asyncio.Event(), asyncio.Event()

        async def slow(backend):
            operating.set()
            await release.wait()

        running = asyncio.create_task(pool.transact(first, slow))
        await operating.wait()
        queued = asyncio.create_task(pool.transact(second, increment))
        await asyncio.sleep(0)
        queued.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await queued
        self.assertEqual(int.from_bytes(pool.snapshot(second), "big"), 100)
        release.set()
        await running
        self.assertEqual(pool.capacity()["available_lanes"], 1)

    async def test_failure_quarantines_backend_and_invalidates_context(self):
        pool = make_pool(2)
        first = pool.create_context("bad", bytes(8))
        second = pool.create_context("good", (100).to_bytes(8, "big"))

        async def fail(backend):
            backend.state = 999
            raise RuntimeError("transport reply lost")

        with self.assertRaises(TransactionError):
            await pool.transact(first, fail)
        with self.assertRaises(InvalidContextError):
            await pool.transact(first, increment)
        result = await pool.transact(second, increment)
        self.assertEqual(result.value, 100)
        self.assertEqual(int.from_bytes(pool.snapshot(first), "big"), 0)
        self.assertEqual(len(pool.capacity()["quarantined_lanes"]), 1)
        self.assertEqual(pool.capacity()["available_lanes"], 1)

    async def test_all_quarantined_backends_wake_queued_calls_with_explicit_failure(self):
        pool = make_pool(1)
        handles = [pool.create_context(str(i), bytes(8)) for i in range(2)]
        entered, release = asyncio.Event(), asyncio.Event()

        async def fail(backend):
            entered.set()
            await release.wait()
            raise RuntimeError("backend failed")

        first = asyncio.create_task(pool.transact(handles[0], fail))
        await entered.wait()
        second = asyncio.create_task(pool.transact(handles[1], increment))
        await asyncio.sleep(0)
        release.set()
        outcomes = await asyncio.gather(first, second, return_exceptions=True)
        self.assertIsInstance(outcomes[0], TransactionError)
        self.assertIsInstance(outcomes[1], NoHealthyBackendError)
        await pool.drain()

    async def test_generation_change_rejects_old_handles_and_keeps_opaque_state(self):
        pool = make_pool(1)
        old = pool.create_context("logical", bytes(8))
        new = await pool.replace_context(old, (500).to_bytes(8, "big"))
        self.assertEqual(new.generation, 2)
        with self.assertRaises(StaleContextError):
            await pool.transact(old, increment)
        self.assertEqual((await pool.transact(new, increment)).value, 500)

    async def test_save_failure_does_not_publish_partial_state_or_return_lane(self):
        async def invalid_save(backend):
            return bytearray(b"mutable")

        pool = VirtualContextPool([Backend()], restore=restore, save=invalid_save, capabilities=CAPS)
        handle = pool.create_context("logical", bytes(8))
        with self.assertRaises(TransactionError) as caught:
            await pool.transact(handle, increment)
        self.assertEqual(caught.exception.stage, "save")
        self.assertEqual(pool.snapshot(handle), bytes(8))
        self.assertEqual(pool.capacity()["available_lanes"], 0)

    async def test_continuous_and_incomplete_snapshots_are_rejected(self):
        for caps in [SnapshotCapabilities("continuous", True, "all state"),
                     SnapshotCapabilities("step_driven", False, "partial state")]:
            with self.assertRaises(ValueError):
                VirtualContextPool([Backend()], restore=restore, save=save, capabilities=caps)


if __name__ == "__main__":
    unittest.main()
