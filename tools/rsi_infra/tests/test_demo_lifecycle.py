"""CPU lifecycle checks for the GPU fixture; no Habitat or cloud calls."""

import asyncio
import io
import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import AsyncMock, patch

from tools.rsi_infra.examples.habitat_demo import Body, drain_on_cancel


class FakeStdin:
    def __init__(self):
        self.writes = asyncio.Queue()

    def write(self, data):
        self.writes.put_nowait(json.loads(data))

    async def drain(self):
        await asyncio.sleep(0)


class FakeProcess:
    def __init__(self):
        self.pid = 12345
        self.returncode = None
        self.stdin = FakeStdin()
        self.stdout = asyncio.StreamReader()
        self.killed = False
        self.waited = False

    def kill(self):
        self.killed = True

    async def wait(self):
        self.waited = True
        self.returncode = -9 if self.killed else 0
        return self.returncode


class DemoLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def test_cancelled_thread_operation_drains_before_caller_returns(self):
        entered = asyncio.Event()
        release = threading.Event()
        finished = threading.Event()
        loop = asyncio.get_running_loop()

        def operation():
            loop.call_soon_threadsafe(entered.set)
            try:
                if not release.wait(timeout=5):
                    raise RuntimeError("test operation was never released")
                return "complete"
            finally:
                finished.set()

        caller = asyncio.create_task(drain_on_cancel(asyncio.to_thread(operation)))
        try:
            await asyncio.wait_for(entered.wait(), timeout=2)
            caller.cancel()
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            self.assertFalse(caller.done())
            self.assertFalse(finished.is_set())
            release.set()
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(caller, timeout=2)
            self.assertTrue(finished.is_set())
        finally:
            release.set()
            await asyncio.gather(caller, return_exceptions=True)

    async def test_start_readiness_failure_reaps_unregistered_process(self):
        process = FakeProcess()
        create = AsyncMock(return_value=process)
        with tempfile.TemporaryDirectory() as directory:
            with patch("asyncio.create_subprocess_exec", create), patch.object(
                Body, "read", AsyncMock(side_effect=RuntimeError("fixture failed"))
            ):
                with self.assertRaisesRegex(RuntimeError, "fixture failed"):
                    await Body.start("unused-python", Path(directory) / "config.json",
                                     Path(directory), 0)
            self.assertTrue(process.killed)
            self.assertTrue(process.waited)
            self.assertEqual(process.returncode, -9)
            self.assertTrue(create.call_args.kwargs["stderr"].closed)

    async def test_cancelled_rpc_consumes_old_reply_before_body_reuse(self):
        process = FakeProcess()
        body = Body(process, io.BytesIO())
        first = asyncio.create_task(body.rpc({"method": "step", "task_id": "old"}))
        try:
            sent = await asyncio.wait_for(process.stdin.writes.get(), timeout=2)
            self.assertEqual(sent["task_id"], "old")
            first.cancel()
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            self.assertFalse(first.done())
            process.stdout.feed_data(b'{"task_id":"old","sequence":1}\n')
            with self.assertRaises(asyncio.CancelledError):
                await asyncio.wait_for(first, timeout=2)
            self.assertTrue(body.healthy)

            second = asyncio.create_task(body.rpc({"method": "begin", "task_id": "new"}))
            sent = await asyncio.wait_for(process.stdin.writes.get(), timeout=2)
            self.assertEqual(sent["task_id"], "new")
            process.stdout.feed_data(b'{"task_id":"new","sequence":0}\n')
            reply = await asyncio.wait_for(second, timeout=2)
            self.assertEqual(reply, {"task_id": "new", "sequence": 0})
            self.assertFalse(process.killed)
        finally:
            process.stdout.feed_eof()
            await asyncio.gather(first, return_exceptions=True)
            body.log.close()

    async def test_failed_rpc_marks_body_unhealthy_and_reaps_process(self):
        process = FakeProcess()
        body = Body(process, io.BytesIO())
        process.stdout.feed_eof()
        with self.assertRaisesRegex(RuntimeError, "HABITAT_FIXTURE_EXITED"):
            await body.rpc({"method": "step", "task_id": "failed"})
        self.assertFalse(body.healthy)
        self.assertTrue(process.killed)
        self.assertTrue(process.waited)
        self.assertEqual(process.returncode, -9)
        body.log.close()


if __name__ == "__main__":
    unittest.main()
