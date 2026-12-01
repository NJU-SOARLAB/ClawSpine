"""Actual private-environment, snapshot-bound CPU dependency/protocol preflight.

Run without --gpu through run-in-behavior.mjs BEFORE allocating the model or OG
GPU runtime. No socket/model/robot/simulator is started; chunk fixtures are tests.
"""
import argparse
import hashlib
import importlib
import importlib.metadata
import json
import os
from pathlib import Path
import sys
import time
import traceback

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--snapshot-root',type=Path,default=Path(__file__).resolve().parent.parent)
    parser.add_argument('--output',type=Path,required=True)
    args=parser.parse_args(); root=args.snapshot_root.resolve()
    report={'schema':'clawspine.og-private-runtime-cpu-preflight.v1','startedAt':time.time_ns()//1000000,
        'snapshotRoot':str(root),'pythonExecutable':sys.executable,'pythonPrefix':sys.prefix,
        'simulationStarted':False,'modelInferencePerformed':False,'robotControlPerformed':False,'networkQueryPerformed':False}
    try:
        if os.environ.get('CUDA_VISIBLE_DEVICES') not in ('','-1'):
            raise RuntimeError('CPU preflight requires the private wrapper GPU mask')
        dependencies={'torch':'torch','numpy':'numpy','msgpack':'msgpack','pyzmq':'zmq','gymnasium':'gymnasium',
            'onnxruntime':'onnxruntime','PyYAML':'yaml','Pillow':'PIL'}
        report['versions']={}; modules={}
        for distribution,module in dependencies.items():
            report['versions'][distribution]=importlib.metadata.version(distribution)
            modules[module]=importlib.import_module(module)
        torch,np=modules['torch'],modules['numpy']
        if torch.cuda.is_available():
            raise RuntimeError('GPU unexpectedly visible during CPU-only preflight')
        report['gpuVisible']=False
        for distribution,expected in {'torch':'2.7.0+cu128','numpy':'1.26.0','msgpack':'1.2.2','pyzmq':'27.2.0','onnxruntime':'1.30.0','PyYAML':'6.0.2'}.items():
            if report['versions'][distribution]!=expected:
                raise RuntimeError('Native runtime dependency differs: '+distribution)
        report['referenceVersionDifferences']={}
        if report['versions']['gymnasium']!='1.2.1':
            report['referenceVersionDifferences']['gymnasium']={'reference':'1.2.1','actual':report['versions']['gymnasium'],
                'scope':'client uses Env/space type definitions only; actual import/chunk/wire smoke performed; no environment created'}
        for relative in ['runtime','g1-adapter','arena-policy-client']:
            path=root/relative
            if not path.is_dir(): raise RuntimeError('Snapshot dependency root missing: '+relative)
            sys.path.insert(0,str(path))
        expected_roots={'arena_policy_client':'arena-policy-client','g1_bridge.bridge':'g1-adapter',
            'serve_og_scene':'runtime','og_scene_session':'runtime','probe_og_scene':'runtime',
            'og_unified_transport':'runtime','og_native_navigation':'runtime'}
        report['imports']={}
        for name,relative in expected_roots.items():
            module=importlib.import_module(name); path=Path(module.__file__).resolve()
            if not path.is_relative_to(root/relative): raise RuntimeError('Import escaped snapshot: '+name)
            report['imports'][name]={'path':str(path),'sha256':hashlib.sha256(path.read_bytes()).hexdigest()}
        if any(name=='omni' or name=='carb' or name.startswith('omnigibson') or name.startswith('isaacsim') or name.startswith('isaaclab') for name in sys.modules):
            raise RuntimeError('A simulator package was imported by CPU preflight')
        from arena_policy_client import MessageSerializer,ActionChunkingState
        pixels=np.arange(36,dtype=np.uint8).reshape(1,3,4,3); joints=torch.arange(43,dtype=torch.float32).reshape(1,43)
        packet={'endpoint':'get_action','data':{'observation':{'camera_obs.robot_head_cam_rgb':pixels,'policy.robot_joint_pos':joints.numpy()}}}
        raw=MessageSerializer.to_bytes(packet); decoded=MessageSerializer.from_bytes(raw)
        np.testing.assert_array_equal(decoded['data']['observation']['camera_obs.robot_head_cam_rgb'],pixels)
        np.testing.assert_array_equal(decoded['data']['observation']['policy.robot_joint_pos'],joints.numpy())
        chunk=ActionChunkingState(1,50,50,50,'cpu'); queries=0
        def fetch():
            nonlocal queries
            base=queries*10000; queries+=1
            return torch.arange(2500,dtype=torch.float32).reshape(1,50,50)+base
        for index in range(105):
            value=chunk.get_action(fetch)
            expected=torch.arange(50,dtype=torch.float32).reshape(1,50)+(index//50)*10000+(index%50)*50
            if not torch.equal(value,expected): raise RuntimeError('Native CPU chunk smoke mismatch')
        chunk.reset(); reset_value=chunk.get_action(fetch)
        if not torch.equal(reset_value,torch.arange(50,dtype=torch.float32).reshape(1,50)+30000):
            raise RuntimeError('Native CPU chunk reset smoke mismatch')
        from g1_bridge.assets import EXPECTED_SHA256,retrieve_file_path
        for name in EXPECTED_SHA256: retrieve_file_path(root/'g1-adapter/assets'/name)
        from PIL import Image
        import io
        image_bytes=io.BytesIO();Image.fromarray(pixels[0]).save(image_bytes,format='PNG')
        if not image_bytes.getvalue().startswith(b'\x89PNG\r\n\x1a\n'): raise RuntimeError('Actual Pillow PNG encoder failed')
        report.update(accepted=True,serializerRoundtrip=True,chunkRowsChecked=106,chunkFetches=queries,
            wbcFilesShaVerified=3,pngEncoderVerified=True,simulationImportsPresent=False)
    except BaseException as error:
        report.update(accepted=False,errorType=type(error).__name__,error=str(error),traceback=traceback.format_exc())
    report['completedAt']=time.time_ns()//1000000
    args.output.parent.mkdir(parents=True,exist_ok=True)
    with args.output.open('x') as file: json.dump(report,file,indent=2);file.write('\n')
    print(json.dumps({key:value for key,value in report.items() if key not in ['imports','traceback']}),flush=True)
    if not report['accepted']: raise SystemExit(1)

if __name__=='__main__': main()
