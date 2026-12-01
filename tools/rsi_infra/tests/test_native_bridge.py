import asyncio
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest

from tools.rsi_infra.core import AdapterCapabilities, InfraScheduler, TaskSpec
from tools.rsi_infra.native_bridge import NativeBridge, ProviderPermits, _live_group


DEVICES = [{'index': '0', 'uuid': 'GPU-one'}, {'index': '1', 'uuid': 'GPU-two'}]


class BridgeTests(unittest.IsolatedAsyncioTestCase):
    def spec(self, root, tasks):
        return {'adapter': 'tools.rsi_infra.tests.native_fixture:factory',
                'config': {'candidate_id': 'A', 'model': 'fixture',
                           'event_file': str(root / 'events.jsonl')},
                'infra': {'enabled': True, 'max_active_episodes': 2,
                          'episodes_per_gpu': 1, 'provider_limit': 1}, 'tasks': tasks}

    async def test_real_processes_are_bounded_fair_and_independent(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            tasks = [{'id': name, 'delay': .15,
                      'native_config': {'candidate_id': name[0], 'model': 'model-' + name[0]}}
                     for name in ['A1', 'A2', 'B1', 'B2']]
            bridge = NativeBridge(self.spec(root, tasks), root / 'run', devices=DEVICES)
            result = await bridge.run()
            self.assertEqual(result['outcome'], 'completed')
            self.assertTrue(result['release']['native_processes_released'])
            self.assertEqual(result['infra']['peak_active_episodes'], 2)
            self.assertEqual({row['state'] for row in result['infra']['workers']}, {'idle'})
            self.assertEqual({row['gpu_uuid'] for row in result['infra']['workers']}, {'GPU-one', 'GPU-two'})
            events = [json.loads(row) for row in (root / 'events.jsonl').read_text().splitlines()]
            starts = [event for event in events if event['kind'] == 'start']
            self.assertEqual({event['task'] for event in starts[:2]}, {'A1', 'B1'})
            self.assertEqual({event['device'] for event in starts[:2]}, {'GPU-one', 'GPU-two'})
            self.assertEqual(len({event['uid'] for event in starts[:2]}), 2)
            self.assertEqual({row['model'] for row in result['evaluations']}, {'model-A', 'model-B'})
            paths = [row['artifacts']['episode'] for row in result['episodes']]
            self.assertEqual(len(set(paths)), 4)
            self.assertTrue(all(row['infra_release_confirmed'] for row in result['episodes']))
            for path in (root / 'run').rglob('batch.json'):
                self.assertNotIn(bridge.permits.token, path.read_text())

    async def test_running_cancel_reaps_real_descendant_and_peer_continues(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pidfile = root / 'child.pid'
            spec = self.spec(root, [{'id': 'stop', 'delay': 60, 'spawn_child': True,
                                     'native_config': {'child_pid_file': str(pidfile)}},
                                    {'id': 'peer', 'delay': .5}])
            bridge = NativeBridge(spec, root / 'run', devices=DEVICES)
            running = asyncio.create_task(bridge.run())
            for _ in range(100):
                if pidfile.exists():
                    break
                await asyncio.sleep(.05)
            self.assertTrue(pidfile.exists())
            await bridge.scheduler.cancel('stop')
            result = await asyncio.wait_for(running, 15)
            stopped = next(row for row in result['episodes'] if row['task_id'] == 'stop')
            peer = next(row for row in result['episodes'] if row['task_id'] == 'peer')
            self.assertEqual(stopped['infra_status'], 'cancelled')
            self.assertTrue(stopped['infra_release_confirmed'])
            self.assertEqual(peer['outcome'], 'completed')
            child_stat = Path('/proc') / pidfile.read_text() / 'stat'
            self.assertTrue(not child_stat.exists() or child_stat.read_text().rsplit(')', 1)[1].split()[0] == 'Z')

    async def test_partial_results_persist_before_last_episode_finishes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            spec = self.spec(root, [{'id': 'short', 'delay': .02}, {'id': 'long', 'delay': 1.5}])
            bridge = NativeBridge(spec, root / 'run', devices=DEVICES)
            running = asyncio.create_task(bridge.run())
            observed = False
            for _ in range(60):
                path = root / 'run/batch-result.json'
                if path.exists():
                    receipt = json.loads(path.read_text())
                    if len(receipt['evaluations']) == 1 and not running.done():
                        self.assertTrue(any(row['state'] in ('running', 'cleanup')
                                            for row in receipt['infra']['workers']))
                        observed = True
                        break
                await asyncio.sleep(.05)
            self.assertTrue(observed)
            await running

    async def test_limit_cannot_exceed_resident_capacity(self):
        with tempfile.TemporaryDirectory() as tmp:
            spec = self.spec(Path(tmp), [])
            spec['infra']['max_active_episodes'] = 100
            bridge = NativeBridge(spec, tmp, devices=DEVICES)
            self.assertEqual(bridge.limit, 2)

    async def test_socket_permit_holds_real_provider_gate_and_revokes(self):
        permits = await ProviderPermits().start()
        context_ready = asyncio.Event()
        finish = asyncio.Event()
        async def execute(task, ctx):
            permits.register(task.task_id, ctx)
            context_ready.set()
            await finish.wait()
        scheduler = InfraScheduler(execute, max_active_episodes=1,
            provider_limits={'navigation': 1}, resource_limits={},
            adapter=AdapterCapabilities('step_driven'))
        scheduler.submit_many([TaskSpec('one', 'group', 'key')])
        runner = asyncio.create_task(scheduler.run())
        await context_ready.wait()
        port = permits.server.sockets[0].getsockname()[1]
        reader, writer = await asyncio.open_connection('127.0.0.1', port)
        writer.write(('GET /permit HTTP/1.1\r\nHost: local\r\nAuthorization: Bearer ' + permits.token
                      + '\r\nx-infra-task-id: one\r\n\r\n').encode())
        await writer.drain()
        self.assertIn(b'200 OK', await reader.readuntil(b'\r\n\r\n'))
        self.assertIn(b'ready', await reader.readuntil(b'ready\n'))
        self.assertEqual(scheduler.capacity()['providers']['navigation']['active'], 1)
        await permits.revoke('one')
        self.assertEqual(scheduler.capacity()['providers']['navigation']['active'], 0)
        writer.close()
        await writer.wait_closed()
        finish.set()
        await runner
        await permits.close()

    @unittest.skipUnless(shutil.which('node'), 'Node required for native proxy transport check')
    async def test_node_fetch_cancellation_releases_streaming_permit(self):
        permits = await ProviderPermits().start()
        ready, finish = asyncio.Event(), asyncio.Event()
        async def execute(task, ctx):
            permits.register(task.task_id, ctx)
            ready.set()
            await finish.wait()
        scheduler = InfraScheduler(execute, max_active_episodes=1,
            provider_limits={'navigation': 1}, resource_limits={},
            adapter=AdapterCapabilities('step_driven'))
        scheduler.submit_many([TaskSpec('one', 'group', 'node')])
        runner = asyncio.create_task(scheduler.run())
        await ready.wait()
        source = '''
const abort = new AbortController();
const response = await fetch(process.env.TEST_GATE_BASE + '/permit', {signal: abort.signal,
  headers: {authorization: 'Bearer ' + process.env.TEST_GATE_TOKEN, 'x-infra-task-id': 'one'}});
if (!response.ok) throw Error('permit rejected');
const reader = response.body.getReader();
const first = await reader.read();
if (first.done) throw Error('premature EOF');
process.stdout.write('ready\\n');
await new Promise(resolve => process.stdin.once('data', resolve));
abort.abort(); await reader.cancel().catch(() => {});
process.stdin.destroy();
'''
        process = await asyncio.create_subprocess_exec(shutil.which('node'), '--input-type=module', '-e', source,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            env={**os.environ, 'TEST_GATE_BASE': permits.url, 'TEST_GATE_TOKEN': permits.token})
        try:
            self.assertEqual(await asyncio.wait_for(process.stdout.readline(), 10), b'ready\n')
            self.assertEqual(scheduler.capacity()['providers']['navigation']['active'], 1)
            process.stdin.write(b'finish\n')
            await process.stdin.drain()
            await asyncio.wait_for(process.wait(), 10)
            self.assertEqual(process.returncode, 0, (await process.stderr.read()).decode())
            for _ in range(30):
                if scheduler.capacity()['providers']['navigation']['active'] == 0:
                    break
                await asyncio.sleep(.01)
            self.assertEqual(scheduler.capacity()['providers']['navigation']['active'], 0)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
            finish.set()
            await runner
            await permits.close()


if __name__ == '__main__':
    unittest.main()
