"""Local fake native driver verifies transport; it is not navigation evidence."""
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest
from urllib.error import URLError
from urllib.request import urlopen

from tools.self_evolution.native_adapter import NativeAdapter
from tools.self_evolution.worker import run_batch


DRIVER = r'''
import json, os, sys
from pathlib import Path
mode, log = sys.argv[1:3]
result = {"outcome": "completed"}
with open(log, "a") as f:
    f.write(mode + "\n")
if mode == "prepare":
    result["artifacts"] = {"endpoint": "ws://127.0.0.1:19090"}
elif mode in {"run", "run_http", "mismatch", "actor_forgery", "bad_json", "exit_only"}:
    unit = json.loads(Path(sys.argv[3]).read_text())
    binding = {k: unit[k] for k in ("candidate_id", "artifact", "model", "split", "episode_id")}
    if mode == "mismatch":
        binding["model"] = "wrong-model"
    result.update(binding=binding, artifacts={"observed_instruction": unit["instruction"], "endpoint": unit["endpoint"]},
                  usage=[{"provider":"fake", "model":unit["model"], "input_tokens":3, "output_tokens":2}])
    if mode == "run_http":
        from urllib.request import urlopen
        with urlopen(unit["endpoint"], timeout=2) as response:
            result["artifacts"]["service"] = json.load(response)
    if mode == "actor_forgery":
        result["evaluations"] = [{"valid":True,"success":True}]
    if mode == "bad_json":
        Path(os.environ["SELF_EVOLUTION_RESULT_FILE"]).write_text("broken-json")
        sys.exit(0)
    if mode == "exit_only":
        sys.exit(0)
elif mode in {"evaluate", "wrong_eval", "no_eval"}:
    unit = json.loads(Path(sys.argv[3]).read_text())
    native = json.loads(Path(sys.argv[4]).read_text())
    result["evaluations"] = [{"episode_id":unit["episode_id"], "model":unit["model"], "split":unit["split"], "valid":True, "success":unit["episode_id"] != "fail"}]
    if mode == "wrong_eval":
        result["evaluations"][0]["episode_id"] = "another-episode"
    if mode == "no_eval":
        result["evaluations"] = []
elif mode == "close_failure":
    result = {"outcome":"infra_error", "failure":{"code":"SERVICE_CLOSE", "message":"failed to release service"}}
Path(os.environ["SELF_EVOLUTION_RESULT_FILE"]).write_text(json.dumps(result))
'''

SERVICE = r'''
from http.server import BaseHTTPRequestHandler, HTTPServer
import json, os, sys, time
from pathlib import Path
ready, calls, mode = sys.argv[1:]
with open(calls, "a") as f:
    f.write("serve\n")
if mode == "no_ready":
    time.sleep(60)
class Handler(BaseHTTPRequestHandler):
    count = 0
    def do_GET(self):
        Handler.count += 1
        body = json.dumps({"pid":os.getpid(), "calls":Handler.count}).encode()
        self.send_response(200); self.end_headers(); self.wfile.write(body)
    def log_message(self, *args):
        pass
server = HTTPServer(("127.0.0.1", 0), Handler)
Path(ready).write_text(json.dumps({"endpoint":f"http://127.0.0.1:{server.server_port}"}))
server.serve_forever()
'''


class NativeAdapterTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.source = self.root / "source"
        self.source.mkdir()
        self.driver = self.root / "fake_native.py"
        self.driver.write_text(DRIVER)
        self.service = self.root / "fake_service.py"
        self.service.write_text(SERVICE)
        self.log = self.root / "calls.txt"
        self.config = {
            "workdir": str(self.root / "batch"), "candidate_id": "seed", "artifact": str(self.source),
            "model": "qwen3.8-flash", "split": "dev", "timeout_seconds": 3,
            "prepare_argv": self.argv("prepare"), "close_argv": self.argv("close"),
            "run_argv": self.argv("run", "{unit_file}"),
            "evaluate_argv": self.argv("evaluate", "{unit_file}", "{native_result_file}"),
        }

    def tearDown(self):
        self.tmp.cleanup()

    def argv(self, mode, *args):
        return [sys.executable, str(self.driver), mode, str(self.log), *args]

    def test_one_preparation_two_native_sessions_and_one_release(self):
        result = run_batch({"adapter": "tools.self_evolution.native_adapter:factory", "config": self.config,
                            "tasks": [{"episode_id":"pass", "instruction":"Go to the kitchen.", "private_goal":"do not forward"},
                                      {"episode_id":"fail", "instruction":"Find the sofa."}]}, self.root / "batch")
        self.assertEqual(result["outcome"], "completed")
        self.assertEqual(self.log.read_text().splitlines(), ["prepare", "run", "evaluate", "run", "evaluate", "close"])
        self.assertEqual([r["success"] for r in result["evaluations"]], [True, False])
        self.assertEqual(sum(r["input_tokens"] for r in result["usage"]), 6)
        paths = [Path(row["episode_dir"]) for row in result["episodes"]]
        self.assertNotEqual(paths[0], paths[1])
        for path in paths:
            public = json.loads((path / "unit.json").read_text())
            self.assertNotIn("private_goal", public)
            self.assertEqual(public["endpoint"], "ws://127.0.0.1:19090")
            self.assertEqual(public["artifact"], str(self.source))
            self.assertEqual(public["directories"]["session"], str(path / "session"))
        self.assertTrue(result["release"]["adapter_closed"])

    def test_actor_cannot_award_own_score(self):
        self.config["run_argv"] = self.argv("actor_forgery", "{unit_file}")
        adapter = NativeAdapter(self.config)
        adapter.prepare()
        row = adapter.run({"episode_id":"fail", "instruction":"Find a sofa."}, self.root / "episode")
        self.assertFalse(row["evaluations"][0]["success"])
        adapter.close()

    def test_mismatched_native_identity_has_no_scored_row(self):
        self.config["run_argv"] = self.argv("mismatch", "{unit_file}")
        adapter = NativeAdapter(self.config)
        adapter.prepare()
        row = adapter.run({"episode_id":"pass", "instruction":"Go to a chair."}, self.root / "episode")
        self.assertEqual(row["failure"]["code"], "NATIVE_BINDING_MISMATCH")
        self.assertEqual(row["evaluations"], [])
        self.assertNotIn("evaluate", self.log.read_text().splitlines())
        adapter.close()

    def test_missing_or_bad_actor_result_is_not_successful_exit(self):
        for mode in ("bad_json", "exit_only"):
            with self.subTest(mode=mode):
                config = {**self.config, "workdir": str(self.root / mode),
                          "run_argv": self.argv(mode, "{unit_file}")}
                adapter = NativeAdapter(config)
                adapter.prepare()
                row = adapter.run({"episode_id":"pass", "instruction":"Navigate."}, self.root / (mode + "-episode"))
                self.assertEqual(row["outcome"], "infra_error")
                self.assertEqual(row["evaluations"], [])
                adapter.close()

    def test_bad_outer_evaluator_cannot_supply_valid_score(self):
        for mode in ("wrong_eval", "no_eval"):
            with self.subTest(mode=mode):
                config = {**self.config, "workdir": str(self.root / mode),
                          "evaluate_argv": self.argv(mode, "{unit_file}", "{native_result_file}")}
                adapter = NativeAdapter(config)
                adapter.prepare()
                row = adapter.run({"episode_id":"pass", "instruction":"Navigate."}, self.root / (mode + "-episode"))
                self.assertEqual(row["failure"]["code"], "INVALID_NATIVE_EVALUATION")
                self.assertEqual(row["evaluations"], [])
                adapter.close()

    def test_close_failure_is_batch_infrastructure_failure(self):
        self.config["close_argv"] = self.argv("close_failure")
        result = run_batch({"adapter":"tools.self_evolution.native_adapter:factory", "config":self.config,
                            "tasks":[{"episode_id":"pass", "instruction":"Navigate."}]}, self.root / "batch")
        self.assertEqual(result["outcome"], "infra_error")
        self.assertEqual(result["failure"]["code"], "ADAPTER_CLOSE")
        self.assertFalse(result["release"]["adapter_closed"])
        self.assertTrue(result["evaluations"][0]["valid"])

    def test_close_runs_even_after_experiment_deadline(self):
        adapter = NativeAdapter(self.config)
        adapter.prepare()
        adapter.config["deadline_epoch"] = time.time() - 1
        receipt = adapter.close()
        self.assertEqual(receipt["result"]["outcome"], "completed")
        self.assertEqual(self.log.read_text().splitlines(), ["prepare", "close"])

    def test_partial_prepare_failure_still_closes_service(self):
        self.config["prepare_argv"] = self.argv("close_failure")
        result = run_batch({"adapter":"tools.self_evolution.native_adapter:factory", "config":self.config,
                            "tasks":[{"episode_id":"pass", "instruction":"Navigate."}]}, self.root / "batch")
        self.assertEqual(result["outcome"], "infra_error")
        self.assertEqual(result["failure"]["code"], "ADAPTER_PREPARE")
        self.assertEqual(self.log.read_text().splitlines(), ["close_failure", "close"])
        self.assertEqual(result["evaluations"], [])

    def test_prepare_and_close_are_once_and_lifecycle_is_explicit(self):
        adapter = NativeAdapter(self.config)
        with self.assertRaisesRegex(RuntimeError, "prepared"):
            adapter.run({"episode_id":"x", "instruction":"Go."}, self.root / "x")
        adapter.prepare(); adapter.prepare()
        adapter.close(); adapter.close()
        self.assertEqual(self.log.read_text().splitlines(), ["prepare", "close"])
        with self.assertRaisesRegex(RuntimeError, "prepared"):
            adapter.run({"episode_id":"x", "instruction":"Go."}, self.root / "x")

    def test_prepare_requires_corresponding_close_command(self):
        del self.config["close_argv"]
        with self.assertRaisesRegex(ValueError, "configured together"):
            NativeAdapter(self.config)

    def service_config(self, mode="ready"):
        config = {**self.config,
                  "serve_argv": [sys.executable, str(self.service), "{ready_file}", str(self.log), mode],
                  "run_argv": self.argv("run_http", "{unit_file}"),
                  "serve_timeout_seconds": 15, "ready_timeout_seconds": 2}
        del config["prepare_argv"]
        del config["close_argv"]
        return config

    def test_owned_cpu_http_service_is_reused_for_two_episodes_then_released(self):
        result = run_batch({"adapter":"tools.self_evolution.native_adapter:factory", "config":self.service_config(),
                            "tasks":[{"episode_id":"pass", "instruction":"Go to the kitchen."},
                                     {"episode_id":"fail", "instruction":"Find a sofa."}]}, self.root / "batch")
        self.assertEqual(result["outcome"], "completed")
        self.assertEqual(self.log.read_text().splitlines(), ["serve", "run_http", "evaluate", "run_http", "evaluate"])
        native = [json.loads(Path(e["artifacts"]["native_result"]).read_text()) for e in result["episodes"]]
        self.assertEqual([n["artifacts"]["service"]["calls"] for n in native], [1, 2])
        self.assertEqual(native[0]["artifacts"]["service"]["pid"], native[1]["artifacts"]["service"]["pid"])
        endpoint = result["release"]["adapter_receipt"]["endpoint"]
        with self.assertRaises((URLError, ConnectionError, TimeoutError)):
            urlopen(endpoint, timeout=.2)
        release = result["release"]["adapter_receipt"]["owned_service"]["release"]
        self.assertTrue(release["process_group_released"])

    def test_owned_service_readiness_timeout_still_releases_process(self):
        config = self.service_config("no_ready")
        config["ready_timeout_seconds"] = .1
        result = run_batch({"adapter":"tools.self_evolution.native_adapter:factory", "config":config,
                            "tasks":[{"episode_id":"pass", "instruction":"Navigate."}]}, self.root / "batch")
        self.assertEqual(result["outcome"], "infra_error")
        self.assertIn("readiness timed out", result["failure"]["message"])
        self.assertEqual(self.log.read_text().splitlines(), ["serve"])
        owned = result["release"]["adapter_receipt"]["owned_service"]
        self.assertTrue(owned["release"]["process_group_released"])
        with self.assertRaises(ProcessLookupError):
            os.kill(owned["process"]["pid"], 0)

    def test_serve_and_prepare_are_mutually_exclusive(self):
        config = self.service_config()
        config["prepare_argv"] = self.argv("prepare")
        with self.assertRaisesRegex(ValueError, "alternative"):
            NativeAdapter(config)


if __name__ == "__main__":
    unittest.main()
