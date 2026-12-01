"""Pure entry/ordering tests inside Docker, no Arena/model/simulator imports."""

import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

from run_recorded_baseline import (
    argument_parser, configure_before_make, initial_result, public_arguments, run_baseline, serializable, write_result,
)


class BaselineTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.output = Path(self.temporary.name)
        self.args = argument_parser().parse_args(["--output-dir", str(self.output)])
        self.result = initial_result(self.args)
        self.events = []
        self.cfg = SimpleNamespace(sim=SimpleNamespace(device="cuda:0", dt=0.005), seed=None,
                                   scene=SimpleNamespace(num_envs=20), controller=object(), terminations=object())

    def dependencies(self, metrics=None, wrong_device=False, fail_rollout=False):
        events, output, cfg = self.events, self.output, self.cfg
        test = self

        class Parser:
            def parse_args(self, arguments):
                return SimpleNamespace(device=arguments[arguments.index("--device") + 1],
                                       seed=int(arguments[arguments.index("--seed") + 1]))

        class Policy:
            recorder = SimpleNamespace(remote_attempts=2, remote_completed=2,
                                       report={"physicalDemoAccepted": False, "terminalStateObserved": False})

            @staticmethod
            def add_args_to_parser(parser):
                return parser

            @staticmethod
            def from_args(args):
                test.assertEqual((args.num_envs, args.num_episodes, args.num_steps), (1, 1, None))
                events.append("construct-policy")
                return Policy()

            def shutdown_remote(self, kill_server):
                test.assertFalse(kill_server)
                events.append("close-client")

        def make(name, cfg):
            test.assertEqual((cfg.sim.device, cfg.seed, cfg.scene.num_envs), ("cpu", 42, 1))
            events.append("make-with-explicit-config")
            base = SimpleNamespace(device="cuda:0" if wrong_device else cfg.sim.device,
                                   num_envs=1, cfg=cfg, step_dt=0.02)

            def close():
                saved = json.loads((output / "recorded-baseline.json").read_text())
                if not wrong_device and not fail_rollout:
                    test.assertTrue(saved["metricsReturned"])
                    test.assertEqual(saved["modelRpc"]["completed"], 2)
                    test.assertFalse(saved["physicalDemoAccepted"])
                events.append("close-environment-after-artifact")

            return SimpleNamespace(unwrapped=base, close=close)

        def rollout(env, policy, num_steps, num_episodes):
            test.assertIsNone(num_steps)
            test.assertEqual(num_episodes, 1)
            events.append("official-one-episode")
            if fail_rollout:
                raise TimeoutError("not-printed-secret")
            return {"success_rate": 0.5, "num_episodes": 1} if metrics is None else metrics

        return SimpleNamespace(
            base_parser=Parser, environments_parser=lambda parser: parser,
            builder=lambda args: SimpleNamespace(build_registered=lambda: ("official-env", cfg)),
            policy_class=Policy, make=make, rollout=rollout,
            set_seed=lambda seed, env: events.append("official-rng-seed-not-reset"))

    def test_config_applied_before_make_and_metrics_saved_before_close(self):
        run_baseline(self.args, self.output, self.result, self.dependencies())
        self.assertEqual(self.events, ["make-with-explicit-config", "official-rng-seed-not-reset",
                                     "construct-policy", "official-one-episode", "close-client",
                                     "close-environment-after-artifact"])
        result = json.loads((self.output / "recorded-baseline.json").read_text())
        self.assertEqual(result["actualEnvironment"]["physicsDevice"], "cpu")
        self.assertEqual(result["actualEnvironment"]["controlStepDtSeconds"], 0.02)
        self.assertEqual(result["officialMetrics"]["success_rate"], 0.5)
        self.assertFalse(result["physicalDemoAccepted"])
        self.assertFalse(result["terminalStateObserved"])
        self.assertTrue(result["cleanup"]["environmentClosed"])
        self.assertEqual(result["extraEnvironmentResets"], 0)

    def test_device_mismatch_refuses_policy_and_rollout(self):
        with self.assertRaisesRegex(RuntimeError, "Actual environment"):
            run_baseline(self.args, self.output, self.result, self.dependencies(wrong_device=True))
        self.assertNotIn("construct-policy", self.events)
        self.assertNotIn("official-one-episode", self.events)
        self.assertEqual(self.result["status"], "failed")

    def test_failed_rollout_persists_failure_and_closes_without_secret(self):
        with self.assertRaises(TimeoutError):
            run_baseline(self.args, self.output, self.result, self.dependencies(fail_rollout=True))
        text = (self.output / "recorded-baseline.json").read_text()
        self.assertNotIn("not-printed-secret", text)
        result = json.loads(text)
        self.assertEqual(result["status"], "failed")
        self.assertFalse(result["metricsReturned"])
        self.assertTrue(result["cleanup"]["remoteClientClosed"])
        self.assertTrue(result["cleanup"]["environmentClosed"])

    def test_only_device_seed_count_are_overridden(self):
        controller, terminations, dt = self.cfg.controller, self.cfg.terminations, self.cfg.sim.dt
        configure_before_make(self.cfg, self.args)
        self.assertIs(self.cfg.controller, controller)
        self.assertIs(self.cfg.terminations, terminations)
        self.assertEqual(self.cfg.sim.dt, dt)

    def test_public_arguments_explicit_and_baseline_cpu_default(self):
        arguments = public_arguments(self.args)
        self.assertEqual(arguments[arguments.index("--device") + 1], "cpu")
        self.assertEqual(arguments[arguments.index("--seed") + 1], "42")
        self.assertEqual(arguments[arguments.index("--num_envs") + 1], "1")
        self.assertNotIn("--num_steps", arguments)
        self.assertNotIn("--remote_kill_on_exit", arguments)
        self.assertTrue(str(self.output / "observations") in arguments)

    def test_json_rejects_nonfinite_and_unbounded_metrics(self):
        with self.assertRaises(ValueError):
            serializable({"metric": float("nan")})
        with self.assertRaises(ValueError):
            serializable(list(range(4097)))
        write_result(self.output, self.result)
        self.assertFalse((self.output / "recorded-baseline.json.tmp").exists())


if __name__ == "__main__":
    unittest.main()
