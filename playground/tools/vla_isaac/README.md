# G1 VLA mobile manipulation integration

Status (2026-09-11): **The standalone Docker/GR00T/Isaac physical witness passed.**
One bounded episode made 21 real policy queries, lifted the box 0.153 m,
carried it 1.235 m under continuous bilateral contact, placed it in the blue
bin, released it, and satisfied the full 0.5 s supported/low-motion settling
window. All 4,301 physics samples independently replay to the same result.
The launcher cleaned up its containers and returned GPU memory to the desktop
baseline. See [RUNNING.md](RUNNING.md) for the one-command test.

This pass explicitly uses `--disable-support-sleep`: only the box/bin sleeping
thresholds change, so real support forces continue being solved and reported.
The model, WBC, mass/friction/gravity and witness thresholds are unchanged.
The earlier upstream-sleep experiment remains recorded as **incomplete**; its
sleeping object stopped reporting support forces. No force values were invented.

**This is not yet a deployed DSH/Harness mobile-manipulation demo.** The trusted
HR/Core contracts and Python lifecycle are implemented and tested separately;
the production host/transport, native UI telemetry, and cancellation integration
remain to be connected. The default navigation deployment is unchanged.

## Selected reproducible baseline

- VLA: NVIDIA `GN1x-Tuned-Arena-G1-Loco-Manipulation`, `gn1_6`, pinned revision
  `dfe74af855007f26093f362cd2d7a2f404b64b93` (GR00T N1.6).
- Arena: `feature/arena_v0.2_on_lab_2.3`, pinned
  `aad4f25f44cc439c363c2b60f1fd170dfd10d2a5` — Isaac Lab 2.3 / Isaac Sim 5.1.
- GR00T source: `e29d8fc50b0e4745120ae3fb72447986fe638aa6`.
- Task: `galileo_g1_locomanip_pick_and_place`, `brown_box`, `g1_wbc_joint`.
- Scene: the matched Galileo room, source shelf, brown box and blue sorting bin.
- Robot: 43-DoF G1 with Dex3 geometry and the matched decoupled whole-body controller.
- State groups: arms 7+7, hands 7+7, waist 3 (31 values).
- VLA output groups: the same joint groups, base height 1 and navigation 3
  (35 values per predicted timestep, horizon 50). These are not a raw 43-motor
  command vector: use the pinned Arena mapping and WBC controller.

GR00T N1.7 is newer, but its current reference workflow and the latest Arena
release target Isaac Sim 6.0. The above *post-trained mobile-manipulation policy*
has a matched 5.1 recipe; a generic N1.7 base model is not an equivalent trained
G1 controller. The model card restricts this checkpoint to non-commercial use.
Its hand action statistics are constant zero: the baseline is bimanual box
handling with a fixed hand posture, not learned dexterous finger grasping.

Primary references:

- [Pinned model](https://huggingface.co/nvidia/GN1x-Tuned-Arena-G1-Loco-Manipulation/tree/dfe74af855007f26093f362cd2d7a2f404b64b93)
- [Matched evaluation recipe](https://github.com/isaac-sim/IsaacLab-Arena/blob/aad4f25f44cc439c363c2b60f1fd170dfd10d2a5/docs/pages/example_workflows/locomanipulation/step_5_evaluation.rst)
- [Arena compatibility table](https://github.com/isaac-sim/IsaacLab-Arena#version-compatibility)
- [NVIDIA's newer G1 reference workflow](https://docs.nvidia.com/learning/physical-ai/gr00t-e2e-workflow/latest/index.html)

## Prepared local artifacts

Sources and model files are outside the repositories, under
`~/.cache/clawspine/vla/`. The verified seven-file inference download occupies
6,573,787,333 bytes, excluding optimizers, training data and alternate checkpoints:

```
sources/isaaclab-arena/
sources/isaac-gr00t/
models/groot-n1.6-g1-loco/download-manifest.json
```

Do not use the Hugging Face repository's unpinned default branch: at inspection
time its config described a different model/horizon. Both safetensor SHA-256
digests are recorded in the manifest and verified against primary LFS metadata.

## Harness integration boundary

```
Mission Operator -> Mission Agent -> invoke_hr_manipulation
  -> Manipulation HR (native DSH conversation / Trajectory)
  -> execute_manipulation (one bounded, host-owned episode)
  -> Core ownership of chassis + arms + hands
  -> GR00T observations/action chunks -> matched WBC -> Isaac G1
  <- measured grasp/carry/placement/release/stop witness
```

`@clawspine/hr-manipulation` is opt-in. Default six-Agent navigation deployments
are unchanged. A successful `manipulation_complete` requires an exact matching
host-only receipt; LLM prose and predicted actions are not completion evidence.
The episode includes its own approach/pick/carry/place, so Navigation must not
independently command the chassis at the same time.

Keep semantic Safety intent review asynchronous and retain the one-second
runtime/watchdog liveness boundary. Do not describe validation of array shapes,
finite values or physical limits as the future learned Safety Intent Kernel.
The kernel remains separate and unimplemented.

## Independent physical witness

`vla_isaac/evidence.py` consumes simulator **measurements**, not desired poses:

- Dynamic, gravity-enabled object; no attachment constraint.
- Lift with sustained bilateral grasp contact.
- Robot and object transport while grasp contact persists.
- Destination containment/contact, release, low speed and settled stop.
- Monotonic samples and an actual policy-query counter.

It deliberately leaves `resourcesReleased=false`; the owning Core integration
must confirm release independently after execution. The standalone
`docker/probe_vla_contacts.py` records real filtered normal forces every physics
step (200 Hz), geometry/containment, camera RGB/depth, and dynamic-object and
attachment checks. It disables automatic episode resets and never attaches,
teleports, or issues a scripted hand-opening command. The upstream box task's
proximity-only success condition is insufficient by itself for this stronger
demo acceptance.

Tests (no GPU, model, or simulation):

```bash
PYTHONPATH=tools/vla_isaac /usr/bin/python3 -m pytest tools/vla_isaac/test -q
```

## Docker environment and remaining work

The user selected Docker on 2026-09-11. Docker Engine 29.8.0 is installed, with
data under `/home/user/.local/share/clawspine-docker`. NVIDIA CDI uses the
`nvidia-container-toolkit-base` 1.20.0 package and Docker's native
`--device nvidia.com/gpu=0`; the host GRID driver protection is unchanged.
No `libnvidia-container1` or replacement GPU driver was installed. Driver
570.172.18 and the validated host `claw` environment remain unchanged.

Container CUDA memory operations, Isaac 5.1 RTX/physical-cube rendering, and
two real GR00T GPU queries with synthetic inputs have passed. The latter uses
verified weights and produces `(1,50,50)` float32 chunks; it is explicitly not
a physical manipulation acceptance. Shared-base `arena` and `gr00t` images
isolate incompatible Python dependencies; see `docker/README.md`.

The recorded official baseline returned `success_rate=1.0` for one CPU-physics
episode with 20 actual model queries. Its auto-reset/proximity metric is kept
separate from the subsequent single-reset contact-witness probe above. GPU
inference and RTX rendering do not mean the matched CPU-physics experiment
passed GPU-physics acceptance.

Next: connect the bounded backend to the production Core tools/receipt, then
run the native DSH Mission,
Stop/cancellation, and full cleanup acceptance.
Background enrichment should preserve the trained manipulation workspace and
must be explicit in the scene manifest.
