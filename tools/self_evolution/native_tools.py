"""Small tools used by the native owner. Operations persist receipts before returning."""
import argparse
import json
import os
from pathlib import Path
import sys
import time
import uuid
from .store import dump
from .native_controller import KEY
from .wait_contract import validate_wait


def parser(commands):
    p = commands.add_parser('native-tools', help=__doc__)
    sub = p.add_subparsers(dest='native_command', required=True)
    p = sub.add_parser('inspect');p.add_argument('--task')
    p = sub.add_parser('smoke-review', help='Record the current Codex owner review of a saved, released smoke body; never executes the robot')
    p.add_argument('--task', required=True);p.add_argument('--attempt', required=True)
    p.add_argument('--review', required=True);p.add_argument('--recovered-body')
    p.add_argument('--turn', default=os.environ.get('SELF_EVOLUTION_TURN_ID'))
    p = sub.add_parser('smoke-recollect', help='Recollect a terminal smoke from its existing job and save evidence; no GPU submission or model call')
    p.add_argument('--task', required=True);p.add_argument('--attempt', required=True)
    p.add_argument('--reason', required=True);p.add_argument('--timeout-seconds', type=float, default=180)
    p = sub.add_parser('recover-result', help='Import a saved released remote evaluation without rerunning it')
    p.add_argument('--task',required=True);p.add_argument('--attempt',required=True);p.add_argument('--result',required=True)
    p.add_argument('--turn',default=os.environ.get('SELF_EVOLUTION_TURN_ID'))
    for mode in ('wait','continue','complete'):
        p = sub.add_parser(mode);p.add_argument('--turn', default=os.environ.get('SELF_EVOLUTION_TURN_ID'))
        p.add_argument('--reason', required=True);p.add_argument('--task', action='append', default=[])
        if mode == 'wait':
            p.add_argument('--seconds', type=float)
            p.add_argument('--wait-for', choices=['external', 'operator'])
            p.add_argument('--scope')
            p.add_argument('--needed-action')
    p = sub.add_parser('cancel');p.add_argument('--task', required=True);p.add_argument('--reason', required=True)
    p = sub.add_parser('wake');p.add_argument('--reason', required=True)
    sub.add_parser('capacity-status', help='Read the site execution target, candidate plans and measured overhead')
    p = sub.add_parser('capacity-plan', help='Record an evidence-backed capacity plan for future candidate jobs')
    p.add_argument('--candidate', required=True)
    p.add_argument('--gpus-per-job', type=int, required=True)
    for flag in ('active-episodes', 'batch-size', 'provider-limit'):
        p.add_argument('--' + flag, type=int)
    p.add_argument('--reason', required=True);p.add_argument('--module-overhead', required=True)
    p.add_argument('--resource-observation', default='')
    p.add_argument('--evidence-task', action='append', default=[])
    p.add_argument('--review-after-jobs', type=int)
    p = sub.add_parser('rotate');p.add_argument('--reason', required=True)
    p = sub.add_parser('deploy');p.add_argument('--spec', required=True);p.add_argument('--key', required=True)
    p = sub.add_parser('research', help='Ask the independent historical review and proposal Codex; no robot execution')
    p.add_argument('--request', required=True);p.add_argument('--key', required=True)
    p.add_argument('--scope', action='append', default=None)
    p = sub.add_parser('evaluate-version', help='Schedule the same algorithm artifact across every required benchmark')
    p.add_argument('--candidate',required=True);p.add_argument('--key',required=True)
    p = sub.add_parser('select-version', help='Record which shared algorithm version owns the current workflow')
    p.add_argument('--candidate',required=True);p.add_argument('--reason',required=True)
    p = sub.add_parser('close-version', help='Reject/supersede a version explicitly; retain measurements and failures')
    p.add_argument('--candidate',required=True);p.add_argument('--reason',required=True)
    p.add_argument('--disposition',choices=['rejected','superseded'],required=True)

    p = sub.add_parser('tree-import', help='Import all suggestions from a completed research task')
    p.add_argument('--task', required=True)
    sub.add_parser('tree-status', help='Read the shared tree, proposals and all candidate coverage')
    p = sub.add_parser('tree-plan', help='Suggest several tree actions without dispatching')
    p.add_argument('--max-actions', type=int, default=2);p.add_argument('--output')
    p = sub.add_parser('tree-accept', help='Accept/resume a concrete saved plan and enqueue its actions')
    p.add_argument('--plan', required=True);p.add_argument('--key', required=True);p.add_argument('--reason', required=True)
    p = sub.add_parser('tree-proposal', help='Record a proposal disposition and optional explicit source parent')
    p.add_argument('--proposal', required=True);p.add_argument('--state', required=True, choices=['proposed','accepted','deferred','rejected','blocked'])
    p.add_argument('--reason', required=True);p.add_argument('--parent')
    p = sub.add_parser('tree-implement', help='Implement one accepted shared proposal in an independent workspace')
    p.add_argument('--proposal', required=True);p.add_argument('--reason', required=True)
    p = sub.add_parser('tree-materialize', help='Reconcile a finished implementation with its frozen candidate')
    p.add_argument('--task', required=True)
    p = sub.add_parser('tree-resume-implementation', help='Continue a released cancelled local implementation on the current outer route; preserve prior attempts')
    p.add_argument('--task', required=True);p.add_argument('--reason', required=True)
    p = sub.add_parser('tree-adopt', help='Validate and recover only the original released implementation artifact; preserve its failure')
    p.add_argument('--proposal', required=True);p.add_argument('--reason', required=True)
    p = sub.add_parser('tree-retry-missing', help='Explicitly queue only missing samples from a released infrastructure-failed evaluation')
    p.add_argument('--task', required=True);p.add_argument('--reason', required=True)
    p = sub.add_parser('tree-restore-unstarted', help='Restore the same cancelled, never-executed measurement after equivalent prerequisites are satisfied')
    p.add_argument('--task', required=True);p.add_argument('--reason', required=True)
    p = sub.add_parser('enqueue-stage', help='Enqueue a fixed-cohort prefix; selection is explicit and needs full DEV')
    p.add_argument('--candidate', required=True);p.add_argument('--key', required=True)
    p.add_argument('--split', choices=['dev','selection'], default='dev');p.add_argument('--target', type=int)
    p.add_argument('--scope', help='Dispatch DEV only for this required benchmark; shared bindings remain unchanged')
    p.add_argument('--gpus-per-job', type=int);p.add_argument('--batch-size', type=int);p.add_argument('--active-episodes', type=int)
    p = sub.add_parser('tree-node', help='Record active/dormant branch status')
    p.add_argument('--candidate', required=True);p.add_argument('--state', choices=['active','dormant'], required=True);p.add_argument('--reason', required=True)
    p = sub.add_parser('tree-champion', help='Choose a measured champion independently of page focus')
    p.add_argument('--candidate', required=True);p.add_argument('--reason', required=True)
    p = sub.add_parser('tree-shortlist', help='Freeze final candidates after full DEV; close further design before selection')
    p.add_argument('--candidate', action='append', required=True);p.add_argument('--reason', required=True)


