# Isolated Galileo scene authoring

This is an external GPT/Codex benchmark-designer tool, **not** a DSH/DeepSeek
agent tool. It creates a new Isaac scene, inspects actual geometry and camera
images, prepares explicit fixtures and checks bounded standing/geometry proxies.
It does not connect to the live robot backend or run GR00T/LLM task inference.
The existing native WBC standing controller is used unchanged for the probe.

From the Playground repository:

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node tools/vla_isaac/author_scene.mjs \
  --request tools/vla_isaac/authoring_examples/galileo-inspect.json
```

The launcher prints a fresh owner-private directory under
`~/.local/state/clawspine/scene-authoring/`. Inspect its `output/` files:

- `scene-authoring-result.json`: exact applied/settled PhysX poses, standing
  samples, GPU-rendered image hashes and explicit `taskExecutable: null`.
- `scene-inventory.json`: actual prim hierarchy, colliders, rigid bodies,
  articulation roots, authored semantics, world transforms and bounds.
- `support-candidates.json`: actual upward shelf/table collision-mesh polygons
  with stable IDs; disjoint faces are not merged into a fictitious free surface.
- `spatial-proxies.json`: actual downward floor rays and standing-body-box
  overlaps for 81 fixed grid points, plus requested zero-width line probes.
- `before-*.png` / `after-*.png`: real observer/head camera images. Check
  `validForVisualReview`; a saved low-contrast/occluded diagnostic is not valid
  visual evidence. Camera repositioning renders at least four frames first.

Modify the JSON request and run again; every invocation is a separate directory
and a separately composed scene. The strict request contract is
[`../docker/scene_authoring_contract.py`](../docker/scene_authoring_contract.py).
Unknown fields, arbitrary USD URLs/prim writes, host commands, runtime URLs,
output paths, duplicated IDs and nonfinite coordinates are rejected.

## Enriched examples and measured grounding

`galileo-enriched-start-a.json` and `galileo-enriched-start-b.json` add a second
brown box and a red/white soup can, without replacing the original shelf box,
blue bin or embedded drill. They use different actual robot XY/yaw starts:

- A: `[-0.5, -0.5]`, yaw `0°` (inside the shelf-side aisle).
- B: `[1.5, -2.5]`, yaw `90°` (opposite approach, away from the original shelf start).

Their object placement was designed from the actual baseline mesh, not guessed
from the aggregate room bounds: tabletop top `z = -0.264355 m`, main support
polygons `support-e225dcfd7955` and `support-095bd1c1f0b3`, plus the adjacent
back strip `support-ad918fad9918`. The added objects are behind the original
bin and separated from the drill. The original box shelf level is
`z = -0.031846 m`; the shelf also has other levels, so its overall AABB top
must not be substituted for the pickup support height.

The actual 2026-09-12 development evidence is:

| Probe | Fresh run directory | Result |
|---|---|---|
| Inventory baseline | `/home/user/.local/state/clawspine/scene-authoring/2026-09-12-ObuUyx` | 25 standing steps; 8 valid images |
| Enriched A | `/home/user/.local/state/clawspine/scene-authoring/2026-09-12-POtmxY` | 75 standing steps; 10 valid images; 2 real added objects |
| Enriched B | `/home/user/.local/state/clawspine/scene-authoring/2026-09-12-BMUTHU` | 75 standing steps; 10 valid images; distinct XY/yaw |

All three report completed scene authoring and verified owned-container cleanup.
The can settles **on its side**, as actually shown in the images; these examples
do not establish an upright-can grasp skill. Added-object final velocities were
small, but no contact-based pickup/place acceptance was run.

Each run measured 81 grid samples (54 candidate-clear in these fixtures) and
192 upward support faces. A 258,444-face table-leg mesh is explicitly marked
uninspected by the bounded face sampler; the tabletop itself was inspected.

## Limits that must survive task generation

The world contains a large ground plane. A floor hit outside a wall does not
mean that point is inside the usable laboratory. A clear zero-width ray does
not certify a robot-width route; a clear standing box does not prove connected
navigation, IK, graspability, load carrying, or success under the evaluated
policy. Inspect the images, actual collider paths and continuous task stages.
Names/visual props without physical affordances must not become executable
objects merely because they look plausible. Record these gaps as unknowns.

Robot/object pose changes and additions occur only before this developmental
standing probe, never during an admitted evaluated episode. No source USD
physics parameters, model weights or existing formal results are modified.
The process uses CPU PhysX and real GPU RTX rendering, not GPU PhysX.

The launcher uses the pinned existing Arena image and the workflow's public
NVIDIA asset/render caches. Host networking is required by this installation's
working asset-download path (its Docker bridge has no egress); this is separate
scene/process isolation, **not a network sandbox**. There are no DSH/backend
credentials, model mounts, Docker socket mounts or exposed application APIs.
Other GPU workloads are left untouched; insufficient free memory fails early.

## Tests

```bash
node --test tools/vla_isaac/test_author_scene.mjs
```

Container tests are `test_scene_authoring_contract` and
`test_scene_authoring_usd`; the latter needs the image's pinned USD Python/lib
paths (`/isaac-sim/extscache/omni.usd.libs-1.0.1+69cbf6ad.lx64.r.cp311` and its
`bin` directory) in `PYTHONPATH` / `LD_LIBRARY_PATH`. The complete existing Docker
test suite plus the new tests passed **124 tests, no skips**, after these changes.
