"""Durable physical-job facts and incremental native measurements, no search policy.

The existing tasks table remains the logical work authority. An md-ak allocation
may report several concurrent native episodes; its release is independent of
those episodes completing. Replayed progress never creates a new attempt.
"""
import hashlib
import json
from pathlib import Path
import time
from .store import dump


def enabled(config):
    return bool(config.get('tree_search', {}).get('enabled'))


def ensure_schema(store):
    store.db.execute('''CREATE TABLE IF NOT EXISTS infra_allocations(
      id TEXT PRIMARY KEY,task_id TEXT NOT NULL,job_id INTEGER,cluster TEXT,
      requested_gpus INTEGER NOT NULL,state TEXT NOT NULL,released INTEGER NOT NULL DEFAULT 0,
      allocation_json TEXT,updated_at REAL NOT NULL)''')
    store.db.execute('''CREATE TABLE IF NOT EXISTS infra_progress(
      attempt_id TEXT PRIMARY KEY,content_sha256 TEXT NOT NULL,body TEXT NOT NULL,updated_at REAL NOT NULL)''')
    store.db.execute('''CREATE TABLE IF NOT EXISTS infra_workers(
      id TEXT PRIMARY KEY,allocation_id TEXT NOT NULL,body TEXT NOT NULL,updated_at REAL NOT NULL)''')


def observe(store, task, execution, *, result=None):
    """Poll local receipts only. Network collection belongs to the md-ak adapter."""
    if task['spec'].get('kind') != 'mdak':return False
    ensure_schema(store)
    attempt = task['attempt_id']
    directory = store.root / 'attempts' / attempt
    journal = directory / ('body/scheduler.json' if task['kind'] == 'smoke' else 'scheduler.json')
    try: state = json.loads(journal.read_text())
    except (OSError, ValueError): state = {}
    result = result or state.get('result') or {}
    release = result.get('release') or {}
    released = bool(release.get('scheduler_released') or release.get('execution_not_started'))
    record = (attempt,task['id'],state.get('job_id'),state.get('cluster',task['spec'].get('job',{}).get('cluster')),
              task['spec'].get('gpus',0),state.get('state','preparing'),int(released),
              dump(state.get('allocation')) if state.get('allocation') else None,time.time())
    store.db.execute('INSERT INTO infra_allocations VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET '
                     'job_id=excluded.job_id,state=excluded.state,released=excluded.released,'
                     'allocation_json=excluded.allocation_json,updated_at=excluded.updated_at',record)
    if task['kind'] == 'smoke':return False
    path = directory / 'partial-result.json'
    if not path.exists():return False
    try: body = json.loads(path.read_text())
    except (OSError, ValueError):return False
    if body.get('available') is False:return False
    devices=body.get('infra',{}).get('allocated_devices',[])
    if devices and all(isinstance(device,dict) and device.get('uuid') for device in devices):
        allocation={'gpus':len({device['uuid'] for device in devices}),'devices':devices,'source':'worker_verified_device_receipt'}
        if allocation['gpus'] != task['spec'].get('gpus'):raise ValueError('Worker devices differ from requested allocation')
        store.db.execute('UPDATE infra_allocations SET allocation_json=? WHERE id=?',(dump(allocation),attempt))
    fingerprint = hashlib.sha256(dump(body).encode()).hexdigest()
    prior = store.db.execute('SELECT content_sha256 FROM infra_progress WHERE attempt_id=?',(attempt,)).fetchone()
    if prior and prior[0] == fingerprint:return False
    measurements = body.get('evaluations',[])
    # Missing work is allowed in progress; schema, sample membership and types are not.
    store._validate_result(task,{'outcome':'infra_error','evaluations':measurements,'usage':body.get('usage',[])})
    with store.transaction():
        inserted=0
        for item in measurements:
            key=(attempt,task['candidate_id'],task['scope'],item['model'],item['split'],item['episode_id'])
            row=store.db.execute('SELECT valid,success,metrics,failure FROM evaluations WHERE '
                                 'attempt_id=? AND candidate_id=? AND scope=? AND model=? AND split=? AND episode_id=?',key).fetchone()
            values=(int(item['valid']),int(item['success']) if item.get('success') is not None else None,
                    dump(item.get('metrics',{})),dump(item.get('failure')) if item.get('failure') else None)
            if row:
                if tuple(row)!=values:raise ValueError('Incremental evaluation conflicts with a recorded measurement')
                continue
            store.db.execute('INSERT INTO evaluations(task_id,attempt_id,candidate_id,scope,model,split,episode_id,valid,success,metrics,failure,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
                             (task['id'],*key,*values,time.time()))
            inserted+=1
        for i,item in enumerate(body.get('usage',[])):
            store.db.execute('INSERT OR IGNORE INTO usage VALUES(?,?,?,?,?,?,?,?)',
                (attempt+':'+str(item.get('id',i)),attempt,item.get('provider','unknown'),item.get('model','unknown'),
                 item.get('input_tokens'),item.get('output_tokens'),item.get('cached_input_tokens'),item.get('cost_cny')))
        infra=body.get('infra',{})
        for worker in infra.get('workers',[]):
            identifier=attempt+':'+str(worker.get('id',worker.get('lane_id','unknown')))
            store.db.execute('INSERT INTO infra_workers VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,updated_at=excluded.updated_at',
                             (identifier,attempt,dump(worker),time.time()))
        store.db.execute('INSERT INTO infra_progress VALUES(?,?,?,?) ON CONFLICT(attempt_id) DO UPDATE SET content_sha256=excluded.content_sha256,body=excluded.body,updated_at=excluded.updated_at',
                         (attempt,fingerprint,dump({'infra':infra,'episodes_completed':len(body.get('episodes',[]))}),time.time()))
        if inserted:store.event('infra_episode_results',task['id'],attempt_id=attempt,measurements=inserted)
    return bool(inserted)


