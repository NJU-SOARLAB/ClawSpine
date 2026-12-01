"""Contract checks for scheduling and release; these are not robot benchmarks."""

import asyncio
import unittest

from tools.rsi_infra import AdapterCapabilities, InfraScheduler, TaskSpec


STEP = AdapterCapabilities("step_driven", compute_slicing=True)


def spec(task_id, group="group", payload=None):
    return TaskSpec(str(task_id), group, "key:" + str(task_id), payload or {})


class SchedulerTests(unittest.IsolatedAsyncioTestCase):
    async def test_thousand_queued_descriptors_create_only_bounded_executors(self):
        entered = asyncio.Event()
        proceed = asyncio.Event()
        active = 0
        peak = 0

        async def executor(task, ctx):
            nonlocal active, peak
            active += 1
            peak = max(peak, active)
            entered.set()
            try:
                await proceed.wait()
                async with ctx.resource("gpu"):
                    await asyncio.sleep(0)
                async with ctx.provider("model"):
                    await asyncio.sleep(0)
                return task.task_id
            finally:
                active -= 1

        scheduler = InfraScheduler(executor, max_active_episodes=4,
                                   provider_limits={"model": 2}, resource_limits={"gpu": 1}, adapter=STEP)
        tasks_before = len(asyncio.all_tasks())
        scheduler.submit_many(spec(i, "group:" + str(i % 10)) for i in range(1000))
        self.assertEqual(len(asyncio.all_tasks()), tasks_before)
        self.assertEqual(scheduler.capacity()["queued"], 1000)
        run = asyncio.create_task(scheduler.run())
        await entered.wait()
        await asyncio.sleep(0)
        self.assertEqual(scheduler.capacity()["active_episodes"], 4)
        self.assertEqual(scheduler.capacity()["queued"], 996)
        proceed.set()
        results = await run
        self.assertEqual(len(results), 1000)
        self.assertTrue(all(result.status == "succeeded" for result in results))
        self.assertEqual(peak, 4)
        self.assertLessEqual(scheduler.capacity()["providers"]["model"]["peak"], 2)
        self.assertEqual(scheduler.capacity()["resources"]["gpu"]["peak"], 1)

    async def test_round_robin_does_not_drain_first_candidate_first(self):
        order = []

        async def executor(task, ctx):
            order.append(task.group_id)

        scheduler = InfraScheduler(executor, max_active_episodes=1, adapter=STEP)
        scheduler.submit_many(spec(group + str(i), group) for group in "ABC" for i in range(3))
        await scheduler.run()
        self.assertEqual(order, list("ABCABCABC"))

    async def test_idempotency_is_atomic_and_preserves_original_descriptor(self):
        outputs = []

        async def executor(task, ctx):
            outputs.append(task.payload["input"])

        scheduler = InfraScheduler(executor, max_active_episodes=1, adapter=STEP)
        original = spec("1", payload={"input": 7})
        self.assertEqual(scheduler.submit_many([original, original]), ["1", "1"])
        original.payload["input"] = 8
        duplicate = TaskSpec("alternate-id", "group", "key:1", {"input": 7})
        self.assertEqual(scheduler.submit_many([duplicate]), ["1"])
        with self.assertRaises(ValueError):
            scheduler.submit_many([spec("2"), original])
        self.assertEqual(scheduler.capacity()["queued"], 1)
        await scheduler.run()
        self.assertEqual(outputs, [7])
        self.assertEqual(scheduler.submit_many([duplicate]), ["1"])
        self.assertEqual(scheduler.capacity()["queued"], 0)

    async def test_cancel_pending_never_initializes_simulator(self):
        executed, cleaned = [], []

        async def executor(task, ctx):
            executed.append(task.task_id)

        async def cleanup(task, ctx):
            cleaned.append(task.task_id)

        scheduler = InfraScheduler(executor, cleanup=cleanup, max_active_episodes=1, adapter=STEP)
        scheduler.submit_many([spec("cancel"), spec("keep")])
        self.assertTrue(await scheduler.cancel("cancel"))
        results = await scheduler.run()
        self.assertEqual(executed, ["keep"])
        self.assertEqual(cleaned, ["keep"])
        self.assertEqual(results[0].status, "cancelled")
        self.assertFalse(await scheduler.cancel("cancel"))

    async def test_cancel_running_provider_releases_without_affecting_neighbor(self):
        entered = asyncio.Event()
        cleaned = []

        async def executor(task, ctx):
            async with ctx.provider("model"):
                if task.task_id == "cancel":
                    entered.set()
                    await asyncio.Event().wait()
                return "complete"

        async def cleanup(task, ctx):
            await asyncio.sleep(0)
            cleaned.append(task.task_id)

        scheduler = InfraScheduler(executor, cleanup=cleanup, max_active_episodes=2,
                                   provider_limits={"model": 1}, adapter=STEP)
        scheduler.submit_many([spec("cancel"), spec("keep")])
        run = asyncio.create_task(scheduler.run())
        await entered.wait()
        self.assertTrue(await scheduler.cancel("cancel"))
        results = await run
        self.assertEqual([result.status for result in results], ["cancelled", "succeeded"])
        self.assertEqual(set(cleaned), {"cancel", "keep"})
        self.assertEqual(scheduler.capacity()["providers"]["model"]["active"], 0)
        self.assertEqual(scheduler.capacity()["providers"]["model"]["waiting"], 0)

    async def test_cancel_gpu_waiter_keeps_holder_and_capacity_intact(self):
        holding, release = asyncio.Event(), asyncio.Event()

        async def executor(task, ctx):
            async with ctx.resource("gpu"):
                if task.task_id == "hold":
                    holding.set()
                    await release.wait()

        scheduler = InfraScheduler(executor, max_active_episodes=2,
                                   resource_limits={"gpu": 1}, adapter=STEP)
        scheduler.submit_many([spec("hold"), spec("cancel")])
        run = asyncio.create_task(scheduler.run())
        await holding.wait()
        await asyncio.sleep(0)
        self.assertEqual(scheduler.capacity()["resources"]["gpu"]["waiting"], 1)
        await scheduler.cancel("cancel")
        self.assertEqual(scheduler.capacity()["resources"]["gpu"]["active"], 1)
        release.set()
        results = await run
        self.assertEqual([r.status for r in results], ["succeeded", "cancelled"])
        self.assertEqual(scheduler.capacity()["resources"]["gpu"]["active"], 0)

    async def test_cancel_during_cleanup_waits_for_release_acknowledgment(self):
        cleaning, release = asyncio.Event(), asyncio.Event()

        async def executor(task, ctx):
            return "result"

        async def cleanup(task, ctx):
            cleaning.set()
            await release.wait()

        scheduler = InfraScheduler(executor, cleanup=cleanup, max_active_episodes=1, adapter=STEP)
        scheduler.submit_many([spec("1")])
        run = asyncio.create_task(scheduler.run())
        await cleaning.wait()
        first = asyncio.create_task(scheduler.cancel("1"))
        second = asyncio.create_task(scheduler.cancel("1"))
        await asyncio.sleep(0)
        self.assertFalse(first.done())
        self.assertFalse(second.done())
        release.set()
        await asyncio.gather(first, second)
        self.assertEqual((await run)[0].status, "cancelled")

    async def test_submit_while_running_wakes_unused_admission_capacity(self):
        first, second, release = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def executor(task, ctx):
            (first if task.task_id == "1" else second).set()
            await release.wait()

        scheduler = InfraScheduler(executor, max_active_episodes=2, adapter=STEP)
        scheduler.submit_many([spec("1")])
        run = asyncio.create_task(scheduler.run())
        await first.wait()
        scheduler.submit_many([spec("2")])
        await asyncio.wait_for(second.wait(), 1)
        release.set()
        self.assertEqual(len(await run), 2)

    async def test_cloud_inside_gpu_gate_fails_and_releases_it(self):
        called = False

        async def request():
            nonlocal called
            called = True

        async def executor(task, ctx):
            async with ctx.resource("gpu"):
                await ctx.run_provider("model", request)

        scheduler = InfraScheduler(executor, max_active_episodes=1,
                                   provider_limits={"model": 1}, resource_limits={"gpu": 1}, adapter=STEP)
        scheduler.submit_many([spec("1")])
        results = await scheduler.run()
        self.assertFalse(called)
        self.assertEqual(results[0].status, "failed")
        self.assertIn("release compute resources", results[0].error["message"])
        self.assertEqual(scheduler.capacity()["resources"]["gpu"]["active"], 0)

    async def test_continuous_clock_is_not_silently_sliced(self):
        with self.assertRaises(ValueError):
            AdapterCapabilities("continuous", compute_slicing=True)

        async def executor(task, ctx):
            async with ctx.resource("gpu"):
                pass

        scheduler = InfraScheduler(executor, max_active_episodes=1, resource_limits={"gpu": 1},
                                   adapter=AdapterCapabilities("continuous"))
        scheduler.submit_many([spec("1")])
        self.assertEqual((await scheduler.run())[0].status, "failed")

    async def test_cleanup_failure_is_not_claimed_as_success(self):
        async def executor(task, ctx):
            return 42

        async def cleanup(task, ctx):
            raise RuntimeError("worker did not acknowledge stop")

        scheduler = InfraScheduler(executor, cleanup=cleanup, max_active_episodes=1, adapter=STEP)
        scheduler.submit_many([spec("1")])
        result = (await scheduler.run())[0]
        self.assertEqual(result.status, "failed")
        self.assertEqual(result.output, 42)
        self.assertIn("acknowledge", result.error["message"])
        self.assertEqual(result.metrics["cleanup_state"], "failed")
        self.assertEqual(scheduler.capacity()["quarantined_episodes"], ["1"])
        scheduler.submit_many([spec("2")])
        await scheduler.run()
        self.assertEqual(scheduler.capacity()["queued"], 1)
        self.assertEqual(scheduler.events()[-1].kind, "capacity_blocked")

    async def test_cancel_entire_run_waits_for_all_cleanup(self):
        entered = asyncio.Event()
        cleaned = []

        async def executor(task, ctx):
            entered.set()
            async with ctx.provider("model"):
                await asyncio.Event().wait()

        async def cleanup(task, ctx):
            await asyncio.sleep(0)
            cleaned.append(task.task_id)

        scheduler = InfraScheduler(executor, cleanup=cleanup, max_active_episodes=2,
                                   provider_limits={"model": 1}, adapter=STEP)
        scheduler.submit_many([spec("1"), spec("2"), spec("3")])
        run = asyncio.create_task(scheduler.run())
        await entered.wait()
        run.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await run
        self.assertEqual(set(cleaned), {"1", "2"})
        self.assertTrue(all(r.status == "cancelled" for r in scheduler.results()))
        self.assertEqual(scheduler.capacity()["providers"]["model"]["active"], 0)
        self.assertEqual(scheduler.capacity()["active_episodes"], 0)

    async def test_metrics_and_bounded_event_history_are_explicit(self):
        async def executor(task, ctx):
            async with ctx.resource("gpu"):
                await asyncio.sleep(0)

        scheduler = InfraScheduler(executor, max_active_episodes=1, resource_limits={"gpu": 1},
                                   adapter=STEP, event_history_limit=3)
        scheduler.submit_many([spec("1")])
        result = (await scheduler.run())[0]
        self.assertGreaterEqual(result.metrics["queue_seconds"], 0)
        self.assertGreaterEqual(result.metrics["capacities"]["resource:gpu"]["hold_seconds"], 0)
        events = scheduler.events()
        self.assertEqual(len(events), 3)
        self.assertGreater(events[0].sequence, 1)
        self.assertEqual(scheduler.events(events[-1].sequence), [])


if __name__ == "__main__":
    unittest.main()
