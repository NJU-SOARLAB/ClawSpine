"""Portable tests for real admission/cancellation/privacy boundaries."""
import json
from pathlib import Path
import tempfile
import threading
import unittest
import urllib.error
import urllib.request

from backend_protocol import EpisodeController, start_http, validate_action_request
from sim_backend import materialize_planner_configs, select_layout


def request(identifier="one", count=1):
    action = {f"{side}_{part}_joint_state": [0.0] * dim for side in ("left", "right")
              for part, dim in (("arm", 6), ("ee", 1))}
    return {"requestId": identifier, "actions": [action for _ in range(count)]}


class ProtocolTests(unittest.TestCase):
    def ready(self):
        controller = EpisodeController()
        controller.publish({"instruction": "Stack the bowls", "state": {}, "images": []}, 0, 0)
        return controller

    def test_action_requires_complete_finite_robot_target_only(self):
        for mutate in (lambda a: a.update(object_position=[1, 2, 3]),
                       lambda a: a.pop("left_arm_joint_state"),
                       lambda a: a["right_arm_joint_state"].__setitem__(0, float("nan")),
                       lambda a: a["left_ee_joint_state"].__setitem__(0, 2.0)):
            payload = request()
            mutate(payload["actions"][0])
            with self.assertRaises(ValueError):
                validate_action_request(payload)

    def test_retries_never_replay_motion(self):
        controller = self.ready()
        first = controller.submit(request())
        self.assertIs(first, controller.submit(request()))
        self.assertIs(first, controller.next_job())
        controller.complete(first, status="completed", executed=1, simulated_seconds=0.04)
        self.assertIs(first, controller.submit(request()))
        self.assertIsNone(controller.next_job(timeout=0))
        different = request()
        different["actions"][0]["left_arm_joint_state"][0] = 0.1
        with self.assertRaises(ValueError):
            controller.submit(different)

    def test_stop_cancels_queue_but_does_not_pretend_active_work_drained(self):
        controller = self.ready()
        active = controller.submit(request("active", 10))
        controller.next_job()
        queued = controller.submit(request("queued"))
        controller.stop("operator-stop")
        self.assertTrue(active.cancel.is_set())
        self.assertTrue(queued.done.is_set())
        self.assertEqual(queued.receipt["executedControlCalls"], 0)
        self.assertFalse(controller.drain(timeout=0))
        self.assertFalse(controller.state()["resourceReleased"])
        with self.assertRaises(RuntimeError):
            controller.resume()
        controller.complete(active, status="cancelled", executed=3, simulated_seconds=0.12)
        self.assertTrue(controller.drain(timeout=0))
        self.assertEqual(active.receipt["executedControlCalls"], 3)
        with self.assertRaises(RuntimeError):
            controller.submit(request("after-stop"))
        controller.resume()
        self.assertFalse(controller.state()["stopped"])

    def test_cancel_before_admission_is_tombstoned_and_does_not_stop_episode(self):
        controller = self.ready()
        cancelled = controller.cancel_request("late")
        self.assertTrue(cancelled.receipt["resourceReleased"])
        late = controller.submit(request("late"))
        self.assertEqual(late.receipt["status"], "cancelled")
        self.assertEqual(late.receipt["executedControlCalls"], 0)
        self.assertIsNone(controller.next_job(timeout=0))
        self.assertFalse(controller.state()["stopped"])
        other = controller.submit(request("other"))
        self.assertIs(other, controller.next_job())

    def test_finished_episode_cannot_resume_or_admit(self):
        controller = self.ready()
        controller.publish({}, 1, 0.04, ended=True)
        with self.assertRaises(RuntimeError):
            controller.resume()
        with self.assertRaises(RuntimeError):
            controller.submit(request())

    def test_evaluator_auth_is_not_accepted_on_actor_and_actor_cannot_read_scores(self):
        controller = self.ready()
        controller.evaluation = {"privatePredicate": "hidden", "taskSuccess": True}
        server = start_http(controller, "127.0.0.1", 0, "actor-key", "evaluator-key")
        base = f"http://127.0.0.1:{server.server_port}"
        def get(path, token):
            req = urllib.request.Request(base + path, headers={"Authorization": "Bearer " + token})
            with urllib.request.urlopen(req, timeout=3) as response:
                return json.load(response)
        try:
            for path in ("/health", "/state", "/observation"):
                public = get(path, "actor-key")
                self.assertNotIn("privatePredicate", json.dumps(public))
                self.assertNotIn("taskSuccess", json.dumps(public))
            with self.assertRaises(urllib.error.HTTPError) as error:
                get("/evaluation", "actor-key")
            self.assertEqual(error.exception.code, 401)
            self.assertTrue(get("/evaluation", "evaluator-key")["taskSuccess"])
            with self.assertRaises(urllib.error.HTTPError):
                get("/observation", "evaluator-key")
        finally:
            server.shutdown()
            server.server_close()

    def test_layout_suffix_uses_upstream_sorted_ordinal(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for folder in ("task/RoboDojo/config", "task/RoboDojo/tasks", "Assets/Eval_Layout/RoboDojo/arx_x5/2"):
                (root / folder).mkdir(parents=True)
            (root / "task/RoboDojo/config/stack_bowls.yml").write_text("")
            (root / "task/RoboDojo/tasks/stack_bowls.py").write_text("")
            for number in (0, 4, 10):
                (root / f"Assets/Eval_Layout/RoboDojo/arx_x5/2/stack_bowls_{number}.json").write_text("{}")
            layout, ordinal = select_layout(root, "stack_bowls", 2, 10)
            self.assertEqual(layout.name, "stack_bowls_10.json")
            self.assertEqual(ordinal, 2)
            with self.assertRaises(ValueError):
                select_layout(root, "stack_bowls", 2, 3)

    def test_planner_templates_expand_privately_without_mutating_pinned_assets(self):
        with tempfile.TemporaryDirectory() as temporary:
            source, output = Path(temporary) / "source", Path(temporary) / "output"
            template = source / "Assets/Robots/x5/curobo_tmp.yml"
            template.parent.mkdir(parents=True)
            output.mkdir()
            original = "asset_root_path: ${ASSETS_PATH}/Assets/Robots/x5\nurdf_path: $ASSETS_PATH/Assets/Robots/x5/X5A.urdf\n"
            template.write_text(original)
            mapping, manifest = materialize_planner_configs(source, output)
            expected = str(template.with_name("curobo.yml").resolve())
            generated = Path(mapping[expected])
            self.assertTrue(generated.is_relative_to(output))
            self.assertNotIn("$ASSETS_PATH", generated.read_text())
            self.assertNotIn("${ASSETS_PATH}", generated.read_text())
            self.assertIn(str(source.resolve()) + "/Assets/Robots/x5", generated.read_text())
            self.assertEqual(template.read_text(), original)
            self.assertFalse(template.with_name("curobo.yml").exists())
            self.assertEqual(len(manifest[0]["templateSha256"]), 64)


if __name__ == "__main__":
    unittest.main()
