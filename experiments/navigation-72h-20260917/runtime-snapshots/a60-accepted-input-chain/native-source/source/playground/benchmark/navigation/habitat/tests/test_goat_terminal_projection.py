"""Synthetic terminal transitions against pinned upstream methods and projection."""
import ast
from collections import defaultdict
import copy
from pathlib import Path
import sys
from types import SimpleNamespace as NS
import unittest

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))
from evaluator import aggregate, official_metrics
from suite_env import GoatSequenceMetrics


def source_method(filename, cls, name):
    path = BASE.parents[5] / 'control/habitat/protocol-sources' / filename
    tree = ast.parse(path.read_text())
    klass = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == cls)
    fn = next(n for n in klass.body if isinstance(n, ast.FunctionDef) and n.name == name)
    fn.decorator_list = []
    fn.returns = None
    for arg in fn.args.args + fn.args.kwonlyargs:
        arg.annotation = None
    if fn.args.vararg:
        fn.args.vararg.annotation = None
    if fn.args.kwarg:
        fn.args.kwarg.annotation = None
    scope = {'GoatDistanceToGoal': NS(cls_uuid='distance_to_goal')}
    exec(compile(ast.fix_missing_locations(ast.Module(body=[fn], type_ignores=[])), str(path), 'exec'), scope)
    return scope[name]


class GoatTerminalProjectionTests(unittest.TestCase):
    def transition(self, distances, *, early_stop=False):
        task_file = 'goat-bench-main-goat_bench__task__goat_task.py'
        measure_file = 'goat-bench-main-goat_bench__measurements__nav.py'
        active = source_method(task_file, 'GoatTask', '_check_episode_is_active')
        substop = source_method(task_file, 'SubtaskStopAction', 'step')
        update = source_method(measure_file, 'GoatSuccess', 'update_metric')
        episode = NS(tasks=[['synthetic-a', 'object'], ['synthetic-b', 'object']], goals=[[], []])
        distance = {'prev_distance_to_target': 1.}
        task = NS(active_subtask_idx=0, is_stop_called=False,
            measurements=NS(measures={'distance_to_goal': NS(get_metric=lambda: distance)}),
            _subtask_stop_called=lambda: False)
        measure = NS(_current_subtask_idx=0, _success_by_subtasks=defaultdict(int),
            _subtask_counts={'object': 2}, _subtask_success=[0., 0.], _config=NS(success_distance=.25))
        action = NS(_sim=NS(get_observations_at=lambda: {}))
        adapter = GoatSequenceMetrics(episode.tasks, 1., [0., 0., 0.], .25)
        for i, value in enumerate(distances):
            self.assertTrue(active(task, episode))
            distance['prev_distance_to_target'] = value
            substop(action, task)
            task._subtask_stop_called = lambda: True
            update(measure, episode, task)
            adapter.update('SUBTASK_STOP', value, [0., 0., 0.], next_distance=1. if i == 0 else None)
            self.assertEqual(measure._metric, adapter.metrics()['success'])
        if early_stop:
            task.is_stop_called = True
            task._subtask_stop_called = lambda: False
            update(measure, episode, task)
            adapter.update('STOP', 1., [0., 0., 0.])
            self.assertEqual(measure._metric, adapter.metrics()['success'])
        return active(task, episode), adapter.metrics()

    def test_final_subtask_stop_preserves_raw_false_and_composite_true(self):
        active, raw = self.transition([.1, .1])
        before = copy.deepcopy(raw)
        out = official_metrics('goat_bench', raw, subgoal_count=2)
        self.assertFalse(active)
        self.assertEqual(out['success'], 0.)
        self.assertEqual(out['upstream_task_success'], 0.)
        self.assertEqual(out['composite_success'], 1.)
        self.assertEqual(raw, before)

    def test_early_stop_retains_unfinished_subgoal(self):
        active, raw = self.transition([.1], early_stop=True)
        out = official_metrics('goat_bench', raw, subgoal_count=2)
        self.assertFalse(active)
        self.assertEqual(out['subtask_success'], [1., 0.])
        self.assertEqual(out['composite_success'], 0.)

    def test_failed_final_subgoal_is_terminal_without_full_sequence_success(self):
        active, raw = self.transition([.1, .25])
        out = official_metrics('goat_bench', raw, subgoal_count=2)
        self.assertFalse(active)
        self.assertEqual(out['subtask_success'], [1., 0.])
        self.assertEqual(out['composite_success'], 0.)

    def test_primitive_exhaustion_retains_planned_and_missing_denominators(self):
        active, raw = self.transition([.1])
        self.assertTrue(active)
        units = [dict(unit_id='attempted', suite='goat_bench', subgoal_count=2),
                 dict(unit_id='unrun', suite='goat_bench', subgoal_count=3)]
        report = aggregate(units, [dict(**units[0], admitted=True, status='step_limit', metrics=raw)])
        self.assertEqual(report['planned'], 2)
        self.assertEqual(report['subgoals_planned'], 5)
        self.assertEqual(report['verified_subgoal_successes'], 1)
        self.assertFalse(report['rows'][0]['goalSuccess'])
        self.assertEqual(report['rows'][1]['status'], 'not-run')

    def test_missing_or_inconsistent_composite_fails_closed(self):
        _, raw = self.transition([.1, .1])
        for invalid in [None, 0., 2., float('nan')]:
            fixture = copy.deepcopy(raw)
            fixture['success']['composite_success'] = invalid
            with self.assertRaisesRegex(ValueError, 'INCONSISTENT_GOAT_METRIC'):
                official_metrics('goat_bench', fixture, subgoal_count=2)
        del raw['success']['composite_success']
        with self.assertRaisesRegex(ValueError, 'INCONSISTENT_GOAT_METRIC'):
            official_metrics('goat_bench', raw, subgoal_count=2)


if __name__ == '__main__':
    unittest.main()
