# Platform and simulation layout

The current default scene is **Galileo Lab**. Its composition file, the Isaac /
Arena backend, cameras, robot controller adapters and unified transport live in
**`ClawSpine/playground/`**, tracked directly by the main repository. DSH plugins, launchers and
the outer task evaluator live in the parent repository. Lightwheel and
OmniGibson integration code also remains in Playground. Environment changes do
not introduce another chat loop or a scene-specific robot API.

## Clone, update and develop

The repository is private under SOAR-Robotics-Lab on GitHub. A normal clone
contains the platform sources and pins them in the same commit as the harness.

```bash
git clone https://github.com/NJU-SOARLAB/claw-spine.git
cd ClawSpine
git lfs pull
```

For an existing checkout:

```bash
git pull --ff-only
git lfs pull
```

Edit and commit `playground/` like any other ClawSpine directory. Concurrent
workers each need their own complete ClawSpine checkout; see
[parallel trials](../benchmarks/parallel-rsi.md).

The platform pnpm workspace uses relative links into the root `packages/`.
All launchers and recording helpers use this nested layout; the former sibling
directory is no longer a dependency. On the original development machine only,
`ClawSpinePlayground -> ClawSpine/playground` is retained as a compatibility
symlink for existing absolute paths and running services. New clones need none.

## Assets are not source code

Playground contains scene JSON, USD fixtures, adapters and controller source.
Isaac Sim / Arena runtime images, downloaded scene datasets and large external
model caches stay outside Git. A recursive clone does not download those caches
or accept their license terms. Some pre-existing small checkpoints remain in Git
LFS. Follow [the platform README](../../playground/README.md) for backend setup.

## September 2026 migration

- DSH `0.1.5-rc.2` is retained as the completed upgrade baseline.
- Stereo renders native **1920×1080**, **120° H × ~88.5° V**, square pixels;
  the exact-90° ISP compensation was removed. See [cameras](cameras.md).
- iPlanner's nested submodule, reflex, unused HR and test/declaration entries
  were removed. Existing local iPlanner modifications were backed up intact to
  `/home/user/develop/ClawSpineDev-retired-iplanner-JEbRav/iplanner_ros2`.
- The earlier standalone Playground repository began from a **clean current
  snapshot**, because the old history contains credential material. Its safe
  snapshot is now imported here; old GitLab/local historical refs remain external
  and must not be mirrored into ClawSpine. Revoke old credentials if they are
  still valid. No credentials or private simulator logs belong in Git.

## Verification

Both workspaces' full checks passed on the retained DSH rc.2 baseline, including
the offline native DSH/fake-platform integration. An independent real-GPU smoke
confirmed native 1080p binocular images, square-pixel calibration, half-size
depth, live extrinsics and point-cloud reprojection (maximum error 0.0011 px).
It issued no LLM query or robot skill. Detailed measured results and historical
camera distinctions are in [the camera guide](../../playground/tools/vla_isaac/STEREO_CAMERA.md).

A fresh clone also fetched all three Playground LFS files directly from GitHub.
Frozen-lockfile installs and builds of both
workspaces, 55 launcher/path tests and `git lfs fsck` passed without the old
sibling checkout or compatibility symlink. The checked CLI reported rc.2.
