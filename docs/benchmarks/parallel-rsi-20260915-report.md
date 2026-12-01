# Native DSH cleanup, stereo and first concurrent trial batch

Date: 2026-09-14–15, Asia/Shanghai. The single-task batch is complete:
**2/2 model/observation connections, 1/2 physical closed-loop coverage, 0/2 box
transfers completed.** No additional algorithm-tuning trials were run.

## Delivered interface and repository changes

- Removed the retired Python Agent core, OpenClaw channel adapter, obsolete
  launch/sync scripts, standalone HTML Dashboard and their obsolete tests/patches
  from `main`. Generic Protocol v2 libraries and current Python simulator/ROS
  utilities remain. Deleted code is recoverable from Git history.
- Rebuilt the [README](../../README.md), [documentation index](../README.md),
  [quickstart](../guides/getting-started.md), [package map](../reference/packages.md)
  and [canonical architecture](../migration/ARCHITECTURE.md). Historical designs
  and evidence are explicitly distinguished from current operation.
- Dashboard **Reset simulation** uses the existing native full-world lifecycle
  service and retains the DSH session, history and generated files. Human Stop
  remains available during reset. The ClawSpine settings card uses the native
  plugin slot with a collapsed-by-default disclosure and persistent unsaved draft.
- Model selection is independent of the controller: the same native no-VLA body
  can use the subscription route or `deepseek-official/deepseek-flash`.

The UI changes passed component rendering, interaction, typecheck/build and 136
UI tests. Those mock-RPC screenshots are not presented as full live browser/GPU
acceptance. Existing user DSH/Isaac/Ollama services were not restarted.

## Real stereo GPU evidence

