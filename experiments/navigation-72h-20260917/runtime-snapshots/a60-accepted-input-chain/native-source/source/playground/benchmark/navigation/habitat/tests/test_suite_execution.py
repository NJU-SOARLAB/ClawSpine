"""Synthetic component checks only; no simulator/admission compute on host."""
import ast
import copy
from collections import defaultdict
import json
import math
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))
from goal_projection import (ANSWER_TEXT_POLICY, GoalProjector, goat_goals,
                             image_parameters, answer_vocabulary, resolve_answer_id,
                             validate_answer_action)
from suite_env import GoatSequenceMetrics, HabitatSimSuiteEnv
from manifest import digest


def fixture():
    def goal(category, instance):
        return {'object_category': category, 'object_id': instance,
                'position': [901, 902, 903], 'view_points': [{'agent_state': {'position': [1, 2, 3]}}],
                'children_object_categories': [], 'lang_desc': 'A deliberately original description.',
                'image_goals': [{'position': [77, 78, 79], 'rotation': [0, 0, 0, 1],
                                 'hfov': 88, 'image_dimensions': [32, 64], 'object_coverage': .5}]}
    ep = {'scene_id': 'test.basis.glb', 'tasks': [['chair', 'object', 'p'],
            ['chair', 'description', 'p'], ['lamp', 'image', 'q', 0]]}
    catalog = {'test.basis.glb_chair': [goal('chair', 'p')], 'test.basis.glb_lamp': [goal('lamp', 'q')]}
    return ep, catalog


class ProjectionTests(unittest.TestCase):
    def test_all_goals_remain_and_inputs_unchanged(self):
        ep, catalog = fixture()
        before = copy.deepcopy(catalog)
        catalog['test.basis.glb_chair'][0]['lang_desc'] = 'long ' * 80
        before = copy.deepcopy(catalog)
        goals = goat_goals(ep, catalog)
        self.assertEqual(len(goals), 3)
        self.assertEqual(catalog, before)
        goals[0][0]['position'][0] = 0
        self.assertEqual(catalog, before)

    def test_children_expand_only_object_task(self):
        ep, catalog = fixture()
        catalog['test.basis.glb_chair'][0]['children_object_categories'] = ['lamp', 'absent']
        goals = goat_goals(ep, catalog)
        self.assertEqual([len(g) for g in goals], [2, 1, 1])

    def test_description_is_verbatim_and_no_private_fields(self):
        ep, catalog = fixture()
        projector = GoalProjector({'suite': 'goat_bench', 'episode': ep}, goals=goat_goals(ep, catalog))
        self.assertEqual(projector.current(1), {'kind': 'description', 'subgoal_index': 1,
            'subgoal_count': 3, 'text': 'A deliberately original description.'})
        self.assertEqual(projector.current(0)['category'], 'chair')
        self.assertNotIn('position', json.dumps(projector.current(1)))

    def test_original_image_only_current_and_cached(self):
        ep, catalog = fixture()
        calls = []
        def render(params):
            calls.append(params)
            return {'media_type': 'image/png', 'data_base64': 'pixels', 'width': 64, 'height': 32,
                    'encoding': 'rgb8', 'position': [999, 999, 999], 'object_id': 'private'}
        projector = GoalProjector({'suite': 'goat_bench', 'episode': ep},
            goals=goat_goals(ep, catalog), render_image=render)
        projector.current(0)
        self.assertFalse(calls)
        image = projector.current(2)
        projector.current(2)
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]['position'], [77, 78, 79])
        self.assertEqual(set(image['image']), {'media_type', 'data_base64', 'width', 'height', 'encoding'})
        self.assertNotIn('position', json.dumps(image))
        self.assertNotIn('object_id', json.dumps(image))

    def test_no_image_category_fallback(self):
        ep, catalog = fixture()
        with self.assertRaisesRegex(ValueError, 'IMAGE_RENDERER_REQUIRED'):
            GoalProjector({'suite': 'goat_bench', 'episode': ep}, goals=goat_goals(ep, catalog)).current(2)

    def test_bad_image_index_rejected(self):
        ep, catalog = fixture()
        ep['tasks'][2][-1] = -1
        with self.assertRaisesRegex(ValueError, 'INVALID_GOAT_IMAGE_TASK'):
            image_parameters(ep, goat_goals(ep, catalog), 2)

    def test_ambiguous_instance_rejected(self):
        ep, catalog = fixture()
        catalog['test.basis.glb_chair'].append(copy.deepcopy(catalog['test.basis.glb_chair'][0]))
        with self.assertRaisesRegex(ValueError, 'AMBIGUOUS'):
            goat_goals(ep, catalog)

    def test_complete_and_invalid_index(self):
        ep, catalog = fixture()
        projector = GoalProjector({'suite': 'goat_bench', 'episode': ep}, goals=goat_goals(ep, catalog))
        self.assertEqual(projector.current(3)['kind'], 'complete')
        for bad in [-1, True, 4]:
            with self.assertRaises(ValueError):
                projector.current(bad)