def run(store, args):
    command = args.native_command
    if command in {'capacity-status', 'capacity-plan'}:
        from . import capacity_policy
        config = json.loads((store.root / 'evolution.json').read_text())
        if command == 'capacity-status':return capacity_policy.projection(store, config)
        return capacity_policy.adjust(store, config, args.candidate,
            gpus_per_job=args.gpus_per_job, active_episodes=args.active_episodes,
            batch_size=args.batch_size, provider_limit=args.provider_limit,
            reason=args.reason, module_overhead=args.module_overhead,
            resource_observation=args.resource_observation,
            evidence_tasks=args.evidence_task, review_after_jobs=args.review_after_jobs)
    if command.startswith('tree-') or command == 'enqueue-stage':
        from .ai_routes import effective_config
        from . import tree_search as tree
        config = effective_config(json.loads((store.root / 'evolution.json').read_text()))
        if not tree.enabled(config):raise ValueError('Shared tree search is not enabled')
        if command == 'tree-status':return tree.projection(store, config)
        if command == 'tree-import':return tree.import_review(store, config, args.task)
        if command == 'tree-proposal':return tree.set_proposal(store, config, args.proposal, args.state, args.reason, args.parent)
        if command == 'tree-implement':return tree.implement(store, config, args.proposal, args.reason)
        if command == 'tree-materialize':return tree.materialize(store, config, args.task)
        if command == 'tree-adopt':return tree.adopt(store, config, args.proposal, args.reason)
        if command == 'tree-retry-missing':return tree.retry_missing(store, config, args.task, args.reason)
        if command == 'tree-restore-unstarted':return tree.restore_unstarted(store, config, args.task, args.reason)
        if command == 'tree-plan':
            result = tree.plan(store, config, args.max_actions)
            if args.output:
                path = Path(args.output).expanduser();path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n')
            return result
        if command == 'tree-accept':return tree.accept_plan(store, config, json.loads(Path(args.plan).read_text()), args.key, args.reason)
        if command == 'enqueue-stage':
            from .algorithm_coverage import enqueue_stage
            return enqueue_stage(store, config, args.candidate, args.key, split=args.split, target_count=args.target,
                gpus_per_job=args.gpus_per_job, batch_size=args.batch_size, active_episodes=args.active_episodes, scope=args.scope)
        if command == 'tree-resume-implementation':return tree.resume_implementation_route(store, config, args.task, args.reason)
        if command == 'tree-node':return tree.set_node(store, config, args.candidate, args.state, args.reason)
        if command == 'tree-champion':return tree.set_champion(store, config, args.candidate, args.reason)
        if command == 'tree-shortlist':
            from .pipeline import freeze_shortlist
            return freeze_shortlist(store, config, args.candidate, args.reason)
    if command in {'evaluate-version','select-version','close-version'}:
        from .ai_routes import effective_config
        from .candidate_scope import is_shared, required_scopes, candidate_scopes
        from .algorithm_coverage import enqueue_evaluations
        config=effective_config(json.loads((store.root/'evolution.json').read_text()))
        if not is_shared(config):raise ValueError('This run has no shared algorithm contract')
        candidate=next((c for c in store.candidates() if c['id']==args.candidate),None)
        if not candidate or set(candidate_scopes(store,candidate))!=set(required_scopes(config)):
            raise ValueError('Version must have bindings for every required benchmark')
        if command=='evaluate-version':
            if config.get('tree_search',{}).get('enabled'):
                raise ValueError('Tree mode uses enqueue-stage for DEV; selection is a separate explicit nomination')
            return enqueue_evaluations(store,config,args.candidate,args.key)
        if not args.reason.strip():raise ValueError('Version decision requires a concrete reason')
        if command=='select-version':
            if candidate['status'] in {'rejected','superseded','retired'}:raise ValueError('Closed version cannot become current')
            with store.transaction():
                store.set_meta('current_algorithm_candidate',args.candidate)
                store.event('algorithm_version_selected',candidate_id=args.candidate,reason=args.reason)
            return {'candidate_id':args.candidate,'state':'selected','reason':args.reason}
        from .pipeline import enabled as pipeline_enabled
        if pipeline_enabled(config) and args.candidate == config['algorithm']['baseline_candidate_id']:
            raise ValueError('Mandatory baseline cannot be closed or superseded inside this campaign')
        active=[t for t in store.tasks() if t['candidate_id']==args.candidate and t['state']=='running']
        if active:raise ValueError('Finish or explicitly cancel running work before closing its version')
        with store.transaction():
            store.db.execute('UPDATE candidates SET status=? WHERE id=?',(args.disposition,args.candidate))
            cancelled=[]
            for task in store.tasks():
                if task['candidate_id']==args.candidate and task['state']=='ready' and task['attempts']==0:
                    store.db.execute("UPDATE tasks SET state='cancelled',updated_at=? WHERE id=?",(time.time(),task['id']))
                    store.event('task_cancelled',task['id'],reason='Version explicitly '+args.disposition+': '+args.reason)
                    cancelled.append(task['id'])
            decision={'candidate_id':args.candidate,'disposition':args.disposition,'reason':args.reason,'at':time.time(),'cancelled_unstarted_tasks':cancelled}
            store.set_meta('algorithm_decision:'+args.candidate,decision)
            store.event('algorithm_version_closed',**decision)
        return decision
    if command == 'research':
        from .ai_routes import effective_config
        from .research import enqueue
        config = effective_config(json.loads((store.root / 'evolution.json').read_text()))
        return enqueue(store, config, args.request, args.key, scopes=args.scope)
    if command == 'smoke-review':
        from .smoke_recovery import record_review
        return record_review(store, args.task, args.attempt, args.turn,
                             os.environ.get('CODEX_THREAD_ID'), json.loads(Path(args.review).read_text()), getattr(args,'recovered_body',None))
    if command == 'recover-result':
        from .collected_result_recovery import record_result
        return record_result(store,args.task,args.attempt,args.turn,os.environ.get('CODEX_THREAD_ID'),args.result)
    if command == 'smoke-recollect':
        from .smoke_recovery import recollect_body
        return recollect_body(store, args.task, args.attempt, args.reason, timeout_seconds=args.timeout_seconds)
    if command == 'inspect':
        from .pipeline import seal_selection
        config = json.loads((store.root / 'evolution.json').read_text())
        if args.task:
            task = store.task(args.task)
            if not task:raise ValueError('Unknown task')
            return seal_selection(task, store, config)
        return seal_selection({'controller':store.meta(KEY), 'status':store.meta('status'), 'tasks':store.tasks()}, store, config)
    if command in {'wait','continue','complete'}:
        task = store.task(args.turn)
        if not task or task['kind'] != 'controller' or task['state'] != 'running':
            raise ValueError('Handoff must name the current running controller turn')
        for tid in args.task:
            if not store.task(tid):raise ValueError('Unknown wait task: ' + tid)
        handoff = {'mode':command, 'reason':args.reason, 'task_ids':args.task, 'recorded_at':time.time()}
        if command == 'complete':
            from .pipeline import enabled as pipeline_enabled, baseline_coverage
            config = json.loads((store.root / 'evolution.json').read_text())
            if pipeline_enabled(config) and not baseline_coverage(store, config)['coverage_complete']:
                raise ValueError('Mandatory baseline remains incomplete; record a concrete wait or stop instead')
        seconds = getattr(args, 'seconds', None)
        if seconds is not None:
            if not 0 < seconds < float('inf'):raise ValueError('Wait seconds must be finite and positive')
            handoff['wake_at'] = time.time() + seconds
        if command == 'wait':
            condition = getattr(args, 'wait_for', None)
            if condition or getattr(args, 'scope', None) or getattr(args, 'needed_action', None):
                handoff['external_dependency'] = {'kind': condition, 'scope': getattr(args, 'scope', None),
                                                 'needed_action': getattr(args, 'needed_action', None)}
            config = json.loads((store.root / 'evolution.json').read_text())
            required = bool(config.get('agent_native', {}).get('goal')) and not task['spec'].get('manual_only') and store.meta('status') not in {'paused','stopped','finished'}
            handoff = validate_wait(store, handoff, required=required)
        with store.transaction():
            store.set_meta('native_handoff:' + args.turn, handoff)
            store.event('native_handoff', args.turn, **handoff)
        return handoff
    if command == 'cancel':
        task = store.task(args.task)
        if not task:raise ValueError('Unknown task')
        with store.transaction():
            if task['state'] == 'ready':
                store.db.execute("UPDATE tasks SET state='cancelled',updated_at=? WHERE id=?", (time.time(), args.task))
                store.event('task_cancelled', args.task, reason=args.reason)
            elif task['state'] == 'running':
                pending = store.meta('task_cancel_requests', {})
                pending[args.task] = args.reason
                store.set_meta('task_cancel_requests', pending)
                store.event('task_cancel_requested', args.task, reason=args.reason)
        return {'task_id':args.task, 'state':store.task(args.task)['state'], 'cancellation_requested':True}
    if command in {'wake','rotate'}:
        with store.transaction():
            if command == 'rotate':
                state = store.meta(KEY)
                if state.get('active_turn_task_id'):raise ValueError('Rotate after the current turn has ended')
                previous = state.get('current_session_id')
                if previous:state['previous_session_ids'].append(previous)
                state.update(current_session_id=None, rotation_previous_session_id=previous, rotation_reason=args.reason)
                store.set_meta(KEY, state)
            store.event('native_wake', reason=args.reason)
        return {'status':'notified'}
    if command == 'deploy':
        spec = json.loads(Path(args.spec).read_text())
        directory = store.root / 'deployments' / uuid.uuid4().hex[:16]
        directory.mkdir(parents=True)
        spec['run_root'] = str(store.root)
        path = directory / 'spec.json';path.write_text(json.dumps(spec, ensure_ascii=False, indent=2))
        tid = store.enqueue('deployment', {'kind':'command', 'gpus':0, 'native_deployment':True,
            'cwd':str(Path(__file__).resolve().parents[2]),
            'argv':[sys.executable, '-m', 'tools.self_evolution.native_deployment', '--spec', str(path)],
            'timeout_seconds':spec.get('timeout_seconds', 300), 'require_result':True},
            dedupe_key='native-deployment:' + args.key, priority=90, max_attempts=1)
        return {'task_id':tid, 'spec_file':str(path), 'status':'queued_after_local_work_and_cloud_handoff'}
    raise ValueError('Unknown native tool')
