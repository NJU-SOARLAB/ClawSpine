# Pinned Docker deployment

The user approved installing Docker on 2026-09-11. Host Docker and NVIDIA
Container Toolkit installation are deliberately outside these build scripts;
the existing host driver and `claw` environment must remain unchanged.

On 2026-09-11 the host installation and container CUDA/Isaac probes passed:
Docker 29.8.0, containerd 2.3.5, native CDI via toolkit-base 1.20.0, unchanged
GRID driver 570.172.18. The full toolkit's `libnvidia-container1` was rejected
by the existing driver-protection hook; the official base-only CDI route was
used without changing that protection. Docker data is on the home partition;
the VPN's broad routes require an explicit bridge subnet (172.29.240.1/24).

Built base image digest:
`nvcr.io/nvidia/isaac-sim@sha256:f3563cb2ba0c18af0b2fb321360dcb73a917b899f879e3213623d6bee484fa54`.
The `arena` image built as `a44993605b9b94021c2fcc1a474ee47d07eae530cf52153610b6264d546e0b6f`;
the `gr00t` image as `37b7717f756a2f0a19be45a55da5f13fea6585e334ec4d56d57b0b58b8bfe523`.
The runtime scene also needs the pinned Isaac Lab optional import dependency
`rsl-rl-lib==3.1.2`: Arena eagerly imports its RSL policy registration even for
the ONNX WBC workflow. This is now included in the verified `arena-runtime`
overlay (`60c840ec37ba2763bfaa8d6d523179977c0565de6ab24b9ed0c27dea765a8d33`),
with nine additional wheel versions and SHA-256 hashes locked. Use the runtime
image, not the original `arena` image, for the scene runner.

Real FA2 CUDA execution and two synthetic-input GR00T queries passed (native
float32 chunk 1x50x50). The 43-DoF scene/head-camera/standing check passed, and
one recorded CPU-physics official policy episode returned success_rate=1.0 with
20 remote policy queries. A subsequent standalone single-episode contact probe
passed strict grasp/carry/placement/release/settling with 21 real queries under
the explicit box/bin no-sleep measurement profile. These are **not** a complete
DSH/Harness demo. See `../CONTACT_WITNESS.md` and `../RUNNING.md`; the original
official metric limits remain documented in `../OBSERVABILITY.md`.

## Image choice

Use Isaac Sim **5.1.0**, Arena `aad4f25f44cc439c363c2b60f1fd170dfd10d2a5`,
Isaac Lab `5528d986d8909825a29f3c97656108abf054a261`, and GR00T
`e29d8fc50b0e4745120ae3fb72447986fe638aa6`. The named source contexts are
verified before building. Committed sources are exported to a fresh task-owned
build-context directory (no `.git`, untracked files or credentials); cached
source trees are not modified. Do not substitute `latest` or Isaac 6.
`materialize_lfs.mjs` replaces exported LFS pointers only after checking the
actual payload's byte length and SHA-256 against the committed pointer blob,
then checks the copied bytes again. The host's older Git LFS lacks JSON output,
so immutable `git ls-tree`/`git cat-file` objects supply the authoritative OIDs.
The GR00T context includes only `gr00t/`, packaging metadata, README and LICENSE;
unneeded demo datasets/marketing media are intentionally excluded, not silently
accepted as valid pointer files. Arena's included LFS files must be materialized.

The Dockerfile follows the pinned Arena installation recipe and exposes
`arena` (simulation/client base), `gr00t` (adds the official CUDA
12.8 + GR00T installer), and a thin `arena-runtime` build-script target.
**Run separate images:** one
`gr00t` policy server and one `arena` Isaac client. Image layers are shared,
while Python environments and lifetimes remain separate. The host never
receives these Python packages.
Isaac Lab is installed with its supported `-i none` option: the core extensions
remain installed, but optional RL/robomimic training frameworks are omitted for
this ONNX-WBC policy evaluation. The upstream GR00T dependency installer is
otherwise used as-is, including its own broader package set.

Why not copy the upstream remote-server Dockerfile unchanged? Its
`nvcr.io/nvidia/pytorch:24.07-py3` contains Torch **2.4.0a0**, while the pinned
GR00T source expects Torch 2.7.x, torchvision 0.22.x and torchcodec 0.4.0.
The pinned Isaac 5.1 recipe explicitly supports its Python 3.11/Torch 2.7
environment. Actual CUDA inference and CPU-physics/RTX scene probes subsequently
validated this choice; that does not imply all unused training packages agree.
The Isaac Lab pin requires transformers 4.57.6, gymnasium 1.2.1, ONNX >=1.18
and protobuf >=4.25.8; GR00T's official installer uses 4.51.3, 1.0.0, 1.17.0
and 3.20.3 respectively. Thus the server's GR00T layer must not replace the
simulation client's environment. Expected unused Isaac Lab metadata conflicts
inside the GR00T image must be recorded, not reported as a clean `pip check`.

