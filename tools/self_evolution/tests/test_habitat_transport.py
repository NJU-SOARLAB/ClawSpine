"""Exercise publication verification with real tar extraction, without SSH/GPU."""
import json
import multiprocessing
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from tools.self_evolution.habitat_transport import _host_transfer, parse_args, publish, remote, verify_publication


def _slot_worker(directory, begin, ready, active, peak, mutex):
    from tools.self_evolution import habitat_transport as transport
    transport._ssh_state_dir = lambda: Path(directory)
    ready.put(os.getpid());begin.wait()
    with transport._host_transfer('shared-alias', wait_seconds=3):
        with mutex:
            active.value += 1
            peak.value = max(peak.value, active.value)
        time.sleep(.15)
        with mutex:active.value -= 1


def _hold_all_slots(directory, ready):
    from contextlib import ExitStack
    from tools.self_evolution import habitat_transport as transport
    transport._ssh_state_dir = lambda: Path(directory)
    with ExitStack() as stack:
        for _ in range(4):stack.enter_context(transport._host_transfer('shared-alias', wait_seconds=2))
        ready.set()
        time.sleep(30)


class MultiplexTests(unittest.TestCase):
    def test_ssh_uses_private_alias_socket_and_keeps_payload_out_of_argv(self):
        with tempfile.TemporaryDirectory() as tmp, patch('tools.self_evolution.habitat_transport._ssh_state_dir', return_value=Path(tmp)), \
             patch('tools.self_evolution.habitat_transport.subprocess.run', return_value=SimpleNamespace(returncode=0,stdout=b'ok',stderr=b'')) as called:
            self.assertEqual(remote('fixture-alias', 'print("ordinary code")', payload=b'private-payload'), b'ok')
            argv=called.call_args.args[0]
            self.assertIn('ControlMaster=auto',argv)
            self.assertIn('ControlPersist=60',argv)
            control=next(item.split('=',1)[1] for item in argv if item.startswith('ControlPath='))
            self.assertTrue(Path(control).is_relative_to(Path(tmp)))
            self.assertLess(len(control.encode()),100)
            self.assertNotIn('private-payload',' '.join(argv))
            self.assertEqual(called.call_args.kwargs['input'],b'private-payload')

    def test_eight_processes_share_four_host_slots(self):
        context=multiprocessing.get_context('fork')
        with tempfile.TemporaryDirectory() as tmp:
            begin=context.Event();ready=context.Queue();active=context.Value('i',0);peak=context.Value('i',0);mutex=context.Lock()
            processes=[context.Process(target=_slot_worker,args=(tmp,begin,ready,active,peak,mutex)) for _ in range(8)]
            try:
                for process in processes:process.start()
                for _ in processes:ready.get(timeout=5)
                begin.set()
                for process in processes:process.join(5);self.assertEqual(process.exitcode,0)
                self.assertEqual(peak.value,4)
                self.assertEqual(active.value,0)
            finally:
                for process in processes:
                    if process.is_alive():process.terminate();process.join(2)
                ready.close()

    def test_wait_is_bounded_and_process_exit_releases_locks(self):
        context=multiprocessing.get_context('fork')
        with tempfile.TemporaryDirectory() as tmp, patch('tools.self_evolution.habitat_transport._ssh_state_dir', return_value=Path(tmp)):
            ready=context.Event();process=context.Process(target=_hold_all_slots,args=(tmp,ready));process.start()
            try:
                self.assertTrue(ready.wait(5))
                with self.assertRaises(TimeoutError):
                    with _host_transfer('shared-alias',wait_seconds=.1):self.fail('fifth slot must wait')
                process.terminate();process.join(2)
                with _host_transfer('shared-alias',wait_seconds=.2):pass
            finally:
                if process.is_alive():process.terminate();process.join(2)


