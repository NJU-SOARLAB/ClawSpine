"""Synthetic component fixtures only; no Habitat import or scene evaluation."""
import ast
import copy
import json
import math
from pathlib import Path
import sys
from types import SimpleNamespace as NS
import unittest
import numpy as np
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from evaluator import aggregate, navigation_metrics, official_metrics
from manifest import digest, runtime_episode, source_resolution
from freeze import validate_freeze
ROOT = Path(__file__).resolve().parents[7]
SOURCES = ROOT/'control/habitat/protocol-sources'


class Measure:
    def __init__(self, **kwargs):
        self.uuid = self._get_uuid()
    def get_metric(self):
        return self._metric


def upstream_class(filename, name):
    """Run the pinned original class with synthetic dependencies, unmodified body."""
    tree = ast.parse(Path(filename).read_text())
    node = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == name)
    node.decorator_list = []
    scope = dict(Measure=Measure, np=np, math=math, DistanceToGoal=NS(cls_uuid='distance_to_goal'),
                 Success=NS(cls_uuid='success'), euclidean_distance=lambda a,b: np.linalg.norm(np.asarray(a)-b))
    exec('from __future__ import annotations\n' + ast.unparse(node), scope)
    return scope[name]


def row():
    return dict(unit_id='synthetic', suite='rxr_ce', source={'sha256':'original-source'},
                source_nonfinite_paths=['$.episode.instruction.timed_instruction[0].start_time'],
                private={'episode':{'instruction':{'instruction_text':'Exact words.  ', 'timed_instruction':[{'start_time':{'$source_nonfinite':'nan'},'end_time':1.5,'word':'Exact'}]},
                                    'start_position':[0,0,0], 'goals':[{'position':[2,0,0]}]}})


class SourceProjectionTests(unittest.TestCase):
    def test_timestamp_projection_preserves_source_and_instruction(self):
        r=row(); original=copy.deepcopy(r); projected=runtime_episode(r)
        self.assertIsNone(projected['instruction']['timed_instruction'])
        self.assertEqual(projected['instruction']['instruction_text'],'Exact words.  ')
        self.assertEqual(projected['goals'], r['private']['episode']['goals'])
        self.assertEqual(r, original)
        self.assertEqual(source_resolution(r)['runtime_episode_sha256'],digest(projected))
    def test_nonfinite_goal_cannot_be_whitelisted_or_hidden(self):
        r=row();r['private']['episode']['goals'][0]['position'][0]={'$source_nonfinite':'nan'}
        with self.assertRaisesRegex(ValueError,'INVENTORY'):runtime_episode(r)
        r['source_nonfinite_paths'].append('$.episode.goals[0].position[0]')
        with self.assertRaisesRegex(ValueError,'REQUIRED_SOURCE_FIELD'):runtime_episode(r)
    def test_resolution_bound_to_original_source(self):
        r=row();a=source_resolution(r);r['source']['sha256']='changed';self.assertNotEqual(a,source_resolution(r))
    def test_strict_hash_rejects_real_nan(self):
        with self.assertRaises(ValueError):digest({'x':float('nan')})


