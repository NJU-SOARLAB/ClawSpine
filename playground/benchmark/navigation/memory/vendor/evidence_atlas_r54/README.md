# Candidate quickstart: this directory is the design root

You are already inside the only fixed build/eval candidate tree, `starter/`.
The canonical builder is `starter/build_memory.py`; the only query-only source
is `starter/query_layer/`. Put candidate modules under `starter/`, not in a
second top-level `memforge/` or `query_layer/` directory. Top-level
`research_tests/<name>/experiment.{json,yaml}` is the one exception: it holds
optional diagnostic experiment specs and is not part of normal candidate
source identity or decision scoring; supporting experiment files may be
journaled with a kept round. Top-level `DESIGN_NOTES.md` and optional
`LITERATURE_NOTES.md` are likewise designer-owned research journals, not
executable candidate source; the controller preserves them across keep/revert.
Top-level `research_tools/` holds persistent
designer analysis/visualization helpers; it is not candidate source and must
not be copied under `starter/` merely to survive a revert.

## Package lifecycle

1. `starter/build_memory.py` writes the derived
   artifacts under `memory/` and `evidence/`, the empty `raw_links/` directory,
   `manifest.json`, and `build_log.json`. Representation-specific source modules
   remain in `starter/` but are not copied into the exported package unless they
   are part of the public query layer.
2. After the builder exits, the controller copies `starter/query_layer/` into
   the package.
   That layer supplies root `README.md`, `capabilities.json`, `schema.md`, and
   any `query/`, `schemas/`, or `tools/` files. Keeping it separate makes
   query-only iteration cheap; the builder may share ordinary source modules
   with it when useful.
3. The controller checks the composed package schema and measures its size before
   self-eval. Compatible build output may be reused after query-only changes.

RGB-D observations, crops, or other frame representations may remain in the
portable package when useful. Their complete bytes are measured with the rest
of the package; selection, compression, indexing, and query use are research
choices rather than package-validator rules.

## 1. Bind the BuildRequest identity

Use the harness variables; never hardcode a self-eval scene or dataset:

```python
import json
import os
import sys

method_id = os.environ["MEMFORGE_BUILD_METHOD_ID"]
dataset_id = os.environ["MEMFORGE_BUILD_DATASET_ID"]
split = os.environ["MEMFORGE_BUILD_SPLIT"]
requested_scene = os.environ.get("MEMFORGE_BUILD_SCENE_ID") or None
requested_episode = os.environ.get("MEMFORGE_BUILD_EPISODE_ID") or None
if requested_scene and requested_scene != scene_id:
    raise ValueError("BuildRequest scene_id does not match --scene-id")
if requested_episode and requested_episode != scene_id:
    raise ValueError("BuildRequest episode_id does not match --scene-id")
manifest_scene = None if requested_episode else scene_id
manifest_episode = requested_episode
```

Read time from the canonical layout instead of inventing a dataset rate:

```python
from spatial_memory_evaluation.data import load_layout_timebase

frame_ids = tuple(sorted(
    path.stem
    for path in (layout_dir / "rgb").iterdir()
    if path.is_file() and path.suffix.lower() in {".jpg", ".jpeg", ".png"}
))
timebase = load_layout_timebase(layout_dir, frame_ids, required=True)
assert timebase is not None
frame_count = len(frame_ids)
frame_seconds = timebase.frame_seconds  # {canonical frame stem: seconds from first frame}
```

Controllers that already loaded a layout inventory may reuse its
cached `timebase`. Candidate builders should prefer the lightweight
`load_layout_timebase(...)` call above; constructing a fresh
`CanonicalSceneLayout(layout_dir).require_timebase()` performs the complete
layout validation and can be slower. The shared parser accepts maintained `timestamps.txt`,
CODA-compatible `layout_summary.frames[*].timestamp`, and HM3D-compatible
`layout_summary.render_fps`, cross-checking them when more than one exists.
Missing, partial, non-monotonic, or contradictory timing is reported as an error. Never
derive an FPS from Track 4 query text, answers, ground truth, or public horizon;
benchmark metadata is not a sensor clock.

## 2. Write the manifest skeleton

Replace only the representation-specific artifact records. `required_for` may
be empty; it is package metadata, not answer-tool routing. The manifest may
declare public tool paths supplied by the query layer.