class TransportReconnectTests(unittest.TestCase):
    def result(self, code=255, output=b'', error=b'kex_exchange_identification: Connection closed by remote host\n'):
        return SimpleNamespace(returncode=code, stdout=output, stderr=error)

    def test_pre_auth_close_reconnects_same_command_and_preserves_first_failure(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict('os.environ', {
                'SELF_EVOLUTION_RESULT_FILE': str(Path(tmp) / 'result.json')}):
            with (patch('tools.self_evolution.habitat_transport.subprocess.run', side_effect=[
                    self.result(), self.result(0, b'file bytes', b'')]) as called,
                 patch('tools.self_evolution.habitat_transport.time.sleep')):
                self.assertEqual(remote('fixture-host', 'print("fixture")', payload=b'private-payload'), b'file bytes')
            self.assertEqual(called.call_count, 2)
            self.assertEqual(called.call_args_list[0], called.call_args_list[1])
            records = [json.loads(row) for row in (Path(tmp) / 'transport-attempts.jsonl').read_text().splitlines()]
            self.assertEqual(records[0]['error_code'], 'SSH_HANDSHAKE_CLOSED')
            self.assertTrue(records[0]['retrying'])
            self.assertEqual(records[1]['exitcode'], 0)
            self.assertNotIn('private-payload', json.dumps(records))

    def test_reconnect_is_bounded(self):
        with (patch('tools.self_evolution.habitat_transport.subprocess.run', return_value=self.result()) as called,
              patch('tools.self_evolution.habitat_transport.time.sleep')):
            with self.assertRaisesRegex(RuntimeError, 'kex_exchange_identification'):
                remote('fixture-host', 'print("fixture")')
        self.assertEqual(called.call_count, 3)

    def test_authentication_remote_errors_and_partial_output_are_not_retried(self):
        for result in [self.result(error=b'Permission denied (publickey)'),
                       self.result(code=1, error=b'Traceback: actual remote file missing'),
                       self.result(output=b'partial archive')]:
            with self.subTest(result=result), patch('tools.self_evolution.habitat_transport.subprocess.run', return_value=result) as called:
                with self.assertRaises(RuntimeError):remote('fixture-host', 'print("fixture")')
                self.assertEqual(called.call_count, 1)


class TransportHostTests(unittest.TestCase):
    def test_explicit_cluster_host_is_preserved_in_either_position(self):
        commands = [
            ['publish', '--batch', 'batch.json', '--artifact', 'candidate', '--remote-dir', '/data/nas_ray/test'],
            ['collect', '--remote-output', '/data/nas_ray/test/output', '--result-file', 'result.json'],
        ]
        for command in commands:
            for args in (['--host', 'dev_A800'] + command, command + ['--host', 'dev_A800']):
                with self.subTest(args=args):
                    self.assertEqual(parse_args(args).host, 'dev_A800')
            self.assertEqual(parse_args(command).host, 'dev_H100')


class PublicationIntegrityTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.artifact = root / "source"
        self.artifact.mkdir()
        (self.artifact / "prompt.md").write_text("Call the declared navigation tool.\n")
        index = root / "index.json"
        index.write_text("{}")
        self.batch = root / "batch.json"
        self.batch.write_text(json.dumps({"config": {"runtime_index": str(index)}}))
        self.destination = root / "published"
        self.remote_dir = "/data/nas_ray/transport-test"

        def local_remote(host, code, *, payload=None):
            code = code.replace(repr(self.remote_dir), repr(str(self.destination)))
            return subprocess.run([sys.executable, "-c", code], input=payload,
                                  capture_output=True, check=True).stdout

        mock = patch("tools.self_evolution.habitat_transport.remote", local_remote)
        mock.start()
        self.addCleanup(mock.stop)

    def publish(self):
        return publish(self.batch, self.artifact, self.remote_dir)

    def test_publish_and_idempotent_retry_verify_actual_files(self):
        first = self.publish()
        self.assertEqual(first, self.publish())
        receipt = json.loads((self.destination / "publication.json").read_text())
        self.assertEqual(set(receipt["files"]),
                         {"candidate/prompt.md", "runtime-index.json", "batch.json"})
        self.assertEqual((self.destination / "candidate/prompt.md").read_bytes(),
                         (self.artifact / "prompt.md").read_bytes())

    def test_corrupt_existing_publication_is_rejected_and_preserved(self):
        self.publish()
        target = self.destination / "candidate/prompt.md"
        target.write_bytes(b"")
        with self.assertRaises(subprocess.CalledProcessError) as caught:
            self.publish()
        self.assertIn(b"publication file integrity mismatch: candidate/prompt.md",
                      caught.exception.stderr)
        self.assertEqual(target.read_bytes(), b"")

    def test_consumer_reads_actual_published_bytes(self):
        self.publish()
        receipt = verify_publication(self.destination)
        prompt = next(row for row in receipt['files'] if row['path'] == 'candidate/prompt.md')
        self.assertEqual(prompt['bytes'], len((self.artifact / 'prompt.md').read_bytes()))
        (self.destination / 'candidate/prompt.md').write_bytes(b'')
        with self.assertRaisesRegex(ValueError, 'publication file integrity mismatch'):
            verify_publication(self.destination)

    def test_missing_file_is_rejected(self):
        self.publish()
        (self.destination / "runtime-index.json").unlink()
        with self.assertRaises(subprocess.CalledProcessError):
            self.publish()

    def test_same_content_symlink_is_rejected(self):
        self.publish()
        target = self.destination / "candidate/prompt.md"
        target.unlink()
        target.symlink_to(self.artifact / "prompt.md")
        with self.assertRaises(subprocess.CalledProcessError) as caught:
            self.publish()
        self.assertIn(b"publication contains symlink", caught.exception.stderr)


if __name__ == "__main__":
    unittest.main()