```bash
# From this directory. Docker GPU runtime must already pass its host probe.
CLAWSPINE_DOCKER_SUDO=1 bash build_images.sh arena
CLAWSPINE_DOCKER_SUDO=1 bash build_images.sh gr00t
```

`CLAWSPINE_VLA_IMAGE`, `CLAWSPINE_VLA_CACHE`, `CLAWSPINE_ARENA_SOURCE`,
`CLAWSPINE_GROOT_SOURCE`, `CLAWSPINE_ISAACLAB_SOURCE` and
`CLAWSPINE_VLA_BUILD_JOBS` can override local
paths/tag/build parallelism. `CLAWSPINE_ISAAC_SIM_IMAGE` can use a verified
5.1.0 image digest. Record the resulting image ID plus
`/workspace/image-python-freeze.txt`: the upstream installer has unpinned
transitive dependencies, so source pins alone do not establish a complete
reproducibility lock.

### Accepted thin Arena runtime overlay

Arena's evaluation/task imports include `rsl_rl.runners.OnPolicyRunner`, even when
the selected controller is the ONNX WBC. Persist that dependency in a separate
`arena-runtime` target instead of reinstalling it in a disposable dev container
or rebuilding the GR00T dependency layer:

```bash
CLAWSPINE_DOCKER_SUDO=1 bash build_images.sh arena-runtime
```

The runtime tag is
`clawspine/arena-vla-runtime:isaac5.1-aad4f25-rsl3.1.2`, accepted image ID
`sha256:60c840ec37ba2763bfaa8d6d523179977c0565de6ab24b9ed0c27dea765a8d33`.
Its exact parent is the already-verified Arena image
`sha256:a44993605b9b94021c2fcc1a474ee47d07eae530cf52153610b6264d546e0b6f`;
the wrapper checks that ID before/after building and verifies that all 26 parent
filesystem layers remain an unchanged prefix of the runtime image. The GR00T
image/tag is not modified. Reusing this base on another host requires preserving
the image artifact, not merely retagging a different image. A separately
validated new base can be selected explicitly with
`CLAWSPINE_ARENA_RUNTIME_BASE` and `CLAWSPINE_ARENA_RUNTIME_BASE_ID`.

`runtime-requirements.txt` locks `rsl-rl-lib==3.1.2` and its eight missing
dependencies to exact versions and wheel SHA-256 values. A full resolver
dry-run must select only those nine additions; actual installation uses
`--no-deps --require-hashes`. Torch, TorchVision, NumPy, packaging and USD may
not appear in the replacement plan. `packaging` remains 23.2 (`<24`) and the
vendor protections remain active.

Container acceptance passed for Torch 2.7.0+cu128 / NumPy 1.26.0, both private
vendor imports, `OnPolicyRunner`, TensorDict 0.14.2 CPU tensor operations and
RSL's declared dependency versions. It was repeated in a fresh network-isolated
container with no GPU access. This is **runtime dependency acceptance**, not a
new simulator/grasp rollout. Image-local evidence is available at:

- `/workspace/runtime-pip-dry-run.json`
- `/workspace/runtime-acceptance.json`
- `/workspace/runtime-python-freeze.txt`

### Isaac's vendored Python symlinks

The pristine NVIDIA 5.1 image deduplicates Python source with cross-package
symlinks. In the initial live build, upgrading `packaging` deleted a target used
by **both pip and Torch's private vendored copies**, so a successful image build
did not imply that `import torch` worked. Reinstalling pip alone was insufficient.

`protect_vendored_python.py` now snapshots the pristine image's 178 vendored
Python files (2,179,242 bytes) and restores verified, self-contained regular
files before dependency changes. It touches no native library, USD ABI, model
weight or host environment. The final Arena build checks actual Torch/NumPy
tensor conversion and private vendor imports. The exact previously broken
Arena image also passed these checks after applying the snapshot in a disposable
container; this is dependency validation, not VLA/physical-demo acceptance.

The source snapshot and every copied file have SHA-256 provenance. Five
container-only tests cover dangling-link repair, idempotence, corrupt snapshots,
rejection of native-library entries and directory aliases. The Dockerfile uses
Docker 29's bundled frontend rather than downloading a Docker Hub frontend on
every build.

The build uses `--network=host` for this workstation's VPN route layout. No
runtime port is published by the build, and no proxy/API credentials are passed
as build arguments. Pure build-context checks can be run with
`node --test materialize_lfs.test.mjs` without importing any Arena code.

## Resource and network preflight

- One RTX 5880 Ada 48Q is the selected device, not an entire multi-GPU node.
  The model files are 6.57 GB, **not** the peak VRAM. The real synthetic-input
  policy probe measured Torch peak allocation of 6,803,562,496 bytes; this is
  not the combined simulator/rendering/inference process peak. The launcher
  conservatively requires 24,000 MiB initially free and never unloads another
  service to satisfy that requirement.
- Keep model files read-only outside images. Mount only the verified model
  directory at `/models/isaaclab_arena/locomanipulation_tutorial/checkpoint-20000`.
  Eagle configuration/code/tokenizer assets are bundled in the pinned GR00T
  source, so do not download another full backbone or optimizer states.
