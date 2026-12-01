import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from tools.self_evolution.tree_campaign import archive_bytes, encoded, launch_template, sha, source_members
from tools.self_evolution.support.tree_preflight import run


class FoundationTests(unittest.TestCase):
    def test_capture_replaces_legacy_sources_and_includes_new_infra(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp);source = root / 'source';base = root / 'base'
            base.mkdir();(source / 'tools/rsi_infra').mkdir(parents=True)
            (source / 'tools/rsi_infra/new.py').write_text('CURRENT\n')
            members = {'native-source/setup_instance.py': b'FROZEN\n',
                       'native-source/source/tools/rsi_infra/new.py': b'OLD\n',
                       'native-source/source/tools/retired.py': b'RETIRED\n'}
            (base / 'source.tar.gz').write_bytes(archive_bytes(members))
            (base / 'source-manifest.json').write_bytes(encoded({key: sha(data) for key, data in members.items()}))
            result = source_members(source, base)
            self.assertEqual(result['native-source/setup_instance.py'], b'FROZEN\n')
            self.assertEqual(result['native-source/source/tools/rsi_infra/new.py'], b'CURRENT\n')
            self.assertNotIn('native-source/source/tools/retired.py', result)
            self.assertEqual(archive_bytes(result), archive_bytes(result))

    def test_fresh_template_retains_cohort_but_removes_historical_admissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp);base = root / 'template';base.mkdir();source = root / 'source'
            (source / 'tools/self_evolution/support').mkdir(parents=True)
            (source / 'tools/self_evolution/support/tree_preflight.py').write_text('# fixture\n')
            index = root / 'index.json';index.write_text('{"units":{}}')
            scope = {'benchmark':'room','model':'old','episodes':[{'episode_id':'one'}],
                'selection':{'episodes':[{'episode_id':'two'}]},'adapter':{},
                'executor':{'model':'old','consumer':{'old':True},'runtime_publication':{'passed':True},
                    'credential_provenance':{'key_id':'old'}, 'publish_argv':['python','transport','publish','--cluster','old'],
                    'collect_argv':['python','transport','collect','--result-file','{result_file}','--cluster','old'],
                    'job':{'cluster':'old','argv':['python','/old/bootstrap.py']},
                    'batch':{'runtime_foundation':'/old','config':{'runtime_index':str(index)}}}}
            cfg={'agent_native':{},'tree_search':{},'algorithm':{},'limits':{'resource_classes':{}},
                 'search':{'scopes':{'room/old':scope}}}
            (base / 'evolution.template.json').write_bytes(encoded(cfg))
            system=root/'system.toml';system.write_text('ai_routes_file="/private/routes.toml"\n[binaries]\npython="python3"\n')
            with patch('tools.self_evolution.tree_campaign.effective_config',return_value={'agent_native':{
                    'provider':'chosen','profile':'custom','model':'outer','reasoning_effort':'high'}}):
                result=launch_template(base,root/'out',source,'/new',{'source.tar.gz':'digest'},'new-source',
                    host='site',cluster='cards',site={'proof':'fixture'},system_config_file=system)
            self.assertEqual(result['tree_search']['implementation']['model'],'outer')
            new=result['search']['scopes']['room/deepseek-flash']
            self.assertEqual(new['episodes'],scope['episodes'])
            self.assertNotIn('consumer',new['executor'])
            self.assertNotIn('runtime_publication',new['executor'])
            self.assertEqual(new['executor']['batch']['runtime_foundation'],'/new')
            self.assertIn('progress',new['executor']['progress_argv'])
            self.assertNotIn('--cluster',new['executor']['publish_argv'])
            self.assertNotIn('--cluster',new['executor']['progress_argv'])
            self.assertEqual(new['executor']['batch']['infra']['max_active_episodes'],4)
            self.assertNotIn('deadline',result)

    def test_preflight_never_promotes_prior_site_to_native_smoke(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);index=root/'index.json';prior=root/'prior.json'
            index.write_bytes(encoded({'units':{'one':{'env_config':{'path':'/remote/env.json','sha256':'x'}}}}))
            prior.write_bytes(encoded({'cluster':'cards','release_acknowledged':True,'original_source':'old/probe',
                'gpu_identity':{'job_id':'59542','expected':'GPU-one','inventory':['0, GPU-one, NVIDIA RTX 4090']}}))
            spec={'runtime_index':str(index),'runtime_index_sha256':sha(index.read_bytes()),'required_episode_ids':['one'],
                  'prior_receipt':str(prior),'prior_receipt_sha256':sha(prior.read_bytes()),'host':'site','cluster':'cards',
                  'foundation':'/new','foundation_files':{},'shared_runtime':'digest','scope':'room/deepseek-flash','model':'deepseek-flash'}
            with patch('tools.self_evolution.support.tree_preflight.subprocess.run',return_value=SimpleNamespace(
                    returncode=0,stdout=json.dumps({'passed':True,'units':1}),stderr='')):
                result=run(spec)
            self.assertTrue(result['passed'])
            self.assertIn('New native smoke must verify',result['limitation'])
            self.assertNotIn('smoke_review',result)


if __name__ == '__main__':
    unittest.main()
