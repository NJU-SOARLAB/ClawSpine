"""Bounded native DSH/adapter processes over the infra queue.

One logical task owns one resident backend, native session and memory directory.
This bridge does not snapshot simulators or replace the actor's model loop. GPU
transactions remain in the adapter, while HTTP admission uses the infra gate.
"""
from __future__ import annotations

import argparse
import asyncio
from dataclasses import asdict
import hashlib
import json
import os
from pathlib import Path
import secrets
import signal
import sys
import time

from .core import AdapterCapabilities, InfraScheduler, TaskSpec
from .gpu_binding import allocated_devices
from tools.self_evolution.worker import Execution, _atomic_json, failure, run_batch


async def drain_call(call):
    """Wait for a blocking process operation even if its caller is cancelled."""
    task = asyncio.create_task(asyncio.to_thread(call))
    cancelled = False
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            cancelled = True
    result = task.result()
    if cancelled:
        raise asyncio.CancelledError()
    return result


class ProviderPermits:
    """Local HTTP streaming leases; the caller holds its socket during HTTP work."""
    def __init__(self):
        self.token = secrets.token_urlsafe(32)
        self.contexts, self.locks, self.connections = {}, {}, {}
        self.server = None
        self.url = None

    async def start(self):
        self.server = await asyncio.start_server(self._request, '127.0.0.1', 0, limit=16384)
        self.url = 'http://127.0.0.1:' + str(self.server.sockets[0].getsockname()[1])
        return self

    def register(self, task_id, context):
        self.contexts[task_id] = context
        self.locks[task_id] = asyncio.Lock()

    async def _request(self, reader, writer):
        task_id = None
        current = asyncio.current_task()
        try:
            raw = await asyncio.wait_for(reader.readuntil(b'\r\n\r\n'), 10)
            lines = raw.decode('latin1').split('\r\n')
            headers = dict(line.split(':', 1) for line in lines[1:] if ':' in line)
            headers = {key.strip().lower(): value.strip() for key, value in headers.items()}
            if (lines[0] != 'GET /permit HTTP/1.1'
                    or not secrets.compare_digest(headers.get('authorization', ''), 'Bearer ' + self.token)):
                writer.write(b'HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n')
                await writer.drain()
                return
            task_id = headers.get('x-infra-task-id')
            context = self.contexts.get(task_id)
            if context is None:
                writer.write(b'HTTP/1.1 410 Gone\r\nContent-Length: 0\r\n\r\n')
                await writer.drain()
                return
            self.connections.setdefault(task_id, set()).add(current)
            # The native actor can create subagents; one episode's requests queue
            # here rather than reenter its non-reentrant ExecutionContext gate.
            async with self.locks[task_id]:
                async with context.provider('navigation'):
                    writer.write(b'HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n'
                                 b'Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n6\r\nready\n\r\n')
                    await writer.drain()
                    await reader.read()  # Client abort/EOF acknowledges HTTP completion.
        except (asyncio.IncompleteReadError, asyncio.LimitOverrunError, ConnectionError, asyncio.TimeoutError):
            pass
        finally:
            if task_id in self.connections:
                self.connections[task_id].discard(current)
            writer.close()
            try:
                await writer.wait_closed()
            except (ConnectionError, asyncio.CancelledError):
                pass

    async def revoke(self, task_id):
        self.contexts.pop(task_id, None)
        pending = list(self.connections.pop(task_id, set()))
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        self.locks.pop(task_id, None)

    async def close(self):
        for task_id in list(self.contexts):
            await self.revoke(task_id)
        if self.server:
            self.server.close()
            await self.server.wait_closed()


def _positive(value, name):
    if type(value) is not int or value < 1:
        raise ValueError(name + ' must be a positive integer')
    return value


def _live_group(identity):
    """Read Linux process facts; zombies have already released physical handles."""
    pgid = identity.get('pgid') or identity.get('pid')
    if not pgid:
        return False
    for entry in Path('/proc').iterdir():
        if not entry.name.isdigit():
            continue
        try:
            fields = (entry / 'stat').read_text().rsplit(')', 1)[1].split()
            if int(fields[2]) == pgid and fields[0] not in ('Z', 'X'):
                return True
        except (OSError, ValueError, IndexError):
            pass
    return False


