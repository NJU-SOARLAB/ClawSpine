"""Reproducible edits to the vendored r54 seed; never mutates the source clone."""
from pathlib import Path
import json
import os
import shutil

root = Path(__file__).parent / 'vendor/evidence_atlas_r54'
seed = Path(os.environ['SPATIAL_MEMORY_SOURCE']) / 'methods/gpt6-astra-high-3/starter'
shutil.copytree(seed, root, dirs_exist_ok=True)
path = root / 'build_memory.py'
s = path.read_text()
s = s.replace('from spatial_memory_evaluation.shared_modules import load_yoloe, load_qwen3_vl_embedding', 'from providers import load_detector as load_yoloe, load_embedder as load_qwen3_vl_embedding')
s = s.replace('count = min(len(paths), max(1, min(600, math.ceil(8*math.sqrt(len(paths))))))\n        selected = np.unique(np.linspace(0,len(paths)-1,count).astype(int))', '# Input is already an admitted keyframe prefix. Stable frame IDs across snapshots.\n        selected = range(len(paths))')
s = s.replace('reshape(len(nodes),2048)', 'reshape(len(nodes),embedder.dimension)')
s = s.replace('reshape(len(frames),2048)', 'reshape(len(frames),embedder.dimension)')
s = s.replace('Qwen3-VL-Embedding-2B normalized 2048d float16 image descriptors', 'tongyi-embedding-vision-flash-2026-03-06 normalized 768d float16 image descriptors')
s = s.replace('Fixed YOLOE vocabulary and image-only Qwen embeddings', 'Fixed YOLOE vocabulary and cloud multimodal embeddings')
s = s.replace('Budgeted Qwen3.5-4B visual descriptions', 'Instance-main-model visual descriptions')
path.write_text(s)
for name in ['atlas_enrichment.py', 'atlas_view_descriptions.py']:
 path = root / name
 s = path.read_text().replace('from spatial_memory_evaluation.shared_modules import qwen_vlm_describer', 'from providers import instance_describer as qwen_vlm_describer, runtime')
 s = s.replace("'qwen3.5-4b-sglang'", 'runtime().model').replace("'qwen_caption'", "'instance_language'")
 # Original subsecond GPU build budgets would disable cloud captions entirely.
 s = s.replace('.16*frame_count', 'float("inf")').replace('.18 * frame_count', 'float("inf")').replace('.18*frame_count', 'float("inf")')
 s = s.replace('for i in selected:', 'for i in selected[:2]:').replace('for node in selected:', 'for node in selected[:1]:')
 s = s.replace("report['planned_calls']=len(selected)", "report['planned_calls']=min(2,len(selected))")
 s = s.replace("report['planned_calls'] = len(selected)", "report['planned_calls'] = min(1,len(selected))")
 # Serialize no non-standard Infinity into reports.
 s = s.replace("return report", "report['method_compute_stop_seconds']=None\n        return report", 1)
 path.write_text(s)
path = root / 'atlas_multiview.py'
s = path.read_text().replace('reshape(-1, 2048)', 'reshape(-1, embedder.dimension)').replace("'qwen3_vl_embedding_2b'", "'tongyi-embedding-vision-flash-2026-03-06'")
path.write_text(s)
path = root / 'query_layer/tools/relations.py'
s = path.read_text()
s = s.replace('from dataclasses import replace', 'from providers import runtime, EMBED_DIMENSION, EMBED_MODEL')
s = s.replace("ROLE_RESOURCES = {'farm_parser': 'qwen_text', 'farm_vl_embedder': 'qwen3_vl_embedding_2b'}", "ROLE_RESOURCES = {'farm_parser': 'instance_language', 'farm_vl_embedder': EMBED_MODEL}")
a = s.index("    base = os.environ.get('QWEN_TEXT_BASE_URL'", s.index('def parse_query'))
b = s.index("    schema = ", a)
s = s[:a] + s[b:]
a = s.index("    session = backend.open_session", s.index('def parse_query'))
b = s.index('\ndef prepare(arguments):', a)
s = s[:a] + '''    return runtime().generate(prompt, schema=schema, max_tokens=384, role='memory.parser')


def embedding_configuration_available():
    return True  # Binding is process-local and admission-validated.


def embed_phrases(phrases):
    return runtime().encode(phrases)

''' + s[b:]
s = s.replace("            if not os.environ.get('QWEN_TEXT_BASE_URL', '').strip():\n                raise RuntimeError('Missing query parser configuration')\n", '')
s = s.replace('(len(phrases), 2048)', '(len(phrases), EMBED_DIMENSION)')
path.write_text(s)
path=root/'query_layer/capabilities.json'
obj=json.loads(path.read_text())
for tool in obj['answering_tools']:
 for dep in tool.get('runtime_models',[]):
  dep['resource']='instance_language' if dep['operation']=='generate_text' else 'tongyi-embedding-vision-flash-2026-03-06'
path.write_text(json.dumps(obj,indent=2)+'\n')
for path in (root/'query_layer').rglob('*.md'):
 s=path.read_text().replace('Qwen3.5-4B','instance main model').replace('qwen_caption','instance_language').replace('qwen_text','instance_language')
 s=s.replace('Qwen3-VL-Embedding-2B','tongyi-embedding-vision-flash-2026-03-06').replace('2048','768').replace('QwenVLspace','cloud multimodal space')
 s=s.replace('Qwen3-VL embedding role','cloud multimodal embedding role')
 path.write_text(s)