class OfficialMeasureParityTests(unittest.TestCase):
    def test_success_boundaries_wrong_stop_and_detour_spl(self):
        official = SOURCES/'habitat-lab-v0.1.7-habitat__tasks__nav__nav.py'
        Success=upstream_class(official,'Success');SPL=upstream_class(official,'SPL')
        for threshold in [3., .25, .1]:
            for final_distance in [threshold-.00001,threshold,threshold+.00001]:
                for stopped in [False,True]:
                    positions=[[0.,0,0],[0,0,4.],[0,0,2.]]
                    state=NS(position=np.array(positions[0]));sim=NS(get_agent_state=lambda:state)
                    distance=NS(value=4.);distance.get_metric=lambda:distance.value
                    task=NS(is_stop_called=False,measurements=NS(measures={'distance_to_goal':distance},check_measure_dependencies=lambda *x:None))
                    success=Success(sim=sim,config=NS(SUCCESS_DISTANCE=threshold));task.measurements.measures['success']=success
                    success.reset_metric(None,task)
                    spl=SPL(sim=sim,config=NS());spl.reset_metric(None,task)
                    for p,d,stop in zip(positions[1:],[1.,final_distance],[False,stopped]):
                        state.position=np.array(p);distance.value=d;task.is_stop_called=stop;success.update_metric(None,task);spl.update_metric(None,task)
                    ours=navigation_metrics(positions,[4.,1.,final_distance],stopped=stopped,success_distance=threshold)
                    self.assertEqual(ours['success'],success.get_metric());self.assertAlmostEqual(ours['spl'],spl.get_metric())
    def test_ndtw_dedup_matches_official_measure(self):
        cls=upstream_class(ROOT/'control/habitat/upstream/measures.py','NDTW')
        state=NS(position=np.array([0.,0.,0.]));metric=cls.__new__(cls)
        metric._sim=NS(get_agent_state=lambda:state);metric._config=NS(SUCCESS_DISTANCE=3)
        ref=[[0.,0.,0.],[1.,0.,0.],[2.,0.,0.]];calls=[]
        def fixture_dtw(a,b,dist):
            calls.append(copy.deepcopy(a));return (sum(dist(p,b[min(i,len(b)-1)])for i,p in enumerate(a)),[])
        metric.dtw_func=fixture_dtw;metric.gt_locations=ref;metric.locations=[]
        positions=[[0.,0.,0.],[0.,0.,0.],[1.,0.,0.],[1.,0.,0.],[2.,0.,0.]]
        for p in positions:state.position=np.array(p);metric.update_metric()
        ours=navigation_metrics(positions,[4,4,3,3,2],stopped=True,success_distance=3,reference_path=ref,dtw_function=fixture_dtw)
        self.assertEqual(ours['ndtw'],metric._metric);self.assertEqual(len(calls[-1]),3)
    def test_ndtw_never_substitutes_algorithm(self):
        with self.assertRaisesRegex(ValueError,'DENSE_GT_AND_DTW'):
            navigation_metrics([[0,0,0]],[3],stopped=False,success_distance=3,reference_path=[[1,0,0]])
    def test_zero_distance_is_explicit_integrity_failure(self):
        with self.assertRaisesRegex(ValueError,'ZERO_DENOMINATOR'):
            navigation_metrics([[0,0,0]],[0],stopped=True,success_distance=3)


class ProjectionTests(unittest.TestCase):
    def test_timeout_keeps_raw_measure_but_cannot_win(self):
        unit=dict(unit_id='x',suite='r2r_ce');raw=dict(success=1,spl=.8,ndtw=.7,path_length=5,distance_to_goal=1)
        result=aggregate([unit],[dict(**unit,admitted=True,status='timeout',metrics=raw)])
        self.assertFalse(result['rows'][0]['goalSuccess']);self.assertEqual(result['rows'][0]['official_metrics_before_wall_gate']['success'],1)
    def test_goat_full_denominator_keeps_completed_subgoals_on_timeout(self):
        units=[dict(unit_id='g',suite='goat_bench',subgoal_count=3),dict(unit_id='missing',suite='goat_bench',subgoal_count=5)]
        raw=dict(success=dict(task_success=0,composite_success=0,partial_success=1/3,subtask_success=[1,0,0]),spl=dict(composite_spl=.5/3,spl_by_subtask=[.5,0,0]))
        result=aggregate(units,[dict(**units[0],admitted=True,status='timeout',metrics=raw)])
        self.assertEqual(result['subgoals_planned'],8);self.assertEqual(result['verified_subgoal_successes'],1)
        with self.assertRaisesRegex(ValueError,'DENOMINATOR'):official_metrics('goat_bench',raw,subgoal_count=2)
    def test_eqa_retains_official_accuracy_without_inventing_nav_spl(self):
        out=official_metrics('mp3d_eqa',dict(answer_accuracy=1,distance_to_goal=8))
        self.assertEqual(out['answer_accuracy'],1);self.assertNotIn('spl',out)
    def test_freeze_rejects_unbound_protocol_even_with_hash_strings(self):
        u=dict(row(),cohort='dev',scene='mp3d:synthetic',subgoal_count=1,wall_seconds=600)
        u['source_nonfinite_resolution']=source_resolution(u)
        errors=validate_freeze({'units':[u]},{'suites':[]},{'protocols':{'rxr_ce':dict(sha256='claimed',sensor_sha256='claimed',evaluator_sha256='claimed',max_primitive_steps=500)}})
        self.assertNotIn('NONFINITE_SOURCE_FIELDS:synthetic',errors)
        self.assertIn('PROTOCOL_RUNTIME_PARITY_MISSING:rxr_ce',errors)
        u['source_nonfinite_resolution']['source_sha256']='wrong'
        self.assertIn('NONFINITE_SOURCE_FIELDS:synthetic',validate_freeze({'units':[u]},{'suites':[]},{}))


if __name__=='__main__':unittest.main()