class NativeBridge:
    def __init__(self, spec, workdir, *, devices=None, deadline_epoch=None):
        self.spec = json.loads(json.dumps(spec))
        self.root = Path(workdir).resolve()
        self.root.mkdir(parents=True, exist_ok=True)
        self.infra = dict(spec.get('infra') or {})
        self.deadline = deadline_epoch
        self.devices = devices if devices is not None else allocated_devices()
        if not self.devices:
            raise ValueError('native bridge requires allocated devices')
        per_gpu = _positive(self.infra.get('episodes_per_gpu', 2), 'episodes_per_gpu')
        requested = _positive(self.infra.get('max_active_episodes', len(self.devices) * per_gpu), 'max_active_episodes')
        self.limit = min(requested, len(self.devices) * per_gpu)
        actor_base = _positive(self.infra.get('actor_uid_base', 61001), 'actor_uid_base')
        self.lanes = asyncio.Queue()
        self.all_lanes = []
        # Round-robin devices before adding a second resident on any device.
        for lane in range(self.limit):
            value = {'id': lane, 'actor_uid': actor_base + lane,
                     'device': self.devices[lane % len(self.devices)]}
            self.all_lanes.append(value)
            self.lanes.put_nowait(value)
        self.permits = ProviderPermits()
        self.executions, self.claims, self.rows = {}, {}, {}
        self.sequence = 0
        self.scheduler = InfraScheduler(self.execute, cleanup=self.cleanup,
            max_active_episodes=self.limit,
            provider_limits={'navigation': _positive(self.infra.get('provider_limit', 8), 'provider_limit')},
            resource_limits={}, adapter=AdapterCapabilities('step_driven', compute_slicing=False))
        self.tasks = self._tasks()
        self.scheduler.submit_many(self.tasks)

    def _tasks(self):
        result = []
        for index, original in enumerate(self.spec.get('tasks', [])):
            unit = dict(original)
            overrides = unit.pop('native_config', {})
            if not isinstance(overrides, dict):
                raise ValueError('native_config must be an object')
            config = {**self.spec.get('config', {}), **overrides}
            for key in ('workdir', 'actor_uid', 'deadline_epoch'):
                config.pop(key, None)  # Assigned from the current lane and campaign.
            task_id = str(unit.get('id') or unit.get('episode_id') or f'episode-{index}')
            group = str(unit.pop('group_id', None) or config.get('candidate_id') or 'native')
            payload = {'unit': unit, 'config': config, 'index': index}
            frozen = json.dumps(payload, sort_keys=True, separators=(',', ':'))
            idem = 'native:' + hashlib.sha256(frozen.encode()).hexdigest()
            result.append(TaskSpec(task_id, group, idem, payload=payload,
                                   metadata={'adapter': self.spec['adapter']}))
        return result

    async def execute(self, task, ctx):
        if self.deadline is not None and time.time() >= self.deadline:
            raise RuntimeError('DEADLINE_EXCEEDED')
        lane = await self.lanes.get()
        self.claims[task.task_id] = lane
        self.permits.register(task.task_id, ctx)
        directory = self.root / 'infra-episodes' / str(task.payload['index'])
        directory.mkdir(parents=True, exist_ok=False)
        child = {'adapter': self.spec['adapter'], 'tasks': [task.payload['unit']],
                 'config': {**task.payload['config'], 'workdir': str(directory / 'native'),
                            'actor_uid': lane['actor_uid']},
                 '_infra_lane': {'task_id': task.task_id, 'device': lane['device'],
                    'allocated_uuids': [device['uuid'] for device in self.devices],
                    'provider_gate_url': self.permits.url}}
        if self.deadline is not None:
            child['config']['deadline_epoch'] = self.deadline
        path = directory / 'batch.json'
        _atomic_json(path, child)
        timeout = self.infra.get('episode_timeout_seconds', task.payload['config'].get('timeout_seconds', 900))
        execution = Execution({'argv': [sys.executable, '-m', 'tools.rsi_infra.native_bridge',
                                       '_child', str(path), str(directory / 'native')],
            'cwd': str(Path(__file__).resolve().parents[2]), 'timeout_seconds': timeout,
            'cleanup_grace_seconds': 10, 'require_result': True}, directory / 'process', self.deadline)
        self.executions[task.task_id] = execution
        ctx.emit('native_process_start', lane=lane['id'], gpu_uuid=lane['device']['uuid'],
                 actor_uid=lane['actor_uid'], directory=str(directory))
        await drain_call(execution.start)
        _atomic_json(directory / 'process-identity.json', execution.identity)
        self.persist()
        result = None
        while result is None:
            result = await drain_call(execution.poll)
            if result is None:
                await asyncio.sleep(.1)
        # Preserve the native batch's factual evaluations, including algorithm
        # failures. Scheduler success means transport completed, not navigation.
        self.rows[task.task_id] = self._row(task, result)
        self.persist()
        return self.rows[task.task_id]

    def _row(self, task, result):
        episodes = result.get('episodes', [])
        native = episodes[0] if len(episodes) == 1 else result
        return {**native, 'task_id': task.task_id, 'infra_group_id': task.group_id,
                'infra_process': result.get('process'), 'infra_release': result.get('release'),
                'infra_lane': self.claims.get(task.task_id)}

    async def cleanup(self, task, ctx):
        execution = self.executions.get(task.task_id)
        # Fence future upstream requests, then stop the actor/backend and drain.
        await self.permits.revoke(task.task_id)
        if execution is not None:
            result = await drain_call(lambda: execution.cancel('infra task stopped'))
            if task.task_id not in self.rows:
                self.rows[task.task_id] = self._row(task, result)
            directory = self.root / 'infra-episodes' / str(task.payload['index'])
            identities = [execution.identity]
            for record in directory.rglob('*execution.json'):
                try:
                    value = json.loads(record.read_text())
                    identity = value.get('process') or {}
                    if identity.get('pgid'):
                        identities.append(identity)
                except (OSError, ValueError):
                    pass
            until = time.monotonic() + 12
            while any(_live_group(identity) for identity in identities) and time.monotonic() < until:
                await asyncio.sleep(.05)
            released = bool(result.get('release', {}).get('process_group_released')) and not any(
                _live_group(identity) for identity in identities)
            self.rows[task.task_id]['infra_release_confirmed'] = released
            self.persist()
            if not released:
                raise RuntimeError('NATIVE_PROCESS_RELEASE_UNCONFIRMED')
        lane = self.claims.pop(task.task_id, None)
        if lane is not None:
            self.lanes.put_nowait(lane)
        ctx.emit('native_process_released', lane=lane['id'] if lane else None)

    def persist(self, *, final=False):
        results = {row.task_id: row for row in self.scheduler.results()}
        rows = []
        for task in self.tasks:
            row = self.rows.get(task.task_id)
            state = results.get(task.task_id)
            if row is None and state is not None:
                row = {'task_id': task.task_id, 'outcome': 'infra_error', 'evaluations': [], 'usage': [],
                       'failure': failure('INFRA_' + state.status.upper(),
                                          str(state.error or 'Work cancelled before native admission')),
                       'infra_release_confirmed': state.metrics.get('cleanup_state') == 'not_started'}
            if row is not None:
                rows.append({**row, **({'infra_status': state.status, 'infra_metrics': state.metrics} if state else {})})
        complete = final and len(rows) == len(self.tasks) and all(row.get('infra_release_confirmed') for row in rows)
        first = next((row.get('failure') for row in rows if row.get('failure')), None)
        if not complete:
            outcome = 'infra_error'
            issue = failure('INFRA_BATCH_INCOMPLETE' if final else 'BATCH_IN_PROGRESS',
                            'Native infra batch incomplete' if final else 'Native infra batch running')
        else:
            outcomes = {row['outcome'] for row in rows}
            outcome = ('infra_error' if 'infra_error' in outcomes else 'external_blocked' if 'external_blocked' in outcomes
                       else 'task_failure' if 'task_failure' in outcomes or first else 'completed')
            issue = first
        worker_rows = []
        for lane in self.all_lanes:
            task_id = next((key for key, claim in self.claims.items() if claim['id'] == lane['id']), None)
            execution = self.executions.get(task_id)
            quarantined = task_id in self.scheduler.capacity()['quarantined_episodes']
            state = ('quarantined' if quarantined else 'idle' if task_id is None
                     else 'cleanup' if execution is not None and execution.result is not None else 'running')
            worker_rows.append({'id': lane['id'], 'gpu_uuid': lane['device']['uuid'],
                                'actor_uid': lane['actor_uid'], 'task_id': task_id, 'state': state})
        value = {'outcome': outcome, 'failure': issue, 'first_error': first,
                 'evaluations': [item for row in rows for item in row.get('evaluations', [])],
                 'usage': [item for row in rows for item in row.get('usage', [])],
                 'episodes': rows, 'artifacts': {'infra_events': str(self.root / 'infra-events.jsonl')},
                 'release': {'adapter_closed': complete, 'native_processes_released': complete},
                 'infra': {**self.scheduler.capacity(), 'allocated_devices': self.devices,
                           'workers': worker_rows,
                           'requested_active_episodes': self.infra.get('max_active_episodes'),
                           'provider_scope': 'this_allocation; one HTTP request per native episode',
                           'backend_mode': 'independent_resident_native_processes',
                           'gpu_compute_gate': 'adapter_owned_short_transactions'}}
        smoke = [row['smoke_evidence'] for row in rows if 'smoke_evidence' in row]
        if smoke:
            value['smoke_evidence'] = smoke
        _atomic_json(self.root / 'batch-result.json', value)
        if os.environ.get('SELF_EVOLUTION_RESULT_FILE'):
            _atomic_json(Path(os.environ['SELF_EVOLUTION_RESULT_FILE']), value)
        events = self.scheduler.events(self.sequence)
        if events:
            with (self.root / 'infra-events.jsonl').open('a') as stream:
                for event in events:
                    stream.write(json.dumps(asdict(event)) + '\n')
            self.sequence = events[-1].sequence
        return value

    async def run(self):
        await self.permits.start()
        name = 'RSI_INFRA_PROVIDER_GATE_TOKEN'
        previous = os.environ.get(name)
        os.environ[name] = self.permits.token
        running = asyncio.create_task(self.scheduler.run())
        try:
            while not running.done():
                if self.deadline is not None and time.time() >= self.deadline:
                    for task in self.tasks:
                        await self.scheduler.cancel(task.task_id)
                self.persist()
                await asyncio.wait({running}, timeout=.2)
            await running
        except asyncio.CancelledError:
            running.cancel()
            await asyncio.gather(running, return_exceptions=True)
        finally:
            await self.permits.close()
            if previous is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = previous
        return self.persist(final=True)


