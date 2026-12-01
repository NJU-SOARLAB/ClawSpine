import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from tools.self_evolution.controller import initialize
from tools.self_evolution.fresh_run import assert_quiescent, render, activate_memory
from tools.self_evolution.store import Store
from tools.self_evolution.system import validate, plan, install, load, save, main, record_health, refresh_published_helpers, UNITS


class SystemEntryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.root = self.base / 'run'
        self.source = self.base / 'source'
        (self.source / 'tools/self_evolution').mkdir(parents=True)
        (self.source / 'tools/self_evolution/native_service.py').touch()
        self.dashboard = self.source / 'tools/self-evolution-dashboard'
        for name in ('src/server.mjs', 'dist/index.html'):
            path = self.dashboard / name;path.parent.mkdir(parents=True, exist_ok=True);path.touch()
        self.ai = self.base / 'ai.toml'
        initialize(self.root, {'id': 'fresh-fixture', 'search': {'enabled': False},
                              'controller_command': {'python': '/usr/bin/python3', 'cwd': str(self.source), 'module': 'tools.self_evolution'}})
        cfg = json.loads((self.root / 'evolution.json').read_text())
        cfg.update(ai_routes_file=str(self.ai), agent_native={'workspace': str(self.source)})
        (self.root / 'evolution.json').write_text(json.dumps(cfg))
        self.config = {'schema': 'clawspine.system.v1', 'ai_routes_file': str(self.ai),
                       'active': {'run_id': 'fresh-fixture', 'run_root': str(self.root), 'source_root': str(self.source), 'dashboard_root': str(self.dashboard)},
                       'binaries': {'python': '/usr/bin/python3', 'node': '/usr/bin/node'},
                       'dashboard': {'port': 8895, 'alternate_port': 8908}}
        self.path = self.base / 'system.toml';save(self.path, self.config)

    def edit_run(self, **values):
        path = self.root / 'evolution.json'
        cfg = json.loads(path.read_text());cfg.update(values);path.write_text(json.dumps(cfg))

    def test_publication_refreshes_only_live_owned_auxiliary_bindings(self):
        from types import SimpleNamespace
        self.edit_run(system_config_file=str(self.path))
        rows=[]
        for role in ('controller','dashboard','monitor','accounting'):
            rows.append({'role':role,'unit':UNITS[role],'state':'active','unified_entry':True,
                'process_run_root':str(self.root),'process_cwd':'old','cwd':'new'})
        rows.extend([{**rows[-1],'state':'inactive'}, {**rows[-1],'process_run_root':'another-run'}])
        with patch('tools.self_evolution.system.doctor',return_value={'services':rows}),patch('tools.self_evolution.system.systemctl',return_value=SimpleNamespace(returncode=0)) as call:
            result=refresh_published_helpers(self.root)
        self.assertEqual([r['role'] for r in result['requested']],['monitor','accounting'])
        self.assertEqual(call.call_count,2)
        self.assertTrue(all(c.args[0:2]==('--no-block','try-restart') for c in call.call_args_list))

    def test_publication_cannot_refresh_another_active_site_or_implicit_defaults(self):
        with patch('tools.self_evolution.system.systemctl') as call:
            self.assertEqual(refresh_published_helpers(self.root)['status'],'not_site_managed')
            self.edit_run(system_config_file=str(self.path))
            self.config['active']['run_root']=str(self.base/'different');save(self.path,self.config)
            self.assertEqual(refresh_published_helpers(self.root)['status'],'another_active_run')
            call.assert_not_called()

    def test_all_service_plans_derive_same_run_and_dynamic_revision(self):
        for role in UNITS:
            if role == 'accounting':continue
            p = plan(self.config, role)
            self.assertEqual(p['run_root'], str(self.root))
            self.assertEqual(p['env']['CLAWSPINE_RUN_ID'], 'fresh-fixture')
        revision = self.root / 'runtime-revisions/new'
        (revision / 'tools/self_evolution').mkdir(parents=True)
        (revision / 'tools/self_evolution/native_service.py').touch()
        self.edit_run(controller_command={'cwd': str(revision), 'module': 'tools.self_evolution'})
        self.assertEqual(plan(self.config, 'heartbeat')['cwd'], str(revision))
        self.assertIn(str(revision), plan(self.config, 'replays')['argv'][1])

    def test_wrong_run_id_revision_monitor_and_probe_are_rejected(self):
        cases = [{'id': 'old-run'},
                 {'controller_command': {'cwd': '/old/source', 'module': 'tools.self_evolution'}},
                 {'dashboard_monitor': {'output_dir': '/old/reports'}},
                 {'integrity_monitor': {'argv': ['node', 'check', '--run-root', '/old']}}]
        original = (self.root / 'evolution.json').read_bytes()
        for values in cases:
            with self.subTest(values=values):
                (self.root / 'evolution.json').write_bytes(original)
                self.edit_run(**values)
                with self.assertRaises(ValueError):validate(self.config)

    def test_site_codex_binding_survives_node_bin_path_precedence(self):
        from tools.self_evolution.worker import Execution
        binary=self.base/'bin/codex';binary.parent.mkdir();binary.write_text('#!/bin/sh\nexit 0\n');binary.chmod(0o755)
        self.config['binaries']['codex']=str(binary)
        for role in ('controller','dashboard','heartbeat'):
            env=plan(self.config,role)['env']
            self.assertEqual(env['CLAWSPINE_CODEX_BINARY'],str(binary))
            for flags in ({'native_controller':True},{'native_research':True},{'conversation':True,'read_only_side':True},{}):
                with self.subTest(role=role,flags=flags),patch.dict('os.environ',env):
                    ex=Execution({'kind':'codex','prompt':'Fixture',**flags},self.base/'attempt')
                    ex._result_file=self.base/'result.json'
                    self.assertEqual(ex._command()[0],str(binary))
        self.config['binaries']['codex']='relative/codex'
        with self.assertRaisesRegex(ValueError,'absolute path'):plan(self.config,'controller')

    def test_accounting_rejects_another_run(self):
        path = self.base / 'accounting.json';path.write_text(json.dumps({'owner_run_root': '/old/run'}))
        self.config['active']['accounting_config'] = str(path)
        with self.assertRaisesRegex(ValueError, 'accounting'):plan(self.config, 'accounting')

    def test_dashboard_release_cannot_silently_belong_to_another_campaign(self):
        with tempfile.TemporaryDirectory() as old:
            other = Path(old)
            for name in ('src/server.mjs', 'dist/index.html'):
                p = other / name;p.parent.mkdir(parents=True, exist_ok=True);p.touch()
            self.config['active']['dashboard_root'] = str(other)
            with self.assertRaisesRegex(ValueError, 'another campaign'):validate(self.config)

    def test_override_layers_are_archived_not_deleted_and_no_run_path_in_units(self):
        units = self.base / 'units';units.mkdir()
        old = units / (UNITS['dashboard'] + '.d');old.mkdir()
        (old / 'zzzzz-old.conf').write_text('old path')
        result = install(self.config, self.path, units)
        self.assertEqual((Path(result['archive']) / old.name / 'zzzzz-old.conf').read_text(), 'old path')
        self.assertFalse(old.exists())
        for role, name in UNITS.items():
            text = (units / name).read_text()
            self.assertIn(str(self.path), text)
            self.assertNotIn(str(self.root), text)
            self.assertIn('"serve" "' + role + '"', text)

    def test_active_run_cannot_be_replaced(self):
        with self.assertRaisesRegex(ValueError, 'still active'):assert_quiescent(self.config)
        with patch('tools.self_evolution.fresh_run.prepare') as prepare:
            self.assertEqual(main(['--config', str(self.path), 'start', '--fresh']), 1)
            prepare.assert_not_called()

    def test_finished_but_uncertain_remote_release_cannot_be_replaced(self):
        store = Store(self.root)
        tid = store.enqueue('coordination', {'kind': 'command', 'gpus': 0, 'argv': ['/bin/true'], 'timeout_seconds': 1})
        claimed = store.claim('test', {'max_workers': 2, 'max_gpus': 0})
        store.finish(tid, claimed['attempt_id'], {'outcome': 'completed', 'release': {}})
        with store.transaction():
            store.db.execute('UPDATE tasks SET spec=? WHERE id=?', (json.dumps({'kind': 'mdak'}), tid))
            store.set_meta('status', 'finished')
        store.close()
        with self.assertRaisesRegex(ValueError, 'unconfirmed'):assert_quiescent(self.config)
        store = Store(self.root)
        with store.transaction():store.set_meta('remote_reconciliation:' + claimed['attempt_id'], {'terminal': True})
        store.close()
        assert_quiescent(self.config)

    def test_prepare_only_does_not_activate_or_install(self):
        prepared = {**self.config, 'active': {**self.config['active'], 'run_root': str(self.base / 'new/navigation')}}
        with patch('tools.self_evolution.fresh_run.prepare', return_value=prepared), \
             patch('tools.self_evolution.fresh_run.activate_memory') as activate, \
             patch('tools.self_evolution.system.systemctl') as systemctl:
            self.assertEqual(main(['--config', str(self.path), 'start', '--fresh', '--prepare-only']), 0)
            activate.assert_not_called();systemctl.assert_not_called()
        self.assertEqual(load(self.path)['active']['run_root'], str(self.root))

    def test_fresh_task_selects_execution_template_and_copies_independent_profile(self):
        from tools.self_evolution.fresh_run import prepare
        from tools.self_evolution.tests.test_task_profile import write_profile_fixture
        from tools.self_evolution.task_profile import snapshot, tomllib
        from tools.self_evolution.ai_routes import toml_text
        fixture = write_profile_fixture(self.base/'task-inputs')
        task_file = Path(fixture['task_profile_file']);profile = tomllib.loads(task_file.read_text())
        template = Path(profile['execution_template']);template.mkdir()
        raw = {'agent_native':{},'search':{'enabled':False,**fixture['search']}}
        (template/'evolution.template.json').write_text(json.dumps(raw))
        selected = {**self.config,'fresh':{'task_profile_file':str(task_file),
            'source_root':str(self.source),'template':str(self.base/'wrong-template'),
            'runs_dir':str(self.base/'runs'),'remote_runs_dir':'/shared/runs'}}
        original = task_file.read_bytes()
        def build(*args,**kwargs):
            output = Path(kwargs['cwd'])/'dist';output.mkdir();(output/'index.html').touch()
        with patch('tools.self_evolution.ai_routes.effective_config',side_effect=lambda value:value), \
             patch('tools.self_evolution.native_deployment.publish'), \
             patch('subprocess.run',side_effect=build):
            result = prepare(selected,name='fresh-task')
        run = Path(result['active']['run_root']);config = json.loads((run/'evolution.json').read_text())
        captured = Path(config['task_profile_file'])
        self.assertEqual(captured,run.parent/'task.toml');self.assertEqual(captured.read_bytes(),original)
        expected = snapshot(config)
        task_file.write_text(toml_text({**profile,'meta_instruction':'Changed future task'}))
        self.assertEqual(snapshot(config),expected)
        for scope, settings in raw['search']['scopes'].items():
            self.assertEqual(config['search']['scopes'][scope]['episodes'],settings['episodes'])
            self.assertEqual(config['search']['scopes'][scope]['executor'],settings['executor'])
        self.assertEqual(load(run.parent/'system.toml')['active']['run_id'],'fresh-task')

    def test_template_render_preserves_worker_variables_rejects_unknown_launch_variable(self):
        self.assertEqual(render('@RUN_ROOT@/attempts/{attempt_id}', {'RUN_ROOT': '/new'}), '/new/attempts/{attempt_id}')
        with self.assertRaises(ValueError):render('@TYPO@/state', {})

    def test_health_change_wakes_once_and_records_recovery(self):
        report = {'issues': ['replays: wrong run'], 'run_id': 'fresh-fixture'}
        record_health(self.root, report);record_health(self.root, report)
        record_health(self.root, {**report, 'issues': []})
        store = Store(self.root)
        self.assertEqual(store.db.execute("SELECT count(*) FROM events WHERE type='native_wake'").fetchone()[0], 2)
        store.close()

    def memory_fixture(self):
        journal = self.base / 'provider-usage.jsonl';journal.write_text('{"component":"long_term_memory"}\n')
        owner = self.base / 'memory-owner.json';owner.write_text('{"generation":"old"}')
        (self.root.parent / 'memory.json').write_text('{}')
        self.config['shared'] = {'memory_journal': str(journal), 'memory_journal_id': 'fixture', 'memory_owner_file': str(owner)}
        return journal, owner

    def test_new_memory_usage_starts_after_old_journal_without_importing_it(self):
        journal, owner = self.memory_fixture()
        activate_memory(self.config)
        cfg = json.loads(Path(self.config['active']['accounting_config']).read_text())
        self.assertEqual(cfg['start_offset'], journal.stat().st_size)
        self.assertEqual(json.loads(owner.read_text())['owner_run_root'], str(self.root))
        with sqlite3.connect(self.root / 'state.sqlite') as db:
            self.assertEqual(db.execute('SELECT count(*) FROM usage').fetchone()[0], 0)

    def test_failed_memory_activation_restores_previous_owner(self):
        _, owner = self.memory_fixture()
        with patch('tools.self_evolution.memory_accounting.sync_current', side_effect=ValueError('bad binding')):
            with self.assertRaises(ValueError):activate_memory(self.config)
        self.assertEqual(json.loads(owner.read_text()), {'generation': 'old'})


if __name__ == '__main__':unittest.main()