class EqaTests(unittest.TestCase):
    words = ['<unk>', 'red', 'blue']

    def test_scalar_exact_match(self):
        self.assertEqual(resolve_answer_id({'answer_token': 2}, self.words), 2)
        for token in [True, -1, 3, [2], '2']:
            with self.assertRaises(ValueError):
                resolve_answer_id({'answer_token': token}, self.words)

    def test_explicit_text_migration_preserves_source(self):
        question = {'question_text': 'What color?', 'answer_token': [77, 88], 'answer_text': 'red'}
        original = copy.deepcopy(question)
        with self.assertRaisesRegex(ValueError, 'NOT_SCALAR'):
            resolve_answer_id(question, self.words)
        self.assertEqual(resolve_answer_id(question, self.words, ANSWER_TEXT_POLICY), 1)
        self.assertEqual(question, original)
        question['answer_text'] = 'Red'
        with self.assertRaisesRegex(ValueError, 'NOT_IN_VOCABULARY'):
            resolve_answer_id(question, self.words, ANSWER_TEXT_POLICY)

    def test_vocabulary_id_order_not_changed(self):
        self.assertEqual(answer_vocabulary({'word_list': self.words}), self.words)
        self.assertEqual(answer_vocabulary(['red', 'blue']), self.words)
        self.assertEqual(answer_vocabulary(['<unk>', 'red', 'red']), ['<unk>', 'red', 'red'])
        self.assertEqual(resolve_answer_id({'answer_text': 'red'}, ['<unk>', 'red', 'red'], ANSWER_TEXT_POLICY), 2)
        for words in [[], ['<unk>', ''], ['<unk>', 1]]:
            with self.assertRaises(ValueError):
                answer_vocabulary(words)

    def test_public_question_not_correct_answer(self):
        ep = {'question': {'question_text': 'What color?', 'answer_token': 2, 'answer_text': 'blue'},
              'goals': [{'position': [999, 999, 999]}]}
        public = GoalProjector({'suite': 'mp3d_eqa', 'episode': ep}, vocabulary=self.words).current()
        self.assertEqual(public['answer_options'], [{'answer_id': i, 'text': word} for i, word in enumerate(self.words)])
        self.assertEqual(set(public), {'kind', 'text', 'answer_options', 'answer_action', 'answer_id_semantics',
                                     'answer_vocabulary_size', 'answer_vocabulary_sha256'})

    def test_compact_vocabulary_preserves_last_ids_and_full_hash(self):
        words = ['<unk>', 'red', 'blue', 'red', 'blue']
        public = GoalProjector({'suite': 'mp3d_eqa', 'episode': {'question': {'question_text': 'Color?'}}},
                               vocabulary=words).current()
        self.assertEqual(public['answer_options'], [{'answer_id': 0, 'text': '<unk>'},
                         {'answer_id': 3, 'text': 'red'}, {'answer_id': 4, 'text': 'blue'}])
        self.assertEqual(public['answer_vocabulary_size'], 5)
        self.assertEqual(public['answer_vocabulary_sha256'], digest(words))

    def test_answer_action_range(self):
        self.assertEqual(validate_answer_action(0, self.words), 0)
        for value in [True, -1, 3, 'blue', None]:
            with self.assertRaises(ValueError):
                validate_answer_action(value, self.words)


