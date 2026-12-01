"""Estimate the distance between two visible base landmarks in one aligned RGB-D capture."""
import argparse
import json
import numpy as np

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('frameset', help='aligned.npz from the D435 capture bridge')
parser.add_argument('pixels', type=int, nargs=4, metavar='PIXEL', help='base center pixels u1 v1 u2 v2 in this RGB frame')
args = parser.parse_args()
with np.load(args.frameset, allow_pickle=False) as pair:
    z = pair['depth']; fx,fy,cx,cy = pair['intrinsics']; scale = float(pair['units'])
    points = []
    for u,v in zip(args.pixels[::2],args.pixels[1::2]):
        if not 2 <= u < z.shape[1]-2 or not 2 <= v < z.shape[0]-2: parser.error('landmark outside frame')
        region = z[v-2:v+3,u-2:u+3]; valid = region[region>0]*scale
        if len(valid) < 13: parser.error('insufficient valid depth around landmark')
        distance = np.median(valid)
        points.append(np.array([(u-cx)*distance/fx, (v-cy)*distance/fy, distance]))
    print(json.dumps({'serial':str(pair['serial']), 'capturedAtMs':int(pair['capturedAtMs']),
                      'pixels':args.pixels,'opticalPointsM':[p.tolist() for p in points],
                      'landmarkDistanceM':float(np.linalg.norm(points[0]-points[1]))}))