[GPU job 49765](https://ak.mondorobotics.com/jobs/49765) completed on one allocated
GeForce RTX 4090. Actual sensor results:

| Property | Measured result |
| --- | --- |
| Delivered RGB, each eye | 1920 × 1080 |
| Raw square-pixel render raster | 1920 × 1108 |
| Horizontal / vertical FOV | 120.0000025° / 89.9735063° |
| Optical baseline | 0.0649999976 m |
| Distinct left/right image bytes | Yes |
| Actual renderer | GPU 0; renderer multi-GPU disabled |
| Bounded raw-ray point cloud | 2,368 points |
| Body smoke duration | 326.315 s, including startup and shutdown, excluding cache-copy preparation |
| Robot skill admissions / LLM queries | 0 / 0 |
| Owned body exited | Yes |

This is genuine scene/sensor/standing initialization, **not a completed robot
task**. The 65 mm baseline is configurable and remains a research assumption
until the physical sensor is chosen. RGB tools default to uncropped 960 × 540;
depth exports are 960 × 540 from each eye. RTX metric depth is not a simulated
stereo-matching algorithm or a claim about real-camera depth noise.

![Actual left-eye image from the dedicated GPU smoke](../assets/gpu-stereo-left.png)

Unedited pre-task sensor image from job 49765. It shows the expanded field of
view and real G1/scene rendering, not a successful grasp or transfer.

The first local GPU check exposed an actual renderer limitation: ordinary RTX
5.1 pinhole rendering ignored pixel-aspect conformance and produced only 88.507°
vertical FOV. The corrected implementation renders the matching optical aspect,
then explicitly resamples to 1080p without cropping. It preserves raw-ray geometry
for the point cloud, rather than inventing a new focal length in metadata.

A subsequent real-data check found that rounding world points to five decimal
metres caused up to 0.095864 px error on rays only 5 cm away. Seven decimals reduce
the error on the **same recorded raw rays** to 0.001235 px; the original 0.03 px
test tolerance was not relaxed. This numerical correction passed the close-range
regression and the 63-test CPU simulator suite in the pinned image.

See the platform's `tools/vla_isaac/STEREO_CAMERA.md` for the exact ISP mapping,
raw/delivered intrinsics, depth sample semantics and camera configuration.

## Frozen concurrent experiment

The batch uses native DSH, not a restored HR Supervisor or an outer developer
acting as the robot. Each worker has its own code checkout, editable modules,
DSH home/session, human settings, credentials, ports and writable local cache.
Only public asset cache bytes are copied from an immutable shared seed.

| Input | Value |
| --- | --- |
| Batch | `clawspine-galileo-flash-20260915-r3` |
| Scheduler job | [49793](https://ak.mondorobotics.com/jobs/49793) |
| Cluster / allocation | `baidu_4090`, 2 GPUs / 2 workers |
| Task families / repeats | 1 / 2 |
| Task wall budget | 300 s per native user goal |
| Main source | `3e961ddb9e7d913dd818f2611fe40c44f77afb78` |
| Platform source | `3f05a7b7d75b1ddaf210ee1e1bf769709d5f20ad` |
| DSH / Node | 0.1.5-alpha.1 / 24.15.0 |
| Configured provider / API model | `deepseek-official` / `deepseek-flash` |
| Scene / seed | Galileo single-box / 42 |
| Controller | Same G1 43-DoF embodiment, Homie V2, direct upper-joint/base-velocity Low Reflex; no VLA |
| Observations | Robot sensing and third-person image enabled; privileged scene information off |
| Physics scheduling | Synchronous by default |

The spoken goal is unchanged:

> 把货架上的小棕色箱子搬到旁边桌上的蓝色筐里。

Both trials may independently write modules or choose native subagents. The
collector follows DSH's actual parent/child identities and public child-session
addresses, not an invented HR directory or common working-directory assumption.
It records generated source changes, executed Low Reflex versions, model/tool
trajectory, physical admissions and updated observations. Missing or interrupted
attempts remain in the planned denominator; there is no best-of-retry selection.

This is a **single-task development benchmark**, not a diverse manipulation
score, adversarial RSI sandbox, policy-distillation result or sim-to-real claim.
The process boundary is not a same-UID security sandbox. A model self-report is
not goal evidence; outer checks use measured containment, release/support and
simulation-time stability. Communication, physical closed-loop coverage and task
completion are reported separately.

## Actual trial results

Both native roots actually used `deepseek-official/deepseek-flash`. They ran on
the **same worker node with two different physical GPUs**, not two processes
sharing GPU 0. CUDA visibility and the actual renderer settings were 0/0 and 1/1.

| Measured item | Worker 0 | Worker 1 |
| --- | --- | --- |
| Trial suffix | `2492326fb7553516` | `7823329c0bb0b063` |
| Native task window | 300.093 s; timeout | 48.841 s; native model request error |
| Native model responses | 70 | 20 |
| Root tool calls / nested results | 83 / 21 | 29 / 0 |
| Returned image blocks | 14 | 4 |
| Body execution admissions | 12 | 0 |
| Measured control steps | 437 | 0 |
| Simulation time advanced during window | 16.92 s | 0 s |
| Communication evidence | Passed | Passed |
| Physical image/action/feedback chain | Passed | Not covered |
| Box transfer | Not completed | Not completed |
| Owned DSH/body processes stopped | Yes | Yes |
| Private temporary caches removed | Yes | Yes |
| Retained trial directory size | About 22 MB | About 6.9 MB |

Worker 0 wrote six source/notes files, including `arm_ik.py`, `arm_kin.py`,
`perceive.py`, `LESSONS.md`, `reflexes/probe_hold.py` and
`reflexes/box_transfer.py`. The two named Python Low Reflexes were genuinely
registered and executed; the body journal records their source digests and
20 / 64 / 50 ticks across their executions. Other admissions used the same
native physical service. Maximum measured joint displacement was about 1.182 rad.
The model subsequently received new camera/depth/third-person observations and
continued reasoning. It was still debugging its kinematics/IK approach at the
deadline. **The box's initial and final poses are identical.** Base displacement
was only 7.7 mm; this is not meaningful navigation or a partial transfer claim.

Worker 1 wrote `percept.py` and `percept_tool.mjs`. Its generated tool definitions
first failed registration checks and then contained a `required: true` property
where JSON Schema requires an array. The native turn ended with
`INVALID_REQUEST`, HTTP 400, for the generated `robot_act` schema. The raw runner
status `settled` means the turn ended, **not that it completed normally or solved
the task**. This was not a conservative refusal and must not be reported as a
GPU disconnection. No physical command was admitted and the box remained still.

Worker 1's cleanup finished at 16:58:24 UTC; worker 0 remained active until
17:03:00 UTC. Their actual GPU IDs, distinct body/session clocks, independent
state/code paths and cleanup receipts establish this two-worker isolation check.
There was no separate adversarial cancellation/fault-injection experiment.
Neither model created a native child agent in this batch; child-session collection
has native-protocol/unit coverage, not an observed spawned-child robotics trial.

The scheduler reports **SUCCEEDED** because both workers produced terminal
receipts and exited. It is not a task-success score. Job creation-to-completion
was 13 min 56 s with two requested GPUs: about **0.464 GPU-hours** using scheduler
wall time, including preparation/startup. This tiny batch does not establish
scaling efficiency, multi-node throughput or statistical success probability.

### Post-trial foundation repair—not a rerun

Inspection confirmed that worker 1 read our shipped plugin example, which also
omitted DSH's required `output` definition. The example was therefore an
infrastructure/documentation defect, not something to blame solely on the model.
After both trials ended, it was fixed to include a valid output schema and render
function. The workspace guide now explains standard `required` arrays, explicit
`{}` for empty Code Mode arguments, and inspecting actual structured results.
A new test loads and executes the shipped example through the real native DSH
registry with a read-only fixture; the runtime suite now passes **80 tests**.

These are post-trial changes and do not alter the frozen scores above. We did not
add another HR or a new mandatory semantic validation layer. Robust recovery from
arbitrary model-generated invalid tool schemas remains a native DSH/RSI follow-up;
this batch showed that such a schema can terminate a subsequent model request.

## Deployment findings and preserved failures

The system's `dev_A800` alias was used for preparing and verifying the Beijing
NAS. Its default Isaac environment was 5.0, so it was not used as a substitute
for the target simulator. The target platform image contains both versions;
the actual body uses `/opt/miniforge/envs/isaacray510/bin/python`, pinned Arena/Lab
source and a versioned auxiliary Python overlay. This is a separately verified
deployment, not a byte-identical claim about the local Docker image.

The isolated submit client is md-ai-kit 2.1.1. Actual Central schema checks matter:
it rejects `git_workspace.repos[].dest_dir`, despite that field existing in an
older client Git utility. The materializer now omits it; callers prepare their
fixed foundation paths separately. An HTTP-400 rejected submission admitted no
trial. The earlier `r1` and rejected `r2` release records are not task scores.

| Probe / job | Outcome and interpretation |
| --- | --- |
| 49698 | Private GitHub source preparation failed before the workload; no robot task |
| 49702 | Target runtime/GPU metadata probe passed |
| 49707 | Git/LFS objects were prepared, but later worktree preparation failed; exact Central exception unavailable |
| 49708 | Identified missing `pyzmq` before scene readiness |
| 49716 | Identified missing `lightwheel_sdk` before scene readiness |
| 49722 | Cold scene initialization exceeded 600 s; retained timeout, no task admitted |
| 49765 | Corrected stereo/standing GPU smoke passed with private warmed asset cache |
| Local `probe.jbsSw5` | Actual FOV mismatch exposed, not hidden |
| Local `probe.f43Xes` | Stopped only our probe when an existing Ollama independently reclaimed VRAM; not a corrected-camera failure |

No foreign GPU process was killed. Temporary probe caches were removed only
after their owned processes stopped. The public cache seed contains 193 payload
files / 1,446,261,470 bytes; source-before, source-after and independently computed
target hashes agree. Manifest SHA-256:
`b233c47e310919176817bee721e311f67a5c1943682c948f03f8609b4e004526`.

DeepSeek text/tool and image/tool canaries succeeded. The current API returned
`deepseek-flash`; no unreported weights revision is inferred from the UI label.
Direct DeepSeek and NVIDIA asset access worked from the developer environment;
model traffic forwarding was not needed there. Actual trial connectivity and
model identities are determined from the native receipts.

## Reproduce and inspect

Follow [the concurrent runner guide](parallel-rsi.md) to materialize a new release,
prepare clean per-worker checkouts/foundation, submit and collect. Do not reuse an
admitted result directory or modify a running worker's code from outside.

Local interactive launch remains:

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_rsi.mjs \
  --model-provider deepseek-official --model deepseek-flash
```

The local native Dashboard uses port 8889 and opens in a graphical terminal.
Parallel workers have independent loopback ports; they do not open another
chat UI or expose body-control endpoints to the LAN.
