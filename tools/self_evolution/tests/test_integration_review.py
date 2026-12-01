"""Cross-component regression checks using only local synthetic facts."""
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest

from tools.self_evolution.controller import Controller, initialize
from tools.self_evolution.project import publish
from tools.self_evolution.store import utc


class IntegrationReviewTests(unittest.TestCase):
    scope = "room/qwen/condition1"

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / "run"
        self.cfg = {"id":"review-fixture", "deadline":utc(time.time()+120),
                    "limits":{"max_workers":2, "max_gpus":2, "max_gpu_hours":1},
                    "search":{"enabled":False}}
        initialize(self.root, self.cfg)
        self.controller = Controller(self.root)
        self.addCleanup(self.controller.close)
        self.store = self.controller.store
        self.seed = Path(self.tmp.name) / "seed"
        self.seed.mkdir()
        (self.seed / "prompt.md").write_text("Fixture prompt")
        self.store.add_candidate("baseline", self.seed, scope=self.scope)
        self.store.add_candidate("child", self.seed, scope=self.scope, parent_id="baseline")

    def spec(self, **extra):
        return {"argv":[sys.executable,"-c","pass"], "timeout_seconds":2, **extra}

    def claim(self, owner=None, limits=None):
        return self.store.claim(owner or self.controller.owner, limits or self.cfg["limits"], time.time()+60)

    def evaluate(self, candidate, episode, success, split="selection"):
        tid = self.store.enqueue("evaluate", self.spec(model="qwen", split=split, units=[{"episode_id":episode}]),
                                 scope=self.scope, candidate_id=candidate)
        task = self.claim()
        self.assertEqual(task["id"],tid)
        self.store.finish(tid,task["attempt_id"],{"outcome":"completed","evaluations":[{
            "episode_id":episode,"model":"qwen","split":split,"valid":True,"success":success}]})

    def test_stopped_run_cannot_resubmit_after_recovery(self):
        tid = self.store.enqueue("smoke",self.spec(),dedupe_key="once")
        task = self.claim("old-owner")
        directory = self.root / "attempts" / task["attempt_id"]
        directory.mkdir(parents=True)
        (directory / "execution.json").write_text(json.dumps({"outcome":"completed"}))
        self.store.stop("operator")
        self.controller.recover()
        self.controller.recover()
        self.controller.tick()
        self.assertEqual(self.store.task(tid)["attempts"],1)
        self.assertIsNone(self.claim())
        self.assertEqual(self.store.enqueue("smoke",self.spec(),dedupe_key="once"),tid)
        self.assertEqual(self.store.meta("status"),"stopped")


    def test_fixed_selection_delta_only_after_all_pairs_complete(self):
        self.cfg["search"]["scopes"]={self.scope:{"model":"qwen","episodes":[{"episode_id":"dev1"}],
            "selection":{"baseline_id":"baseline","episodes":[{"episode_id":"s1"},{"episode_id":"s2"}]}}}
        self.evaluate("baseline","s1",False)
        self.evaluate("child","s1",True)
        partial=publish(self.store,self.cfg)["comparisons"][0]
        self.assertFalse(partial["complete"])
        self.assertIsNone(partial["delta_sr"])
        self.assertEqual((partial["valid_pairs"],partial["planned_pairs"]),(1,2))
        self.evaluate("baseline","s2",True)
        self.evaluate("child","s2",True)
        complete=publish(self.store,self.cfg)["comparisons"][0]
        self.assertTrue(complete["complete"])
        self.assertEqual(complete["delta_sr"],.5)
        self.assertFalse(complete["promotion"])

    def test_all_unknown_usage_and_cost_remain_null(self):
        tid=self.store.enqueue("analysis",self.spec())
        task=self.claim()
        self.store.finish(tid,task["attempt_id"],{"outcome":"completed","usage":[{"provider":"unknown-provider","model":"unknown-model"}]})
        row=publish(self.store,self.cfg)["usage"][0]
        for field in ("input_tokens","output_tokens","cached_input_tokens","cost_cny"):
            self.assertIsNone(row[field])
        self.assertEqual(row["unknown_requests"],1)
        self.assertEqual(row["unpriced_requests"],1)

    def test_invalid_evaluation_retains_independently_valid_cost(self):
        tid=self.store.enqueue("evaluate",self.spec(model="qwen",split="dev",units=[{"episode_id":"one"}]),
                               candidate_id="baseline",scope=self.scope)
        task=self.claim()
        self.controller._complete(task,{"outcome":"completed","evaluations":[{"episode_id":"wrong","model":"qwen","split":"dev","valid":True,"success":True}],
            "gpu_hours":.01,"usage":[{"provider":"bailian","model":"qwen","input_tokens":10,"output_tokens":3,"cost_cny":.2}]})
        data=publish(self.store,self.cfg)
        self.assertEqual(data["usage"][0]["cost_cny"],.2)
        self.assertEqual(self.store.task(tid)["result"]["gpu_hours"],.01)
        self.assertEqual(self.store.task(tid)["state"],"unavailable")
        self.assertEqual(self.store.evaluations(),[])

    def test_non_object_evaluation_does_not_crash_or_erase_usage(self):
        tid=self.store.enqueue("evaluate",self.spec(model="qwen",split="dev",units=[{"episode_id":"one"}]),
                               candidate_id="baseline",scope=self.scope)
        task=self.claim()
        self.controller._complete(task,{"outcome":"completed","evaluations":["malformed"],
            "usage":[{"provider":"bailian","model":"qwen","input_tokens":7,"output_tokens":2}]})
        self.assertEqual(self.store.task(tid)["state"],"unavailable")
        self.assertEqual(publish(self.store,self.cfg)["usage"][0]["input_tokens"],7)

    def test_uncertain_remote_can_reconcile_after_operator_stop(self):
        tid=self.store.enqueue("smoke",self.spec(kind="mdak",gpus=1,job={"num_gpus":1}))
        task=self.claim()
        directory=self.root/"attempts"/task["attempt_id"]
        directory.mkdir(parents=True)
        (directory/"scheduler.json").write_text(json.dumps({"job_id":1234}))
        self.store.finish(tid,task["attempt_id"],{"outcome":"external_blocked","failure":{"code":"UNKNOWN_REMOTE","message":"Connection lost"},
            "release":{"scheduler_released":False}})
        self.store.stop("operator")
        result=self.store.reconcile(tid,{"outcome":"cancelled","failure":{"code":"STOPPED","message":"Scheduler confirmed"},
            "scheduler":{"job_id":1234,"state":"STOPPED"},"release":{"scheduler_released":True}})
        self.assertTrue(result["result"]["release"]["scheduler_released"])
        self.assertEqual(result["attempts"],1)

    def test_recovery_bad_evaluation_keeps_metering(self):
        tid=self.store.enqueue("evaluate",self.spec(model="qwen",split="dev",units=[{"episode_id":"one"}]),
                               candidate_id="baseline",scope=self.scope)
        task=self.claim("old-owner")
        directory=self.root/"attempts"/task["attempt_id"]
        directory.mkdir(parents=True)
        (directory/"execution.json").write_text(json.dumps({"outcome":"completed","evaluations":["malformed"],
            "gpu_hours":.015,"usage":[{"provider":"bailian","model":"qwen","input_tokens":17,"output_tokens":3}]}))
        self.controller.recover()
        self.assertEqual(self.store.task(tid)["state"],"unavailable")
        self.assertEqual(self.store.task(tid)["result"]["gpu_hours"],.015)
        self.assertEqual(publish(self.store,self.cfg)["usage"][0]["input_tokens"],17)


if __name__ == "__main__":
    unittest.main()
