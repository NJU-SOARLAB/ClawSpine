"""Tiny supervisor: restart only an explicitly published controller revision.

No model decisions, periodic prompts, new campaign or budget policy. It preserves
SQLite and the native SID; a failed startup rolls back code, never experiment data.
"""
import argparse
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
from .worker import _atomic_json


def main(argv=None):
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root',required=True,type=Path);parser.add_argument('--conversation-only',action='store_true')
    args=parser.parse_args(argv);root=args.root.resolve();stopping=False;child=None;failures=0
    def stop(*_):
        nonlocal stopping
        stopping=True
        if child and child.poll() is None:child.send_signal(signal.SIGTERM)
    previous=signal.signal(signal.SIGTERM,stop)
    try:
        while not stopping:
            cfg=json.loads((root/'evolution.json').read_text())
            command=cfg.get('controller_command',{})
            cwd=command.get('cwd',str(Path(__file__).resolve().parents[2]))
            cmd=[command.get('python',sys.executable),'-m',command.get('module','tools.self_evolution'),'--root',str(root),'run']
            if args.conversation_only:cmd.append('--conversation-only')
            launched=time.time()
            child=subprocess.Popen(cmd,cwd=cwd)
            pending=root/'native-pending-deployment.json'
            while child.poll() is None and not stopping:
                if pending.exists():
                    publication=json.loads(pending.read_text())
                    if publication['release']==str(Path(cwd).resolve()):
                        service=root/'controller-service.json'
                        try:live=json.loads(service.read_text())
                        except (OSError,ValueError):live={}
                        from .store import Store
                        observed=Store(root)
                        owner=observed.meta('native_controller',{})
                        observed.close()
                        if (live.get('pid')==child.pid and live.get('active') and
                                owner.get('loaded_source')==str(Path(cwd).resolve()) and
                                time.time()-launched>=3):
                            _atomic_json(root/'native-loaded-deployment.json', {k:v for k,v in publication.items() if k!='previous_config'} | {'loaded_at':time.time(),'pid':child.pid})
                            pending.unlink()
                            from .system import refresh_published_helpers
                            refresh=refresh_published_helpers(root)
                            _atomic_json(root/'native-helper-refresh.json',refresh)
                            observed=Store(root)
                            with observed.transaction():
                                observed.event('native_wake',reason='Published controller loaded and stable',
                                    source_sha256=publication['source_sha256'],release=publication['release'],helper_refresh=refresh)
                            observed.close()
                time.sleep(.2)
            code=child.wait()
            if stopping:break
            if pending.exists():
                publication=json.loads(pending.read_text())
                if publication['release']!=str(Path(cwd).resolve()):continue
                # Replacement never produced its startup receipt. Restore the old code.
                _atomic_json(root/'evolution.json',publication['previous_config'])
                _atomic_json(root/'native-failed-deployment.json',{k:v for k,v in publication.items() if k!='previous_config'} | {'returncode':code,'rolled_back':True})
                pending.unlink()
                from .store import Store
                store=Store(root)
                with store.transaction():store.event('native_wake',reason='Controller publication failed startup and was rolled back',returncode=code)
                store.close()
                continue
            from .store import Store
            observed=Store(root)
            stopped=observed.meta('status') in {'stopped','finished'}
            if stopped:
                observed.close();return code
            failures = 1 if time.time()-launched > 60 else failures+1
            with observed.transaction():
                state=observed.meta('native_controller',{})
                state.update(status='blocked' if failures>=3 else 'recovering',
                    last_error={'code':'EXECUTION_SERVICE_EXIT','message':'Execution service exited unexpectedly; original owner and task identities retained','returncode':code},
                    service_restart_count=failures)
                observed.set_meta('native_controller',state)
                observed.event('native_service_exit',returncode=code,restart_count=failures)
            observed.close()
            if failures>=3:return code or 1
            end=time.time()+min(60,2**failures)
            while not stopping and time.time()<end:time.sleep(.2)
    finally:signal.signal(signal.SIGTERM,previous)
    return 0

if __name__=='__main__':raise SystemExit(main())
