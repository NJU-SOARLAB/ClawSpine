"""Explicit CLI: initialization never submits work; run executes the task table."""
import argparse
import json
from pathlib import Path
import signal
import sys

from .controller import Controller, initialize, watchdog
from .project import publish
from .store import Store, dump


def read(path):
    return json.loads(Path(path).read_text())


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    commands = parser.add_subparsers(dest='command', required=True)
    p = commands.add_parser('init');p.add_argument('--config', required=True)
    p = commands.add_parser('candidate');p.add_argument('--id', required=True);p.add_argument('--artifact', required=True);p.add_argument('--scope');p.add_argument('--parent');p.add_argument('--proposal', default='Seed')
    p = commands.add_parser('enqueue');p.add_argument('--kind', required=True);p.add_argument('--spec', required=True);p.add_argument('--scope', default='');p.add_argument('--candidate');p.add_argument('--depends-on', action='append', default=[]);p.add_argument('--key');p.add_argument('--max-attempts', type=int, default=2)
    p = commands.add_parser('run');p.add_argument('--until-idle', action='store_true');p.add_argument('--conversation-only', action='store_true')
    p = commands.add_parser('disable-budgets');p.add_argument('--reason', required=True)
    p = commands.add_parser('conversation');cp = p.add_subparsers(dest='conversation_command', required=True)
    cp.add_parser('list')
    cancel = cp.add_parser('cancel');cancel.add_argument('--task')
    send = cp.add_parser('send');send.add_argument('--id', required=True);send.add_argument('--text', required=True);send.add_argument('--mode', choices=['steer','side','queue'], default='steer');send.add_argument('--side-thread-id')
    p = commands.add_parser('extend');p.add_argument('--deadline', required=True);p.add_argument('--reason', required=True)
    p.add_argument('--max-gpu-hours', type=float);p.add_argument('--max-tokens', type=int);p.add_argument('--max-workers', type=int)
    p.add_argument('--disable-search', action='store_true')
    commands.add_parser('status');commands.add_parser('export');commands.add_parser('watchdog')
    p = commands.add_parser('resume');p.add_argument('task_id')
    p = commands.add_parser('stop');p.add_argument('--reason', default='operator')
    p = commands.add_parser('collect');p.add_argument('--task', required=True);p.add_argument('--attempt', required=True);p.add_argument('--result', required=True)
    p = commands.add_parser('reconcile');p.add_argument('--task', required=True);p.add_argument('--result', required=True)
    p = commands.add_parser('report');p.add_argument('--doc', required=True);p.add_argument('--interval-seconds', type=int, default=14400)
    from .native_tools import parser as native_parser
    native_parser(commands)
    args = parser.parse_args(argv)
    if args.command == 'init':
        initialize(args.root, read(args.config));print('Initialized; no work executed');return 0
    if not (args.root / 'evolution.json').exists():
        parser.error('Initialize a new v2 run; legacy data is not a writable queue')
    if args.command == 'watchdog':
        print(dump({'deadline_enforced': watchdog(args.root)}));return 0
    if args.command == 'disable-budgets':
        controller = Controller(args.root)
        try:print(dump(controller.disable_budgets(reason=args.reason)))
        finally:controller.close()
        return 0
    if args.command == 'extend':
        controller = Controller(args.root)
        try:
            print(dump(controller.extend(args.deadline, reason=args.reason, max_gpu_hours=args.max_gpu_hours,
                max_tokens=args.max_tokens, max_workers=args.max_workers, disable_search=args.disable_search)))
        finally:controller.close()
        return 0
    if args.command == 'run':
        controller = Controller(args.root, conversation_only=args.conversation_only)
        previous = signal.signal(signal.SIGTERM, lambda *_: controller.request_stop('signal'))
        previous_reload = signal.signal(signal.SIGUSR1, lambda *_: controller.request_reload())
        try:controller.run(until_idle=args.until_idle)
        finally:
            signal.signal(signal.SIGTERM, previous)
            signal.signal(signal.SIGUSR1, previous_reload)
            controller.close()
        return 0
    store = Store(args.root)
    try:
        if args.command == 'native-tools':
            from .native_tools import run
            print(dump(run(store, args)))
            publish(store, read(args.root / 'evolution.json'))
            return 0
        if args.command == 'conversation':
            from .conversation import send, messages, cancel
            result = (send(store, args.text, args.id, mode=args.mode, side_thread_id=args.side_thread_id) if args.conversation_command == 'send' else
                      cancel(store, args.task) if args.conversation_command == 'cancel' else messages(store))
            if args.conversation_command in {'send', 'cancel'}:publish(store, read(args.root / 'evolution.json'))
            print(dump(result))
            return 0
        if args.command == 'candidate':
            store.add_candidate(args.id, args.artifact, scope=args.scope, parent_id=args.parent, proposal=args.proposal)
        elif args.command == 'enqueue':
            from .controller import routed_spec
            from .ai_routes import effective_config
            config = effective_config(read(args.root / 'evolution.json'))
            spec = read(args.spec)
            if args.kind == 'evaluate' and args.scope not in read(args.root / 'evolution.json').get('search', {}).get('scopes', {}):
                parser.error('Configure the benchmark scope and its small smoke task before evaluating')
            spec = routed_spec(args.kind, spec, config)
            if args.kind in {'proposal','repair','development','analysis','research'} and spec.get('kind') == 'codex':
                from .task_profile import bind
                spec = bind(spec, config)
            print(store.enqueue(args.kind, spec, scope=args.scope, candidate_id=args.candidate, dependencies=args.depends_on, dedupe_key=args.key, max_attempts=args.max_attempts))
        elif args.command == 'resume':store.resume(args.task_id)
        elif args.command == 'stop':store.stop(args.reason)
        elif args.command == 'collect':store.finish(args.task, args.attempt, read(args.result))
        elif args.command == 'reconcile':store.reconcile(args.task, read(args.result))
        elif args.command == 'report':
            from .report import sync
            print(json.dumps(sync(store, read(args.root / 'evolution.json'), args.doc, interval_seconds=args.interval_seconds), ensure_ascii=False))
        config = read(args.root / 'evolution.json')
        result = publish(store, config)
        if args.command in {'status', 'export'}:print(json.dumps(result, ensure_ascii=False, indent=2))
    finally:store.close()
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
