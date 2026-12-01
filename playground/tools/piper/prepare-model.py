"""Compose AgileX's PiPER URDFs for the workspace's configured CAN arms."""
import argparse
import copy
import json
from pathlib import Path
import re
import shutil
import xml.etree.ElementTree as ET

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('description', type=Path, help='official piper_description package')
parser.add_argument('hardware', type=Path)
parser.add_argument('output', type=Path)
args = parser.parse_args()
config = json.loads(args.hardware.read_text())
arm_ids = list(config.get('arms', {'arm1':config['channel']}))
model = ET.parse(args.description/'urdf/piper_description.urdf').getroot()
root = ET.Element('robot', name='PiPER'); ET.SubElement(root, 'link', name='workbench')
meshes = args.output/'meshes'; meshes.mkdir(parents=True, exist_ok=True)
for i, arm in enumerate(arm_ids):
    if not re.fullmatch(r'[a-z][a-z0-9_-]*', arm): raise ValueError('invalid arm ID')
    for original in model:
        node = copy.deepcopy(original)
        node.set('name', f"{arm}_{node.get('name')}")
        for tag in ('parent','child'):
            for reference in node.findall(tag): reference.set('link', arm+'_'+reference.get('link'))
        for mesh in node.iter('mesh'):
            filename = mesh.get('filename').removeprefix('package://piper_description/')
            rel = Path(filename)
            if rel.parent != Path('meshes'): raise ValueError('unexpected mesh path')
            mesh.set('filename', filename)
            if not (args.output/rel).exists(): shutil.copyfile(args.description/rel, args.output/rel)
        root.append(node)
    mount = ET.SubElement(root,'joint',name=f'{arm}_mount',type='fixed')
    ET.SubElement(mount,'parent',link='workbench'); ET.SubElement(mount,'child',link=f'{arm}_dummy_link')
    # Side-by-side layout until a measured mount transform is supplied.
    pose = config.get('mounts',{}).get(arm, {'xyz':[0,(i-(len(arm_ids)-1)/2)*config.get('estimatedBaseSpacingM', 0.60),0], 'rpy':[0,0,0]})
    ET.SubElement(mount,'origin',**{k:' '.join(map(str,pose[k])) for k in ('xyz','rpy')})
ET.ElementTree(root).write(args.output/'piper.urdf',encoding='utf-8',xml_declaration=True)
