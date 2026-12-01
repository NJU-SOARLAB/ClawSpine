"""Capability isolation for optional read-only operator consultation processes."""
import json
import os
from pathlib import Path
import shutil


def _toml(value):
    if isinstance(value,dict):return '{'+','.join(json.dumps(str(k))+ ' = '+_toml(v) for k,v in value.items())+'}'
    if isinstance(value,list):return '['+','.join(_toml(v) for v in value)+']'
    if isinstance(value,(str,bool,int,float)):return json.dumps(value)
    raise ValueError('Unsupported provider configuration value')


def prepare(spec, episode_dir, private_dir, env):
    """Use only provider credentials, never inherited MCP/hooks/plugins or sessions.

    The private config lives in the execution's temporary directory and is removed
    on release. The caller applies an OS-level read-only mount namespace as well.
    """
    if not shutil.which('bwrap'):raise RuntimeError('Read-only side consultation requires bwrap')
    try:import tomllib
    except ImportError:import tomli as tomllib
    source=Path(env.get('CODEX_HOME',str(Path.home()/'.codex')))
    config=tomllib.loads((source/'config.toml').read_text())
    profile=spec.get('profile','krill')
    selected=config.get('profiles',{}).get(profile,{})
    profile_file=source/(profile+'.config.toml')
    if profile_file.is_file():selected=tomllib.loads(profile_file.read_text())
    provider=selected.get('model_provider') or config.get('model_provider') or spec.get('provider','krill')
    if spec.get('provider') and provider != spec['provider']:
        raise ValueError('Side profile provider differs from the task binding')
    provider_config={**config.get('model_providers',{}).get(provider,{}),**selected.get('model_providers',{}).get(provider,{})}
    if not provider_config:raise ValueError('Side consultation provider configuration unavailable')
    spec['_resolved_provider'] = provider
    key_env=provider_config.get('env_key')
    pool_configured='ai_routes_file' in selected
    pool_file=selected.get('ai_routes_file')
    if pool_configured:
        from .ai_routes import load_private, select_key
        if not isinstance(pool_file,str) or not pool_file.strip():raise ValueError('AI routes file must be a nonempty path')
        path=Path(pool_file).expanduser()
        if not path.is_absolute():raise ValueError('AI routes file must be absolute')
        pool=load_private(path)
        route=pool.get('routes',{}).get(selected.get('ai_routes_route','recovery'))
        if (not isinstance(route,dict) or route.get('provider')!=provider or
                route.get('model')!=spec.get('model')):
            raise ValueError('AI pool route differs from the side task model/provider')
        if route.get('profile',profile)!=profile:
            raise ValueError('AI pool route differs from the side profile')
        effort=spec.get('reasoning_effort','high')
        if (route.get('reasoning_effort',effort)!=effort or
                selected.get('model_reasoning_effort',effort)!=effort or
                selected.get('model',spec.get('model'))!=spec.get('model')):
            raise ValueError('AI pool, profile and side task model settings differ')
        binding=select_key(pool,provider,spec['model'])
        if provider_config.get('base_url','').rstrip('/')!=binding['base_url'].rstrip('/'):
            raise ValueError('AI pool endpoint differs from the side profile')
        if not isinstance(key_env,str) or not key_env or any(c in key_env for c in '=\x00\r\n'):
            raise ValueError('AI pool profile needs a credential environment name')
        headers=[*provider_config.get('http_headers',{}),*provider_config.get('env_http_headers',{})]
        if (provider_config.get('requires_openai_auth') or provider_config.get('auth') or
                provider_config.get('experimental_bearer_token') or
                any(name.lower() in {'authorization','x-api-key','api-key'} for name in headers)):
            raise ValueError('AI pool profile must use only its credential environment binding')
        # Pool selection is explicit configuration, so a stale inherited value
        # or older provider_env_file must not silently choose another account.
        env[key_env]=binding['api_key']
        spec['_credential_key_id']=binding['key_id']
    if key_env:spec['_credential_env_key']=key_env
    # Optional private provider file for services which do not inherit a login shell.
    # Only the selected key is read; no source or evaluation data receives it.
    key_file=selected.get('provider_env_file')
    if not pool_configured and key_env and not env.get(key_env) and key_file:
        path=Path(key_file).expanduser()
        if not path.is_absolute() or path.stat().st_mode & 0o077:
            raise ValueError('Provider environment file must be private and absolute')
        import shlex
        for line in path.read_text().splitlines():
            line=line.strip()
            if line.startswith('export '):line=line[7:]
            name,sep,value=line.partition('=')
            if sep and name.strip()==key_env:
                parsed=shlex.split(value,comments=True)
                if len(parsed)!=1:raise ValueError('Invalid provider credential reference')
                env[key_env]=parsed[0];break
    if key_env and not env.get(key_env):raise ValueError('Side provider credential unavailable')
    home=Path(spec['side_codex_home']) if spec.get('side_codex_home') else private_dir/'codex-side'
    home.mkdir(mode=0o700,parents=True,exist_ok=True)
    if spec.get('fork_session_id'):
        import re
        sid=spec['fork_session_id']
        if not re.fullmatch(r'[a-fA-F0-9-]{36}',sid):raise ValueError('Invalid parent session id')
        matches=list((source/'sessions').rglob('*'+sid+'.jsonl'))
        if len(matches)!=1:raise ValueError('Controller context is unavailable for side conversation')
        target=home/matches[0].relative_to(source);target.parent.mkdir(parents=True,exist_ok=True)
        # Snapshot only complete records; the owner may still append its next event.
        raw=matches[0].read_bytes();raw=raw[:raw.rfind(b'\n')+1]
        target.write_bytes(raw);target.chmod(0o600)
    if spec.get('side_thread_id'):
        sid=spec.get('resume_session_id') or spec.get('fork_session_id')
        baseline={}
        if sid:
            matches=list((home/'sessions').rglob('*'+sid+'.jsonl'))
            if len(matches)!=1:raise ValueError('Side conversation history is unavailable')
            for line in matches[0].open():
                try:row=json.loads(line);payload=row.get('payload',{})
                except ValueError:continue
                if payload.get('type')=='token_count':
                    counts=(payload.get('info') or {}).get('total_token_usage')
                    if isinstance(counts,dict):baseline=counts
        spec['_side_usage_baseline']=baseline
    content={'model_provider':provider,'model_providers':{provider:provider_config},
        'sandbox_mode':'read-only','approval_policy':'never',
        'web_search':'disabled','mcp_servers':{},'project_doc_max_bytes':0,
        'features':{key:False for key in ('shell_tool','unified_exec','apps','plugins','hooks','multi_agent',
            'multi_agent_v2','browser_use','browser_use_external','computer_use','in_app_browser',
            'code_mode','code_mode_host','image_generation','remote_plugin','workspace_dependencies',
            'goals','view_image','default_mode_request_user_input')},
        'tools':{'view_image':False}}
    catalog=selected.get('model_catalog_json')
    if catalog:
        path=Path(catalog).expanduser()
        if not path.is_absolute():path=source/path
        # Preserve only the chosen model metadata; never import profile hooks.
        values=json.loads(path.read_text())
        models=[row for row in values.get('models',[]) if row.get('slug')==spec.get('model')]
        if not models:raise ValueError('Side model missing from its profile catalog')
        target=home/'models.json';target.write_text(json.dumps({'models':models}));target.chmod(0o600)
        content['model_catalog_json']=str(target)
    file=home/'config.toml';file.write_text('\n'.join(json.dumps(k)+' = '+_toml(v) for k,v in content.items()));file.chmod(0o600)
    # Existing auth remains an existing read-only source, never copied into facts.
    if (source/'auth.json').is_file() and not (home/'auth.json').exists():(home/'auth.json').symlink_to((source/'auth.json').resolve())
    env['CODEX_HOME']=str(home)
    env.pop('SELF_EVOLUTION_ROOT',None);env.pop('SELF_EVOLUTION_TURN_ID',None);env.pop('CODEX_THREAD_ID',None)
    cwd=private_dir/'consultation';cwd.mkdir()
    return cwd


def wrap(argv, episode_dir, private_dir, cwd, side_home=None):
    # The model process cannot write run/source/config files, signal host workers,
    # or inherit host service sockets. Only its own answer/transcript dirs are writable.
    # This container disallows mounting a new procfs inside a nested PID namespace.
    # Codex only needs current_exe for bootstrap; expose that link, never host PIDs.
    command = ['bwrap','--die-with-parent','--new-session','--unshare-pid','--ro-bind','/','/',
        '--tmpfs','/proc','--dir','/proc/self','--symlink',str(Path(shutil.which(argv[0]) or argv[0]).resolve()),'/proc/self/exe','--dev','/dev','--tmpfs','/tmp','--tmpfs','/run',
        '--bind',str(private_dir),str(private_dir),'--bind',str(episode_dir),str(episode_dir),
        '--chdir',str(cwd)]
    if side_home:command.extend(['--bind',str(side_home),str(side_home)])
    resolver=Path('/etc/resolv.conf').resolve()
    if resolver.is_relative_to('/run') and resolver.is_file():
        # /run remains isolated, but the system resolver file may live there.
        # Expose this one read-only file, not host service sockets or a fixed IP.
        command.extend(['--ro-bind',str(resolver),str(resolver)])
    return [*command,'--',*argv]
