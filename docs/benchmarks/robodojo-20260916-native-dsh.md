# RoboDojo native DSH integration — 2026-09-16

The official RoboDojo dual-X5 environment is connected to an ordinary native
DSH session. A real model-driven interface acceptance run passed: observations,
joint control, CuRobo end-effector control, native image attachments, real DSH
window recording, private official evaluation, and owned-service cleanup were
exercised. This development hold check is **not a successful stacking episode**.

## Start it

From the `ClawSpine` repository root:

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 corepack pnpm@11.7.0 dsh:dojo \
  --task stack_bowls --seed 0 --layout 0 --record-ui
```

The launcher opens an interactive native session on port 8891. Add
`--evaluate --wall-seconds 180` to dispatch the official instruction once and
collect its independently stored result. `--list` exposes the pinned inventory;
task configuration, seed and layout are selected before starting an episode.
The native task operator never receives the private evaluator or goal predicates.

See the [integration guide](../../playground/tools/robodojo/README.md) for image
setup, model selection, recording and the separately labeled acceptance driver.
The [maintained benchmark inventory](README.md) distinguishes this interface
from other embodiments and previously measured task scores.

## Real native interface acceptance

Run: `dojo-dsh-20260916-acceptance-04`. Its public instruction asks the native
model to inspect the robot, briefly hold its measured posture using joint and
end-effector control, then inspect the receipts and state. The outer dispatcher
issued **zero robot actions**. All actions came from correlated native model
tool calls; the hold targets were read and chosen by that model.

| Measurement | Observed result |
| --- | --- |
| Model / reasoning | `deepseek-official/deepseek-v4-pro` / `max`, inherited from the user's DSH configuration |
| Native session | `f349ef2f-c939-463a-9ece-d903b6f6d0c4` |
| Scene / robot | Official `stack_bowls`, seed 0, layout 0; original `dual_x5` |
| Native model responses / tool calls | 6 / 10; all 10 tool results successful |
| Camera attachments | 6, from two reads of all 3 official cameras |
| Joint execution | 5 completed control steps, 0.2000000095 simulated seconds |
| EE execution | 5 completed control steps, 0.2000000095 simulated seconds |
| Native IK | 10 `Success` results across both arms |
| State observations | Before and after the measured actions |
| Task wall duration | 68.714 seconds; no timeout or interruption |
| Automatic interface acceptance | All 14 checks passed; native and body request IDs matched |
| Actual DSH window video | H.264, 2560 × 1440, 15 fps, 1,165 frames, 77.666667 seconds |
| Camera-only video | 11 frames / 0.44 seconds; 0.400000019-second physics span |
| Frozen runtime / cleanup | Frozen integration and first-party packages unchanged; DSH, lifecycle server and container stopped |
| Benchmark task verdict | `null`; development acceptance contributes **zero** benchmark episodes |

The pinned DSH catalog marks `deepseek-v4-pro` as text-only. DSH's model projection
replaces images with omission placeholders for that route; the original native
tool results and UI retain the actual images. Therefore six image attachments
and later model responses establish the observation transport, **not visual
reasoning by this model**. Proprioceptive joint/EE control was actually exercised.
No vision capability or different model ID was silently substituted.

The simulator advances physics only on control calls. The native UI can show a
STALE frame-age badge while physics is paused; capture timestamps are retained,
not refreshed artificially. The 3D tile explicitly reports no model because a
dual-X5 URDF preview is not supplied. Real RGB cameras are available through the
camera selector and native tools. A brief Chrome translation popup appears over
the left sidebar in the recording; the conversation and camera remain visible.

## Evidence

- [Actual native DSH screen recording](/home/user/.local/state/clawspine/dojo-dsh-20260916-acceptance-04/browser/recording/dsh-live.mp4)
- [Automatic acceptance checks](/home/user/.local/state/clawspine/dojo-dsh-20260916-acceptance-04/native-acceptance.json)
- [Native task and correlated model evidence](/home/user/.local/state/clawspine/dojo-dsh-20260916-acceptance-04/trial-result.json)
- [Physical action receipts](/home/user/.local/state/clawspine/dojo-dsh-20260916-acceptance-04/physical/action-receipts.jsonl)
- [Full native session journal export](/home/user/.local/state/clawspine/dojo-dsh-20260916-acceptance-04/native-session-f349ef2f-c939-463a-9ece-d903b6f6d0c4.json)
- [Run, model, recording and cleanup receipt](/home/user/.local/state/clawspine/dojo-dsh-20260916-acceptance-04/run.json)
- [Visual review and full-video decoding audit](/home/user/.local/state/clawspine/dojo-dsh-20260916-acceptance-04/visual-review.json)
- [Frozen first-party package manifest](/home/user/.local/state/clawspine/dojo-dsh-20260916-acceptance-04/native-packages.json)
- [Frozen simulator adapter manifest](/home/user/.local/state/clawspine/dojo-dsh-20260916-acceptance-04/integration-manifest.json)

The screen video SHA-256 is
`0a4ed66d792d40d3774a1b82b5ecb29fe17c1eaa3df38c23f13f7ce2d2f9f441`.
Full ffmpeg decoding passed; pre-task, mid-video and final screenshots were
visually inspected. The recorder captures an owned real Chrome X11 window,
not a reconstructed conversation or a simulator-only video.

## Official task evaluation

A separate `stack_bowls` evaluation (`dojo-dsh-20260916-eval-05`, seed/layout 0,
180-second wall budget, same configured model) completed with **0/1 task
successes**, official reward/score **0**, and **zero physical control calls**.
The exact official goal, “Stack the three bowls together.”, entered through the
native user API with only the public wall budget appended. The model produced
11 responses, 14 root tool calls and one nested camera call. It wrote three
OpenCV/ASCII image-analysis scripts but did not reach a robot action before the
deadline. The outer dispatcher cancelled the task and drained the simulator;
the infrastructure result passed and the task verdict remained false.

The model reused the run's retained `initial-observation.json` for image
processing. That artifact contains the same public RGB/proprioception data as
the observation API, not private predicates, scene object transforms or layouts.
The recorded calls and generated source reads were inspected; this experiment
does not claim an OS-level sandbox. Direct image input to the selected language
model remained unavailable, and no model switch was made.

The DSH screen recording is **190.133333 seconds**, 2560 × 1440, H.264 at 15 fps;
full decoding and screenshots passed review. All owned services stopped and
frozen runtime hashes were unchanged. The 182.402-second outer observation time
includes cancellation/finalization after the 180-second task budget. This is
one bounded official-goal attempt, **not the full official leaderboard
protocol or a score across all 42 tasks**. The development hold check contributes
zero episodes and is excluded from this 0/1 result.

- [Official-goal DSH recording](/home/user/.local/state/clawspine/dojo-dsh-20260916-eval-05/browser/recording/dsh-live.mp4)
- [Native trial and official judge result](/home/user/.local/state/clawspine/dojo-dsh-20260916-eval-05/trial-result.json)
- [Post-run audit, generated source hashes and video hash](/home/user/.local/state/clawspine/dojo-dsh-20260916-eval-05/postrun-audit.json)

## Implementation and preserved development attempts

- The generic dual-arm platform exposes real camera/state reads and joint/EE
  trajectories through native DSH tools. Native human stop, caller authority,
  module composition and settings are reused. The transport serializes actual
  execution, deduplicates requests and retains ownership until cancellation drains.
  A drain receipt means the action queue is empty; it does not assert zero joint
  velocity. Reset requires a separately recorded outer attempt.
- The launcher freezes core/runtime/UI packages and the simulator adapter into
  each private run, records external dependency links, and keeps actor and
  evaluator credentials separate. The upstream task/asset cache remains read-only.
  CuRobo templates are resolved into per-run configuration files with hashes.
- All 54 task configurations × 3 seeds passed first-layout path resolution
  checks. Source inventory and 15,365 asset hashes passed. This does not claim
  162 simulator executions or successful execution of every task family.
- `trial-01` failed before task admission: the old joint-smoke image used
  `cuda-pathfinder==1.3.1`, incompatible with `cuda-core==0.7.0` for actual GPU
  kernels. An independent repair probe then found nonstandard Isaac CUDA header
  paths. The corrected image pins pathfinder 1.4.2 and exposes existing CUDA
  headers/libraries without replacing Torch. Both failed probes remain.
- The [successful isolated planner probe](/home/user/.local/state/clawspine/dojo-planner-repair-20260916/probe-02/planner-probe.json)
  exercised real single/batch warmup, FK and two native IK queries in 39.93
  seconds. [Repair provenance](/home/user/.local/state/clawspine/dojo-planner-repair-20260916/repair.json)
  preserves all image IDs and previous attempts.
- `trial-02` loaded the real scene/planner/cameras but stopped before task
  admission because the launcher read its newly created DSH log too early.
  `trial-03` was stopped before simulation allocation after an independent real
  Cordis startup check found an omitted optional lifecycle configuration was
  incorrectly validated as `{}`. Both issues were fixed for a new run; neither
  earlier attempt is presented as a native task result.
- Separate native UI component checks used explicitly synthetic images, no
  model and no task. They verified actual plugin loading, camera selection and
  Stop/Resume before the real acceptance run. These are not robot task evidence.

ClawSpine HEAD: `f5585c5dcef8bc2e1704f878b08b4adcd8a032d9`, plus preserved
local changes recorded by the frozen manifests. DSH ABI: `0.1.5-rc.2`.
RoboDojo: `ee67a1468510da7624a089164402359f2afc72c8`; assets:
`0a709fe7863f6c869a8d141676585a883fce4270`.
Simulator image: `sha256:a6c0431325fc86ff15def6f236449c8e3a70d2ac7ef6d640c01891b5c3ffdab0`
(`clawspine/robodojo:isaac5.1-ee67a1468510-planner2`).

Latest portable acceptance: `pnpm check` passed, including 26 Dojo/recording
JavaScript tests and 23 Python tests. The maintained benchmark index participates
in `check:docs`; repository instructions require its update when benchmark
availability changes. No commits or pushes were made.

After these frozen runs, a launcher convenience adds the official public goal
as `TASK.md` for interactive sessions. This changes neither the tested robot
plugin nor the evaluator; the recorded runs above retain their original source
snapshots and do not retrospectively claim this later interactive context file.
