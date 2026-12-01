"""Shared algorithm identities with separately frozen benchmark conditions."""
from copy import deepcopy
import hashlib
import json
from pathlib import Path
import re

from .candidate import manifest

SHARED_SCOPE = '__shared__'


def is_shared(config):
    return config.get('algorithm',{}).get('mode') == 'shared'


def required_scopes(config):
    scopes=config.get('algorithm',{}).get('required_scopes')
    declared=config.get('search',{}).get('scopes',{})
    if (not isinstance(scopes,list) or not scopes or
            not all(isinstance(scope,str) and scope in declared for scope in scopes) or len(scopes)!=len(set(scopes))):
        raise ValueError('Shared algorithm requires distinct configured benchmark scopes')
    return list(scopes)


def _hash(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True,separators=(',', ':'),ensure_ascii=False).encode()).hexdigest()


def _safe(value):
    """Ignore credential values; only references belong to execution conditions."""
    if isinstance(value,dict):
        return {k:('[credential]' if re.search(r'api.?key|password|secret|authorization|token',k,re.I) and
                    not k.lower().endswith(('_file','_path','_env','_budget','_tokens')) else _safe(v))
                for k,v in value.items()}
    if isinstance(value,list):return [_safe(v) for v in value]
    return value


TREE_CONDITIONS = 'tree_scientific_v1'
SCHEDULING_INFRA_FIELDS = {'max_active_episodes', 'episodes_per_gpu', 'provider_limit'}


def scientific_executor(spec):
    """Only declared placement/capacity knobs vary within a new tree epoch.

    The backend, cluster, image, render/model/runtime and actor timeouts remain
    part of the frozen scientific conditions. Existing epochs never call this.
    """
    value = deepcopy(spec)
    value.pop('gpus', None)
    for key in ('scheduling_plan_revision', 'scheduling_plan'):
        value.pop(key, None)
    if isinstance(value.get('job'), dict):value['job'].pop('num_gpus', None)
    if isinstance(value.get('batch'), dict) and isinstance(value['batch'].get('infra'), dict):
        for key in SCHEDULING_INFRA_FIELDS:value['batch']['infra'].pop(key, None)
    return value


def tree_conditions(config):
    declared = config.get('algorithm', {}).get('conditions_version')
    if declared is None:return False
    if declared != TREE_CONDITIONS or not config.get('tree_search', {}).get('enabled'):
        raise ValueError('Unknown or inactive scientific conditions version')
    return True


def conditions_snapshot(config,scope):
    if scope not in required_scopes(config):raise ValueError('Benchmark is outside the shared algorithm scope')
    settings=config['search']['scopes'][scope]
    common=config['algorithm'].get('common_runtime_sha256')
    if not isinstance(common,str) or not common.strip():raise ValueError('Shared algorithm requires a common runtime identity')
    # Store only hashes for cohort/executor contents, never hidden episode data
    # or credential values. Scope-specific adapters remain a separate condition.
    tree = tree_conditions(config)
    executor = scientific_executor(settings.get('executor',{})) if tree else settings.get('executor',{})
    return {**({'conditions_version': TREE_CONDITIONS} if tree else {}),
        'model':settings['model'],'benchmark':settings.get('benchmark',scope),
        'common_runtime_sha256':common,'runtime_revision':settings.get('runtime_revision'),
        'dev_sha256':_hash(_safe(settings.get('episodes',[]))),
        'selection_sha256':_hash(_safe(settings.get('selection',{}).get('episodes',[]))),
        'holdout_sha256':_hash(_safe(settings.get('holdout',{}).get('episodes',[]))),
        'executor_sha256':_hash(_safe(executor)),
        'smoke_sha256':_hash(_safe(settings.get('smoke',{}))),
        'adapter_sha256':_hash(_safe(settings.get('adapter',settings.get('adapters',{}))))}


def candidate_scopes(store,candidate,config=None):
    if isinstance(candidate,str):
        row=store.db.execute('SELECT * FROM candidates WHERE id=?',(candidate,)).fetchone()
        candidate=dict(row) if row else None
    if not candidate:return []
    if candidate['scope']!=SHARED_SCOPE:return [candidate['scope']]
    return [row['scope'] for row in store.db.execute('SELECT scope FROM candidate_benchmarks WHERE candidate_id=? ORDER BY scope',(candidate['id'],))]


def binding_for(store,candidate_id,scope,config,spec=None):
    if not is_shared(config):raise ValueError('Shared candidate requires shared algorithm mode')
    row=store.db.execute('SELECT * FROM candidates WHERE id=?',(candidate_id,)).fetchone()
    if not row or row['scope']!=SHARED_SCOPE:raise ValueError('Shared algorithm tasks require a shared candidate')
    binding=store.db.execute('SELECT * FROM candidate_benchmarks WHERE candidate_id=? AND scope=?',(candidate_id,scope)).fetchone()
    if not binding:raise ValueError('Candidate is not bound to this benchmark')
    frozen=json.loads(binding['conditions_json'])
    current=conditions_snapshot(config,scope)
    if frozen!=current:raise ValueError('Shared candidate benchmark conditions changed; preserve the frozen binding')
    actual=manifest(Path(row['artifact']))['sha256']
    if actual!=binding['artifact_sha256']:raise ValueError('Shared candidate source changed after capture')
    if spec is not None and spec.get('model')!=frozen['model']:
        raise ValueError('Shared task model differs from its benchmark binding')
    if spec is not None:
        settings=config['search']['scopes'][scope]
        expected=settings.get('executor',{})
        supplied_spec=spec
        if frozen.get('conditions_version')==TREE_CONDITIONS:
            expected=scientific_executor(expected);supplied_spec=scientific_executor(spec)
        ignored={'units','split','timeout_seconds','token_budget','max_attempts'}
        for key,value in expected.items():
            if key in ignored:continue
            actual_value=supplied_spec.get(key)
            if key=='argv' and isinstance(value,list):
                value=[str(v).replace('{job_file}','{attempt_dir}/job.json') for v in value]
            if key=='batch' and isinstance(value,dict) and isinstance(actual_value,dict):
                actual_value=json.loads(json.dumps(actual_value))
                actual_value.get('config',{}).pop('integration_smoke',None)
            if _safe(actual_value)!=_safe(value):
                raise ValueError('Shared task executor differs from its frozen benchmark conditions')
        split=spec.get('split','dev')
        if split=='smoke':
            from .smoke import smoke_instruction
            options=settings.get('smoke',{})
            unit=options.get('unit') or next(iter(settings.get('episodes',[])),{})
            units=[{**unit,'instruction':smoke_instruction(options)}]
        else:
            units=(settings if split=='dev' else settings.get(split,{})).get('episodes',[])
        expected_units={unit['episode_id']:unit for unit in units}
        supplied=spec.get('units',[])
        if (not supplied or len({unit.get('episode_id') for unit in supplied})!=len(supplied) or
                any(unit!=expected_units.get(unit.get('episode_id')) for unit in supplied)):
            raise ValueError('Shared task units differ from the frozen benchmark cohort')
    return {**({'conditions_version':TREE_CONDITIONS} if frozen.get('conditions_version')==TREE_CONDITIONS else {}),
            'candidate_id':candidate_id,'artifact_sha256':actual,'scope':scope,
            'conditions_sha256':_hash(frozen),'common_runtime_sha256':frozen['common_runtime_sha256']}