def projection(store, config):
    if not enabled(config):return {'enabled':False}
    exists=store.db.execute("SELECT 1 FROM sqlite_master WHERE name='infra_allocations'").fetchone()
    allocations=[dict(r) for r in store.db.execute('SELECT * FROM infra_allocations')] if exists else []
    active=[r for r in allocations if not r['released']]
    pending=[r for r in active if r['state'] in {'preparing','PUBLISHING','READY_TO_SUBMIT','SUBMITTING','PENDING','QUEUED','SCHEDULED','CREATED','INITIALIZING'}]
    unknown=[r for r in active if r not in pending and not r.get('allocation_json')]
    progress=[json.loads(r[0]) for r in store.db.execute('SELECT body FROM infra_progress')] if exists else []
    workers=[json.loads(r[0]) for r in store.db.execute('SELECT w.body FROM infra_workers w JOIN infra_allocations a ON a.id=w.allocation_id WHERE a.released=0')] if exists else []
    live=[json.loads(r[0]).get('infra',{}) for r in store.db.execute('SELECT p.body FROM infra_progress p JOIN infra_allocations a ON a.id=p.attempt_id WHERE a.released=0')] if exists else []
    providers={}
    for capacity in live:
        for name,values in capacity.get('providers',{}).items():
            total=providers.setdefault(name,{'scope':'active_allocations','active':0,'limit':0,'waiting':0})
            for key in ('active','limit','waiting'):total[key]+=values.get(key,0)
    tasks=store.tasks()
    return {'enabled':True,'backend':'soarlab-rsi-infra/md_ai_kit','allocations':allocations,
            'workers':workers,'queued':sum(t['state']=='ready' and t['spec'].get('gpus',0)>0 for t in tasks),
            'reserved_gpus':sum(r['requested_gpus'] for r in active),
            'pending_gpus':sum(r['requested_gpus'] for r in pending),'pending_jobs':len(pending),
            'allocated_gpus':None if unknown else sum(json.loads(r['allocation_json']).get('gpus',0) for r in active if r.get('allocation_json')),
            'allocation_metering':'unknown' if unknown else 'recorded',
            'active_episodes':sum(row.get('active_episodes',0) for row in live),'providers':providers,
            'latest_capacity':[p.get('infra',{}) for p in progress[-8:]],
            'episode_results':sum(p.get('episodes_completed',0) for p in progress)}
