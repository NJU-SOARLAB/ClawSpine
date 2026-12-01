"""Task TOML dataset binding and immutable outer prompts; no model calls."""
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from tools.self_evolution.ai_routes import toml_text
from tools.self_evolution.task_profile import bind, render, snapshot, tomllib


def fixture_profile(root, config):
    """Create temporary public dataset bindings; call before freezing candidates."""
    root = Path(root).resolve();root.mkdir(parents=True, exist_ok=True)
    scopes = config.setdefault('search', {}).setdefault('scopes', {})
    if not scopes:
        scopes['fixture/model'] = {'benchmark':'fixture','episodes':[{'episode_id':'dev'}],
                                  'selection':{'episodes':[{'episode_id':'selection'}]}}
    grouped = {}
    for scope, settings in scopes.items():grouped.setdefault(settings.get('benchmark', scope.split('/', 1)[0]), []).append(settings)
    profile = {'schema':'self-evolution.task.v1','id':'fixture-task','title':'Outer experiment fixture',
               'meta_instruction':'Develop one general algorithm using permitted observations and DEV feedback. '
                   'Spatial memory and topology are optional, testable hypotheses. '
                   'Keep Hindsight research memory distinct from robot memory.'}
    profile['benchmarks'] = []
    profile['objectives'] = [{'metric':'fixture_success','direction':'maximize','priority':'primary',
                              'description':'Measure the existing evaluator success; no changed threshold.'}]
    profile['execution_template'] = str(root/'execution-template')
    for benchmark, settings_rows in grouped.items():
        token = hashlib.sha256(benchmark.encode()).hexdigest()[:12]
        index = root / (token+'-index.json');manifest = root / (token+'-manifest.json')
        units = {u.get('source_episode_id', u['episode_id']): {'env_config':{'path':str(root/'hidden-never-created.json')}}
                 for settings in settings_rows for options in [settings, settings.get('selection', {})]
                 for u in options.get('episodes', [])}
        index.write_text(json.dumps({'units':units}))
        manifest.write_text(json.dumps({'benchmark':benchmark,'public_fixture':True}))
        index_hash = hashlib.sha256(index.read_bytes()).hexdigest();manifest_hash = hashlib.sha256(manifest.read_bytes()).hexdigest()
        condition_hash = hashlib.sha256(('fixture-condition:'+benchmark).encode()).hexdigest()
        cohorts = {split:{'count':len((settings_rows[0] if split=='dev' else settings_rows[0].get('selection',{})).get('episodes',[])),
                          'source_splits':[]} for split in ('dev','selection')}
        for split, cohort in cohorts.items():
            if cohort['count']:cohort['source_splits']=['train' if split=='dev' else 'val_seen']
        for settings in settings_rows:
            settings.setdefault('executor',{}).setdefault('batch',{}).setdefault('config',{})['runtime_index']=str(index)
            settings.setdefault('adapter',{})['runtime_index_sha256']=index_hash
            settings['cohort_provenance']={'metadata':{'condition_sha256':condition_hash,'input_manifest':str(manifest),
                'source_split_counts':{benchmark+'/'+split+'/'+source:cohort['count']
                    for split,cohort in cohorts.items() for source in cohort['source_splits']}},
                'public_inventory':str(manifest),'public_inventory_sha256':manifest_hash}
        profile['benchmarks'].append({'id':benchmark,'purpose':'Measure fixture navigation quality.',
            'dataset':{'definition':'Local fixture cohort, not an official benchmark score.','version':'fixture-v1',
                'runtime_index':str(index),'runtime_index_sha256':index_hash,'input_manifest':str(manifest),
                'input_manifest_sha256':manifest_hash,'public_inventory':str(manifest),'public_inventory_sha256':manifest_hash,
                'condition_sha256':condition_hash,'cohorts':cohorts}})
    path=root/'task.toml';path.write_text(toml_text(profile));config['task_profile_file']=str(path)
    return path


def write_profile_fixture(directory, benchmarks=('r2r_ce', 'rxr_ce')):
    """Return self-contained profile/config fixtures without production data."""
    config = {'search':{'scopes':{benchmark+'/fixture-model':{
        'benchmark':benchmark,'model':'fixture-model','episodes':[{'episode_id':benchmark+'-dev'}],
        'selection':{'episodes':[{'episode_id':benchmark+'-selection'}]}}
        for benchmark in benchmarks}}}
    fixture_profile(directory, config)
    return config


class TaskProfileTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.config={'search':{'scopes':{
            'r2r_ce/model-a':{'benchmark':'r2r_ce','episodes':[{'episode_id':'private','answer':'never-read'}]},
            'r2r_ce/model-b':{'benchmark':'r2r_ce','episodes':[{'episode_id':'private','answer':'never-read'}]},
            'rxr_ce/model-a':{'benchmark':'rxr_ce','episodes':[{'episode_id':'rxr-dev'}],
                              'selection':{'episodes':[{'episode_id':'rxr-selection'}]}}}}}
        self.path=fixture_profile(Path(self.tmp.name), self.config)
        self.raw=self.path.read_bytes();self.profile=tomllib.loads(self.raw.decode())

    def write_profile(self, profile):self.path.write_text(toml_text(profile))

    def test_snapshot_binds_dataset_bytes_cohorts_and_objectives_without_hidden_files(self):
        before=deepcopy(self.config);profile=snapshot(self.config)
        self.assertEqual(profile['sha256'],hashlib.sha256(self.raw).hexdigest())
        self.assertEqual(profile['source_file'],str(self.path))
        self.assertEqual([r['id'] for r in profile['benchmarks']],['r2r_ce','rxr_ce'])
        self.assertEqual(json.loads(json.dumps(profile)),profile)
        self.assertIn('optional, testable hypotheses',profile['meta_instruction'])
        self.assertIn('Hindsight research memory',profile['meta_instruction'])
        self.assertNotIn('never-read',render(profile))
        self.assertNotIn('rxr-selection',render(profile))
        self.assertIn('fixture_success',render(profile))
        self.assertIn('Dataset:',render(profile))
        self.assertEqual(self.config,before)
        self.assertEqual(profile['execution_template'],str(self.path.parent/'execution-template'))
        # The prefix fallback changes no source or dataset binding.
        for settings in self.config['search']['scopes'].values():settings.pop('benchmark')
        self.assertEqual(snapshot(self.config),profile)

    def test_binding_is_copied_idempotent_and_detects_changed_profile(self):
        original={'prompt':'Research this mechanism.','metadata':{'kind':'research'}}
        bound=bind(original,self.config)
        self.assertEqual(original['prompt'],'Research this mechanism.');self.assertNotIn('task_profile',original)
        self.assertEqual(bind(bound,self.config),bound)
        rebound=bind({**bound,'prompt':'New caller role and evidence.'},self.config)
        self.assertEqual(rebound['prompt'].count('Task meta-instruction:'),1)
        self.assertIn('New caller role and evidence.',rebound['prompt'])
        self.path.write_bytes(self.raw+b'\n# Versioned source changed\n')
        with self.assertRaisesRegex(ValueError,'Frozen task profile differs'):bind(bound,self.config)
        self.assertNotEqual(snapshot(self.config)['sha256'],bound['task_profile']['sha256'])

    def test_absent_profile_is_compatible_but_explicit_invalid_path_fails(self):
        self.assertIsNone(snapshot({}));spec={'prompt':'Unprofiled task','nested':{'one':1}}
        self.assertEqual(bind(spec,{}),spec);self.assertIsNot(bind(spec,{})['nested'],spec['nested'])
        self.assertEqual(render(None),'')
        for value in (None,'','relative.toml'):
            with self.subTest(value=value),self.assertRaisesRegex(ValueError,'absolute TOML'):
                snapshot({**self.config,'task_profile_file':value})
        self.path.unlink()
        with self.assertRaisesRegex(ValueError,'Cannot read task profile'):snapshot(self.config)

    def test_malformed_schema_missing_dataset_and_unknown_metric_policy_are_explicit(self):
        self.path.write_text('invalid = [')
        with self.assertRaisesRegex(ValueError,'Invalid task profile TOML'):snapshot(self.config)
        cases=[('schema',lambda p:p.update(schema='other'),'schema must be'),
               ('id',lambda p:p.update(id=''),'nonempty id'),
               ('duplicate',lambda p:p['benchmarks'][1].update(id='r2r_ce'),'IDs must be unique'),
               ('scope',lambda p:p['benchmarks'][1].update(id='other'),'do not match'),
               ('dataset',lambda p:p['benchmarks'][0].pop('dataset'),'requires dataset bindings'),
               ('objectives',lambda p:p.pop('objectives'),'requires optimization objectives'),
               ('direction',lambda p:p['objectives'][0].update(direction='invent'),'direction must be')]
        for label, mutate, message in cases:
            with self.subTest(label=label):
                p=deepcopy(self.profile);mutate(p);self.write_profile(p)
                with self.assertRaisesRegex(ValueError,message):snapshot(self.config)
        # Metric names remain task configuration, not a built-in VLN whitelist.
        p=deepcopy(self.profile);p['objectives'][0]['metric']='another_domain_reward';self.write_profile(p)
        self.assertEqual(snapshot(self.config)['objectives'][0]['metric'],'another_domain_reward')

    def test_every_model_scope_must_match_dataset_and_fixed_cohort_binding(self):
        cases=[('runtime path',lambda s:s['executor']['batch']['config'].update(runtime_index='/other/index.json'),'index path differs'),
               ('hash',lambda s:s['adapter'].update(runtime_index_sha256='0'*64),'index binding differs'),
               ('condition',lambda s:s['cohort_provenance']['metadata'].update(condition_sha256='0'*64),'condition hash differs'),
               ('manifest',lambda s:s['cohort_provenance']['metadata'].update(input_manifest='/other/manifest.json'),'input manifest differs'),
               ('count',lambda s:s['episodes'].append({'episode_id':'extra'}),'cohort count differs'),
               ('unit',lambda s:s['episodes'][0].update(episode_id='not-indexed'),'lacks configured episode'),
               ('source split',lambda s:s['cohort_provenance']['metadata'].update(source_split_counts={'r2r_ce/dev/test':1}),'source_splits differ')]
        for label, mutate, message in cases:
            with self.subTest(label=label):
                config=deepcopy(self.config);mutate(config['search']['scopes']['r2r_ce/model-b'])
                with self.assertRaisesRegex(ValueError,message):snapshot(config)

    def test_actual_index_and_optional_public_manifest_hashes_are_checked(self):
        dataset=self.profile['benchmarks'][0]['dataset'];index=Path(dataset['runtime_index'])
        original=index.read_bytes();index.write_bytes(original+b' ')
        with self.assertRaisesRegex(ValueError,'actual index bytes'):snapshot(self.config)
        index.write_bytes(original)
        manifest=Path(dataset['input_manifest']);manifest.write_text('Changed public manifest')
        with self.assertRaisesRegex(ValueError,'actual file bytes'):snapshot(self.config)


if __name__=='__main__':unittest.main()
