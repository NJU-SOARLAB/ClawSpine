"""Read paired 640×480 RGB8/Z16 from the camera helper into one atomic snapshot."""
import base64
import fcntl
import subprocess
import io
import json
import os
from pathlib import Path
import sys

import numpy as np
from PIL import Image

from host_platform.host import realsense_capture_command


def encode(image, fmt):
    data = io.BytesIO()
    image.save(data, fmt)
    return base64.b64encode(data.getvalue()).decode('ascii')


def consume(source, folder, serial):
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp = folder / f'frames.{os.getpid()}.tmp'
    try:
        while line := source.readline(100):
            tag, captured, units, fx, fy, cx, cy = line.decode().split()
            scale = float(units)
            if tag != 'D435' or not 0 < scale <= 1:
                raise ValueError('invalid frame header')
            rgb = source.read(640*480*3)
            raw = source.read(640*480*2)
            if len(rgb) != 640*480*3 or len(raw) != 640*480*2:
                raise EOFError('incomplete frameset')
            z = np.frombuffer(raw, dtype='<u2').reshape(480,640)
            valid = z[z > 0]
            views = {'rgb': {'mediaType': 'image/jpeg', 'data': encode(Image.frombytes('RGB',(640,480),rgb),'JPEG')}}
            if valid.size:
                near, far = np.percentile(valid, [2,98])*scale
                far = max(far,near+scale)
                preview = np.where(z > 0, np.clip((far-z*scale)/(far-near),0,1)*255,0).astype('uint8')
                views['depth'] = {'mediaType':'image/png','data':encode(Image.fromarray(preview),'PNG'),
                    'depthRangeM':{'near':float(near),'far':float(far),'method':'sampled-percentile-2-98'},
                    'metersPerUnit':scale,'centerMeters':float(z[240,320]*scale) if z[240,320] else None}
            with (folder/'aligned.tmp').open('wb') as out:
                np.savez_compressed(out, depth=z, rgb=np.frombuffer(rgb, dtype='uint8').reshape(480,640,3),
                         intrinsics=np.array([fx,fy,cx,cy], dtype=float), units=scale, capturedAtMs=int(captured), serial=serial)
            (folder/'aligned.tmp').replace(folder/'aligned.npz')
            tmp.write_text(json.dumps({'serial':serial,'capturedAtMs':int(captured),'views':views}))
            tmp.replace(folder/'frames.json')
    finally:
        tmp.unlink(missing_ok=True)


if __name__ == '__main__':
    folder, serial, binary = Path(sys.argv[1]), sys.argv[2], sys.argv[3]
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (folder/'capture.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        cmd = realsense_capture_command(binary, sys.argv[4])
        with subprocess.Popen(cmd, stdout=subprocess.PIPE) as child:
            try:
                consume(child.stdout, folder, serial)
            finally:
                child.stdout.close()
            if child.wait(): raise SystemExit('RealSense USB capture failed; see the SDK error above')