- NGC image downloads, NVIDIA CUDA APT, GitHub (Isaac Lab + flash-attn wheel),
  PyPI and the torch package index must be reachable during build. Runtime
  simulation additionally needs the pinned scene/USD assets and WBC weights.
- Image sizes and build peaks must be measured. Allow substantial tens of GB
  for Isaac plus CUDA/compiler/dependencies and build cache. At inspection the
  root filesystem had 94 GB free versus 270 GB on `/home`; inspect Docker's
  actual data root before pulling, and do not change it without root-owner
  coordination. Never run a broad image/cache prune.
- Preserve Isaac EULA handling explicitly (`ACCEPT_EULA=Y` only with the user's
  existing acceptance). Do not set `PRIVACY_CONSENT=Y` merely because the
  upstream development launcher does so; it is an independent choice.

## Runtime shape (after image and GPU preflight)

This host uses Docker 29's native CDI integration with
`nvidia-container-toolkit-base`: use **`--device nvidia.com/gpu=0`**, not
`--gpus all` or `--runtime=nvidia`. Root owns CDI generation and its GPU probe;
do not bypass WUYING's host package guard to install the full toolkit.
Use `--shm-size=8g`, a dedicated output/cache directory, and non-root UID/GID when
the base image permissions permit. Do **not** mount the Docker socket, whole
home, SSH keys, DeepSeek credential file, or host `claw` environment. The
upstream privileged interactive launcher is unnecessary for headless testing.
Use a dedicated Docker network or host-loopback connection; no SSH forwarding.
Both images have the explicit `/isaac-sim/python.sh` entrypoint, so pass only
its Python arguments to `docker run`. If running as container root, Isaac's
`OMNI_KIT_ALLOW_ROOT=1` must be an explicit runtime choice; prefer the image's
Isaac user with task-owned writable cache/output mounts when possible.

Policy container entrypoint:

```bash
/isaac-sim/python.sh -m isaaclab_arena.remote_policy.remote_policy_server_runner \
  --host 0.0.0.0 --port 5555 \
  --policy_type isaaclab_arena_gr00t.policy.gr00t_remote_policy.Gr00tRemoteServerSidePolicy \
  --policy_config_yaml_path isaaclab_arena_gr00t/policy/config/g1_locomanip_gr00t_closedloop_config.yaml \
  --policy_device cuda
```

The server must complete model loading and answer the native protocol probe
before the client starts. Do not publish unauthenticated port 5555 externally;
on a dedicated Docker network it need not be host-published at all.

Before launching a server, mount this directory read-only at `/checks` and run
`/checks/probe_model.py --output /eval/model-probe.json` inside the `gr00t`
image. It rechecks both weight hashes, executes a real BF16 Flash Attention 2
CUDA kernel, loads the real policy, and discards two actual native mapped
action chunks after checking their `(1, 50, 50)` contract. It records model
latency and memory. The inputs are explicitly **synthetic** and the report
always sets `physicalDemoAccepted=false`; passing is not a grasp/demo result.

Client container command, using `groot-policy` as a dedicated-network DNS name:

```bash
/isaac-sim/python.sh isaaclab_arena/evaluation/policy_runner.py \
  --policy_type isaaclab_arena.policy.action_chunking_client.ActionChunkingClientSidePolicy \
  --remote_host groot-policy --remote_port 5555 \
  --num_steps 1500 --num_envs 1 --headless --enable_cameras \
  --device cpu --policy_device cuda \
  galileo_g1_locomanip_pick_and_place --object brown_box --embodiment g1_wbc_joint
```

The matched policy was trained with CPU physics, so the initial official
baseline uses `--device cpu` while rendering and VLA inference use the GPU.
This is **not GPU-physics acceptance**. A separate `--device cuda` run must be
identified explicitly and judged on its own measurements. `1500` steps may
span automatic upstream episode resets; those resets must never be accepted
as object transport. First run the unmodified policy, then add the bounded
episode/backend/contact witness needed for harness acceptance. An upstream
`success_rate` alone is insufficient evidence for grasp/carry/place/release.

## Primary sources

- [Pinned installation Dockerfile](https://github.com/isaac-sim/IsaacLab-Arena/blob/aad4f25f44cc439c363c2b60f1fd170dfd10d2a5/docker/Dockerfile.isaaclab_arena)
- [Pinned local and remote G1 evaluation](https://github.com/isaac-sim/IsaacLab-Arena/blob/aad4f25f44cc439c363c2b60f1fd170dfd10d2a5/docs/pages/example_workflows/locomanipulation/step_5_evaluation.rst)
- [NGC PyTorch 24.07 contents](https://docs.nvidia.com/deeplearning/frameworks/pytorch-release-notes/rel-24-07.html)
- [Isaac Sim 5.1 container instructions](https://docs.isaacsim.omniverse.nvidia.com/5.1.0/installation/install_container.html)
