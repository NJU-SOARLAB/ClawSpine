"""CPU fixture transport tests; fake receipts/images are never LLM validation."""
import base64
import json
from pathlib import Path
import sys
import tempfile
import unittest

from tools.self_evolution.native_adapter import NativeAdapter


DRIVER = r'''
import base64, json, os, sys
from pathlib import Path
mode, unit_path = sys.argv[1:3]
unit = json.loads(Path(unit_path).read_text())
binding = {key:unit[key] for key in ("candidate_id", "artifact", "model", "split", "episode_id")}
if mode.startswith("native"):
    episode = Path(unit_path).parent
    # Deliberately tiny CPU fixture. It is not a robot sensor capture.
    png = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2ioAAAAASUVORK5CYII=")
    for name in ("before", "after"):
        (episode / (name + ".png")).write_bytes(png)
    result = {"outcome":"completed", "binding":binding,
              "integration_evidence": {
                  "observation":{"before":{"id":"frame-1","path":"before.png"},
                                 "after":{"id":"frame-2","path":"after.png"}},
                  "model":{"id":unit["model"],"session_id":"fixture-only","request_id":"fixture-request",
                           "observed_image_ids":["frame-1","frame-2"],"description":"fixture answer","calls":2},
                  "tools":{"calls":[{"id":"tool-1","name":"observe","status":"ok","secret":"discard"},
                                    {"id":"tool-2","name":"move","status":"ok"}]},
                  "action":{"count":1,"receipt_id":"fixture-motion","status":"executed",
                            "before_observation_id":"frame-1","after_observation_id":"frame-2"},
                  "memory":{"status":"written","receipt_id":"fixture-memory","stored_observation_ids":["frame-1"]},
                  "evaluation":{"status":"actor-forged-success","receipt_id":"forged"},
                  "stop":{"status":"stopped","receipt_id":"fixture-stop"},
                  "private_goal":"never forward","reference_route":[1,2,3]},
              "usage":[{"provider":"fixture","model":unit["model"],"input_tokens":2,"output_tokens":1}]}
    if mode == "native_failure":
        result.update(outcome="infra_error", failure={"code":"SENSOR_READ_FAILED","message":"fixture sensor unavailable"})
        result["integration_evidence"] = {}
    if mode == "native_bad_binding":
        result["binding"]["model"] = "wrong-fixture-model"
    if mode == "native_bad_path":
        result["integration_evidence"]["observation"]["before"]["path"] = sys.argv[3]
    if mode == "native_malformed":
        result["integration_evidence"] = ["malformed"]
elif mode == "evaluate":
    result = {"outcome":"completed", "integration_evidence":{"evaluation":{
        "status":"measurement-returned", "receipt_id":"independent-fixture-receipt",
        "episode_id":unit["episode_id"], "model":unit["model"], "split":unit["split"],
        "success":False, "valid":True, "description":"fixture pose delta read"}},
        "evaluations":[{"episode_id":unit["episode_id"], "model":unit["model"], "split":unit["split"],
                        "valid":True, "success":True}]}
else:
    result = {"outcome":"completed"}
Path(os.environ["SELF_EVOLUTION_RESULT_FILE"]).write_text(json.dumps(result))
'''


class SmokeAdapterTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.artifact = self.root / "source"
        self.artifact.mkdir()
        self.driver = self.root / "fixture-native.py"
        self.driver.write_text(DRIVER)
        self.config = {
            "workdir": str(self.root / "batch"), "artifact": str(self.artifact),
            "candidate_id": "B0-fixture", "model": "qwen3.8-flash", "split": "smoke",
            "integration_smoke": {"enabled": True}, "timeout_seconds": 3,
            "run_argv": self.argv("native"), "evaluate_argv": self.argv("evaluate"),
        }

    def tearDown(self):
        self.temp.cleanup()

    def argv(self, mode, *args):
        return [sys.executable, str(self.driver), mode, "{unit_file}", *args]

    def run_episode(self, config=None):
        adapter = NativeAdapter(config or self.config)
        adapter.prepare()
        try:
            return adapter.run({"episode_id":"smoke-fixture", "instruction":"Observe, take one short step, observe and stop.",
                                "private_goal":"do not export"}, self.root / "episode")
        finally:
            adapter.close()

    def test_smoke_exports_bounded_native_evidence_and_independent_evaluation_without_score(self):
        row = self.run_episode()
        self.assertEqual(row["outcome"], "completed")
        self.assertEqual(row["evaluations"], [])
        public = json.loads((self.root / "episode" / "unit.json").read_text())
        self.assertEqual(public["integration_smoke"], {
            "enabled": True, "max_actions": 2, "max_model_calls": 4, "require_memory": True})
        self.assertNotIn("private_goal", public)
        evidence = row["smoke_evidence"]
        self.assertEqual(evidence, json.loads(Path(row["smoke_bundle_file"]).read_text()))
        self.assertEqual(evidence["binding"]["artifact"], str(self.artifact))
        self.assertEqual(evidence["native_binding"], evidence["binding"])
        self.assertEqual(evidence["model"]["session_id"], "fixture-only")
        for ref in evidence["observation"].values():
            self.assertTrue(ref["available"])
            self.assertTrue(Path(ref["path"]).is_file())
        self.assertEqual(evidence["evaluation"]["receipt_id"], "independent-fixture-receipt")
        self.assertFalse(evidence["evaluation"]["success"])
        self.assertNotIn("verdict", evidence)
        self.assertNotIn("private_goal", json.dumps(evidence))
        self.assertNotIn("reference_route", json.dumps(evidence))
        self.assertNotIn("secret", json.dumps(evidence))
        self.assertNotIn("forged", json.dumps(evidence))

    def test_native_failure_preserves_actual_error_and_missing_observation_for_outer_observer(self):
        self.config["run_argv"] = self.argv("native_failure")
        row = self.run_episode()
        self.assertEqual(row["outcome"], "infra_error")
        self.assertEqual(row["smoke_evidence"]["commands"]["native"]["failure"]["code"], "SENSOR_READ_FAILED")
        self.assertFalse(row["smoke_evidence"]["observation"]["before"]["available"])
        self.assertIsNone(row["smoke_evidence"]["commands"]["evaluate"]["outcome"])
        self.assertEqual(row["smoke_evidence"]["evaluation"], {})

    def test_wrong_native_binding_still_exports_observations_without_running_evaluator(self):
        self.config["run_argv"] = self.argv("native_bad_binding")
        row = self.run_episode()
        self.assertEqual(row["failure"]["code"], "NATIVE_BINDING_MISMATCH")
        evidence = row["smoke_evidence"]
        self.assertNotEqual(evidence["binding"], evidence["native_binding"])
        self.assertIsNone(evidence["commands"]["evaluate"]["outcome"])

    def test_actor_cannot_export_files_outside_episode_even_with_symlink(self):
        external = self.root / "private.png"
        external.write_bytes(base64.b64decode("aGVsbG8="))
        episode = self.root / "episode"
        episode.mkdir()
        (episode / "private-link.png").symlink_to(external)
        self.config["run_argv"] = self.argv("native_bad_path", "private-link.png")
        row = self.run_episode()
        ref = row["smoke_evidence"]["observation"]["before"]
        self.assertFalse(ref["available"])
        self.assertIn("outside", ref["issue"])

    def test_missing_evaluator_evidence_cannot_fall_back_to_actor_assertion(self):
        self.config["evaluate_argv"] = self.argv("empty_evaluation")
        row = self.run_episode()
        self.assertEqual(row["smoke_evidence"]["evaluation"], {})
        self.assertEqual(row["evaluations"], [])

    def test_malformed_evidence_stays_missing_for_external_review(self):
        self.config["run_argv"] = self.argv("native_malformed")
        row = self.run_episode()
        self.assertEqual(row["smoke_evidence"]["model"], {})
        self.assertEqual(row["smoke_evidence"]["tools"]["calls"], [])

    def test_smoke_configuration_is_explicit_and_tiny_limits_are_forwarded(self):
        for change in ({"enabled":False}, {"enabled":True,"max_actions":0},
                       {"enabled":True,"max_model_calls":True}, {"enabled":True,"require_memory":"no"}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                NativeAdapter({**self.config,"integration_smoke":change})
        self.config["integration_smoke"] = {"enabled":True,"max_actions":1,"max_model_calls":2,"require_memory":False}
        row = self.run_episode()
        self.assertEqual(row["smoke_evidence"]["limits"]["max_actions"], 1)
        self.assertFalse(row["smoke_evidence"]["limits"]["require_memory"])


if __name__ == "__main__":
    unittest.main()