class SequenceTests(unittest.TestCase):
    def test_unattempted_subgoals_remain_zero(self):
        metrics = GoatSequenceMetrics(fixture()[0]['tasks'], 1., [0, 0, 0], .25)
        metrics.update('MOVE_FORWARD', .1, [.9, 0, 0])
        metrics.update('SUBTASK_STOP', .1, [.9, 0, 0], next_distance=2.)
        metrics.update('STOP', 2., [.9, 0, 0])
        out = metrics.metrics()
        self.assertEqual(out['success']['subtask_success'], [1., 0., 0.])
        self.assertEqual(out['success']['partial_success'], 1 / 3)
        self.assertEqual(len(out['spl']['spl_by_subtask']), 3)
        self.assertFalse(out['success']['task_success'])

    def test_stop_threshold_strict_and_final_composite(self):
        metrics = GoatSequenceMetrics([['x', 'object', '1']], 1., [0, 0, 0], .25)
        metrics.update('SUBTASK_STOP', .25, [0, 0, 0])
        self.assertEqual(metrics.metrics()['success']['subtask_success'], [0.])
        metrics = GoatSequenceMetrics([['x', 'object', '1']], 1., [0, 0, 0], .25)
        metrics.update('SUBTASK_STOP', .1, [0, 0, 0])
        self.assertTrue(metrics.metrics()['success']['composite_success'])
        self.assertFalse(metrics.metrics()['success']['task_success'])
        with self.assertRaisesRegex(ValueError, 'TERMINAL'):
            metrics.update('STOP', .1, [0, 0, 0])

    def test_zero_denominator_fails_closed(self):
        with self.assertRaisesRegex(ValueError, 'POSITIVE_START_DISTANCE'):
            GoatSequenceMetrics([['x', 'object', '1']], 0., [0, 0, 0], .25)

    def test_differential_pinned_goat_measures(self):
        """Execute original source measure classes over synthetic distances only."""
        import numpy as np
        source = BASE.parents[5] / 'control/habitat/protocol-sources/goat-bench-main-goat_bench__measurements__nav.py'
        tree = ast.parse(source.read_text())
        names = {'GoatSuccess', 'GoatSPL', 'GoatSoftSPL'}
        classes = [n for n in tree.body if isinstance(n, ast.ClassDef) and n.name in names]
        for cls in classes:
            cls.decorator_list = []
        module = ast.Module(body=[ast.ImportFrom(module='__future__', names=[ast.alias(name='annotations')], level=0), *classes], type_ignores=[])
        class Measure:
            def __init__(self, **kwargs):
                self.uuid = self._get_uuid()
            def get_metric(self):
                return self._metric
        env = {'Measure': Measure, 'np': np, 'defaultdict': defaultdict,
               'GoatDistanceToGoal': SimpleNamespace(cls_uuid='distance_to_goal')}
        exec(compile(ast.fix_missing_locations(module), str(source), 'exec'), env)
        state = SimpleNamespace(position=np.array([0., 0., 0.]))
        sim = SimpleNamespace(get_agent_state=lambda: state)
        distance = SimpleNamespace(value={'distance_to_target': 1., 'prev_distance_to_target': 0.})
        distance.get_metric = lambda: distance.value
        task = SimpleNamespace(active_subtask_idx=0, is_stop_called=False, action=None)
        task._subtask_stop_called = lambda: task.action == 'SUBTASK_STOP'
        task.measurements = SimpleNamespace(measures={'distance_to_goal': distance}, check_measure_dependencies=lambda *a: None)
        ep = SimpleNamespace(tasks=fixture()[0]['tasks'])
        measures = {name: env[name](sim=sim, config=SimpleNamespace(success_distance=.25)) for name in names}
        task.measurements.measures.update(success=measures['GoatSuccess'])
        for name in ['GoatSuccess', 'GoatSPL', 'GoatSoftSPL']:
            measures[name].reset_metric(ep, task)
        ours = GoatSequenceMetrics(ep.tasks, 1., [0., 0., 0.], .25)
        stream = [('MOVE_FORWARD', .1, [.9, 0., 0.], None),
                  ('SUBTASK_STOP', .1, [.9, 0., 0.], 2.),
                  ('MOVE_FORWARD', .25, [2.65, 0., 0.], None),
                  ('SUBTASK_STOP', .25, [2.65, 0., 0.], 3.),
                  ('SUBTASK_STOP', 3., [2.65, 0., 0.], None)]
        for action, d, pos, next_d in stream:
            state.position = np.array(pos)
            task.action = action
            old_d = distance.value['distance_to_target']
            if action == 'SUBTASK_STOP':
                task.active_subtask_idx += 1
            distance.value = {'distance_to_target': next_d if next_d is not None else d,
                              'prev_distance_to_target': old_d}
            for name in ['GoatSuccess', 'GoatSPL', 'GoatSoftSPL']:
                measures[name].update_metric(ep, task)
            ours.update(action, d, pos, next_distance=next_d)
            expected = ours.metrics()
            self.assertEqual(expected['success'], measures['GoatSuccess'].get_metric())
            self.assertEqual(expected['spl'], measures['GoatSPL'].get_metric())
            self.assertEqual(expected['soft_spl'], measures['GoatSoftSPL'].get_metric())

    def test_host_runtime_creation_rejected(self):
        import os
        from unittest.mock import patch
        with patch.dict(os.environ, {}, clear=True), self.assertRaisesRegex(RuntimeError, 'SCHEDULED_WORKER_REQUIRED'):
            HabitatSimSuiteEnv({})


if __name__ == '__main__':
    unittest.main()