```python
manifest = {
    "schema_version": "0.2",
    "package_id": f"{method_id}/{dataset_id}/{scene_id}",
    "method": {
        "name": method_id,
        "display_name": method_id,
        "family": "agent_designed",
        "repo_path": None,
        "commit": None,
        "version": None,
    },
    "dataset": {
        "name": dataset_id,
        "split": split,
        "scene_id": manifest_scene,
        "episode_id": manifest_episode,
    },
    "input": {
        "modality": ["rgb", "depth", "pose", "intrinsics", "timestamp"],
        "frame_count": frame_count,
        "coordinate_frame": "layout world frame from camera-to-world poses; meters",
    },
    "explicit_memory": True,
    "memory_artifacts": [{
        "name": "derived_memory",
        "type": "designer-defined",
        "path": "memory/derived_memory.jsonl",
        "description": "Derived semantic-spatial memory; no original observations.",
        "required_for": [],
    }],
    "evidence_artifacts": [],
    "raw_links": [],
    "tools": [{
        "name": "retrieve_semantic_memory",
        "type": "python",
        "path": "tools/retrieve_semantic_memory.py",
        "description": "Retrieve bounded derived semantic-spatial evidence.",
        "required_for": [],
    }],
    "build": {
        "command": " ".join(sys.argv),
        "config_paths": [],
        "environment": None,
    },
    "allowed_access": {
        "contains_gt_annotations": False,
        "contains_benchmark_answers": False,
        "contains_test_labels": False,
        "contains_question_specific_rules": False,
    },
    "notes": "Agent-designed derived spatial memory.",
}
(out / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
```

Create `memory/`, `evidence/`, and `raw_links/` even when one is empty. Document
coordinate frame, units, entity IDs, timestamps, relations, confidence/score
semantics, artifact formats, and limitations in
`starter/query_layer/schema.md`; the controller copies it to package-root
`schema.md`. The representation may be objects, regions, graphs, fields, events,
hybrid indices, or something new; none is prescribed here.

## 3. Record build accounting with the canonical helper

Use `BuildPhaseTimer` around non-overlapping input I/O, initialization, method
compute, and output writing. After writing the build artifacts, use
the fixed-point writer so `build_log.json` and `manifest.json.build` agree:

```python
from datetime import datetime, timezone

from spatial_memory_evaluation.common.build_accounting import (
    BuildPhaseTimer,
    write_build_log_with_accounting,
)

# Initialize these at the builder entrypoint. Replace each `pass` with the
# corresponding real work; the phase contexts themselves are executable.
timer = BuildPhaseTimer()
started_at = datetime.now(timezone.utc).isoformat()
with timer.phase("input_io"):
    pass  # read/decode canonical inputs
with timer.phase("initialization"):
    pass  # construct models and method state
with timer.phase("method_compute"):
    pass  # perception, fusion, indexing
with timer.phase("output_write"):
    pass  # write derived artifacts and manifest

finished_at = datetime.now(timezone.utc).isoformat()
times = timer.snapshot()
write_build_log_with_accounting(
    package_dir=out,
    build_log={
        "status": "ok",
        "started_at": started_at,
        "finished_at": finished_at,
        "runtime_seconds": times["build_wall_seconds"],
        "command": " ".join(sys.argv),
        "config_paths": [],
        "source_outputs": [],
        "warnings": [],
        **times,
    },
    # Point at the complete native derived representation, not transient inputs.
    native_memory_artifact_paths=[out / "memory"],
    frame_count=frame_count,
)
```

The helper fills every required accounting field, compatibility alias, native
artifact size, memory size, package size, and explicit RAM/VRAM-unavailable
reason. Do not invent zeros for work that actually ran. The evaluator also
measures the final composed package after adding the query layer.

## 4. Validate the composed package

The controller performs composition and validation. For a small targeted smoke after
composition, the canonical command is:

```bash
$MEMFORGE_PYTHON -m spatial_memory_evaluation.memory_package_validator <package-dir>
```

Read `query_layer/README.md` for the tool-LLM interface; the normal controller
copies that directory during package composition.

The builder can additionally describe an existing alternate crop of an already
primary-described object. This separate final caption pass stops scheduling at
0.18 method seconds per input frame and declares every attempted call, token
usage and elapsed compute in `alternate_descriptions`. Each description is
stored inside its source `alternate_view`; object search exposes
`selected_view_description` only alongside that selected, causal crop. Primary
captions and their lexical index remain independent. No additional images or
query-time model calls are introduced.