def child_main(path, directory):
    spec = json.loads(Path(path).read_text())
    lane = spec.pop('_infra_lane')
    device = lane['device']
    os.environ.update(NAVIGATION_GPU_UUID=device['uuid'], NAVIGATION_GPU_INDEX=str(device['index']),
        NAVIGATION_ALLOCATED_GPU_UUIDS=','.join(lane['allocated_uuids']),
        NAVIGATION_RENDERER_CONCURRENCY='unrestricted', RSI_INFRA_TASK_ID=lane['task_id'],
        RSI_INFRA_PROVIDER_GATE_URL=lane['provider_gate_url'])
    os.environ.pop('NAVIGATION_REQUIRE_SINGLE_GPU', None)
    # SIGTERM must unwind NativeAdapter._command and close its nested groups.
    def stop(_signum, _frame):
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        raise KeyboardInterrupt('native infra stop')
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    result = run_batch(spec, directory, spec['config'].get('deadline_epoch'))
    return 0 if result['outcome'] in ('completed', 'task_failure', 'external_blocked') else 1


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('batch', '_child'))
    parser.add_argument('spec')
    parser.add_argument('workdir')
    parser.add_argument('--deadline-epoch', type=float)
    args = parser.parse_args(argv)
    if args.mode == '_child':
        return child_main(args.spec, args.workdir)
    async def run():
        bridge = NativeBridge(json.loads(Path(args.spec).read_text()), args.workdir,
                              deadline_epoch=args.deadline_epoch)
        current = asyncio.current_task()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(sig, current.cancel)
        try:
            return await bridge.run()
        finally:
            for sig in (signal.SIGTERM, signal.SIGINT):
                loop.remove_signal_handler(sig)
    result = asyncio.run(run())
    return 0 if result['outcome'] in ('completed', 'task_failure', 'external_blocked') else 1


if __name__ == '__main__':
    raise SystemExit(main())
