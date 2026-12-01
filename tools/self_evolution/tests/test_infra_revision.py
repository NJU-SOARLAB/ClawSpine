import json
from pathlib import Path
import tempfile
import time
import unittest
import subprocess
from unittest.mock import patch

from tools.self_evolution.controller import Controller, initialize
from tools.self_evolution.store import Store, utc
from tools.self_evolution.candidate import manifest, install
from tools.self_evolution.runtime_cache import closure, prepare_cache
from tools.self_evolution.evidence import export_dev
from tools.self_evolution.scheduling import expected_seconds, iteration_seconds


class InfraRevisionTests(unittest.TestCase):
    def test_declared_replicates_are_distinct_measurement_units_not_overwritten_retries(self):
        with tempfile.TemporaryDirectory() as d:
            cfg={'id':'replicates','search':{'scopes':{'r':{'model':'q','repetitions':2,'episodes':[{'episode_id':'one','instruction':'go'}],'selection':{'episodes':[{'episode_id':'two'}]}}}}}
            initialize(d,cfg)
            units=cfg['search']['scopes']['r']['episodes']
            self.assertEqual([u['episode_id'] for u in units],['one::repeat-0','one::repeat-1'])
            self.assertEqual([u['source_episode_id'] for u in units],['one','one'])
    def test_research_namespace_cannot_read_selection_canary(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);work=root/'attempt';work.mkdir();(root/'selection.private').write_text('DO_NOT_READ')
            output=subprocess.check_output(['bwrap','--ro-bind','/','/','--tmpfs',str(root),'--bind',str(work),str(work),
                '--','/usr/bin/python3','-c','from pathlib import Path;print(Path('+repr(str(root/'selection.private'))+').exists());print(Path('+repr(str(work))+').is_dir())'],text=True)
            self.assertEqual(output.splitlines(),['False','True'])
    def test_cpu_capacity_does_not_consume_gpu_slot(self):
        with tempfile.TemporaryDirectory() as d:
            initialize(d, {'id':'pools','limits':{'max_workers':1,'max_gpus':1}})
            s=Store(d)
            try:
                a=s.enqueue('proposal',{'kind':'codex','prompt':'fixture','gpus':0})
                b=s.enqueue('smoke',{'argv':['true'],'gpus':1,'timeout_seconds':2})
                limits={'max_workers':1,'max_gpus':1,'resource_classes':{'codex':1,'gpu':1}}
                self.assertEqual(s.claim('owner',limits)['id'],a)
                self.assertEqual(s.claim('owner',limits)['id'],b)
            finally:s.close()

    def test_failure_timeout_not_used_as_job_estimate(self):
        spec={'timeout_seconds':1500,'gpus':1,'batch':{'config':{'wall_seconds':300,'startup_seconds':60,'cleanup_seconds':30}},'units':[{'episode_id':'e'}]}
        self.assertEqual(expected_seconds(spec),450)
        with tempfile.TemporaryDirectory() as d:
            initialize(d, {'id':'estimate','limits':{'max_workers':1,'max_gpus':1}});s=Store(d)
            try:
                s.enqueue('smoke',{'argv':['true'],**spec})
                self.assertIsNotNone(s.claim('owner',{'max_workers':1,'max_gpus':1},time.time()+500))
            finally:s.close()

    def test_broken_symlink_detected_before_gpu_and_cache_prepares_once(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d);link=root/'link';link.symlink_to(root/'absent')
            with self.assertRaises(FileNotFoundError):closure([link])
            (root/'absent').write_text('runtime');calls=[]
            def prepare(p):calls.append(p);(p/'dep').write_text('ready')
            one=prepare_cache(root/'cache',[link],prepare);two=prepare_cache(root/'cache',[link],prepare)
            self.assertEqual(one,two);self.assertEqual(len(calls),1)
            (root/'absent').write_text('new');self.assertNotEqual(one,prepare_cache(root/'cache',[link],prepare))

    def test_candidate_code_is_copied_and_frozen(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)/'src';root.mkdir();(root/'prompt.md').write_text('Use public tools')
            (root/'module.mjs').write_text('export function apply(ctx) {}')
            (root/'candidate.json').write_text(json.dumps({'plugins':[{'id':'notes','entry':'module.mjs'}]}))
            m=manifest(root);target=Path(d)/'dest';install(root,target,m)
            self.assertEqual((target/'module.mjs').read_bytes(),(root/'module.mjs').read_bytes())
            (root/'module.mjs').write_text('changed')
            with self.assertRaisesRegex(ValueError,'changed'):install(root,target,m)

    def test_public_dev_package_excludes_private_paths_and_selection(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d)/'native.json';p.write_text(json.dumps({'binding':{'split':'dev','artifact':'/secret'},'artifacts':{'private_goal':'hidden'},'integration_evidence':{'tools':{'calls':[{'name':'observe','receipt_id':'/private/answer'}]}}}))
            target=export_dev(p,Path(d)/'public');text=target.read_text()
            self.assertNotIn('/secret',text);self.assertNotIn('/private/answer',text);self.assertNotIn('hidden',text)
            p.write_text('{"binding":{"split":"selection"}}')
            with self.assertRaises(ValueError):export_dev(p,Path(d)/'public')

    def test_tail_window_does_not_enqueue_unverifiable_proposal(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)/'run';seed=Path(d)/'seed';seed.mkdir();(seed/'prompt.md').write_text('seed')
            scope='room/qwen';settings={'model':'qwen','episodes':[{'episode_id':'e'}],
                'executor':{'argv':['true'],'timeout_seconds':20,'gpus':0},'proposal_estimated_seconds':30,
                'selection':{'baseline_id':'seed','episodes':[{'episode_id':'s'}]}}
            initialize(root,{'id':'tail','deadline':utc(time.time()+60),'limits':{'max_workers':3,'max_gpus':0},'search':{'enabled':True,'scopes':{scope:settings}}})
            c=Controller(root)
            try:
                c.store.add_candidate('seed',seed,scope=scope)
                with patch('tools.self_evolution.controller.choose',return_value={'action':'expand','candidate_id':'seed'}):
                    c.plan();c.plan()
                self.assertEqual(c.store.tasks(),[])
                self.assertEqual(c.store.db.execute("SELECT count(*) FROM events WHERE type='search_draining'").fetchone()[0],1)
            finally:c.close()

    def test_traffic_does_not_advance_search_rng(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d)/'run';seed=Path(d)/'seed';seed.mkdir();(seed/'prompt.md').write_text('seed')
            initialize(root,{'id':'rng','limits':{'max_workers':2,'max_gpus':0},'search':{'enabled':True,'scopes':{'r':{'model':'q','episodes':[{'episode_id':'e'}],'executor':{'argv':['true']}}}}})
            c=Controller(root);values=[]
            try:
                c.store.add_candidate('seed',seed,scope='r')
                def choose(*args,**kw):values.append(kw['rng'].random());return None
                with patch('tools.self_evolution.controller.choose',choose):
                    c.plan()
                    with c.store.transaction():c.store.event('unrelated_user_chat')
                    c.plan()
                self.assertEqual(values[0],values[1])
            finally:c.close()
