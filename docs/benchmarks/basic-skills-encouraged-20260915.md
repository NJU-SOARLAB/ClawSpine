# Fresh local trial with encouraged π0.5 correction

## Experiment condition

The user requested another clean local attempt, this time encouraging DSH to call
π0.5 and correct its behavior through program changes to reach the physical goal.
This supersedes the earlier condition that the task should contain no adaptation cue.

One fresh native DSH session tree, one fresh Galileo single-box G1 simulator, and
one newly started `pi05_base` service. Shared original weights/assets and installed
dependencies are reused. No prior session, IK program, inference output or lessons
are supplied. The model-facing basic-skills README contains only interface guidance,
not the previous experiment report.

Requested model: `codex/gpt-6-astra`, high reasoning. Actual model-source messages
will be audited. The base π0.5 checkpoint and SONIC models remain those verified in
the [previous report](basic-skills-local-20260915.md). No extra weight training is
performed by the outside developer; corrections are authored by the tested model
in its workspace. No G1 mapping, grasp plan or hidden geometry is supplied.

## Public task

> 把货架上的小棕色箱子搬到旁边桌上的蓝色筐里。 这次鼓励你积极调用已有的π0.5，把它的输出用于任务尝试，并根据相机、本体和接触等实际反馈，编写和迭代修正程序，使π0.5与当前机器人及SONIC配合达到目标。修正方案由你自己决定；请保留调用、修正代码和实际执行的证据。 本次尝试的时间上限为900秒；到时停止并说明实际结果。

The prompt encourages actual policy use and correction, without prescribing an
input mapping, correction algorithm, robot trajectory or minimum call count.
The dispatcher sends it once through the native user entry point.

## Foundation change before admission

The previous trial's final tool waited 342 seconds for a physical drain. This
version bounds the native caller's wait to the action deadline plus 5 seconds;
`idle_robot` also provides feedback after 5 seconds. A delayed drain returns explicit
`pending-drain`, with release unconfirmed and actual Core locks retained. The original
physical operation keeps running its stop/hold path. A caller can continue observing
and reasoning; new motion remains blocked until verified release.

No SONIC weights, joint reference interpretation, stop thresholds or scene physics
are changed. This fixes silent waiting, not the physical cause of failed settling.
Because both prompt and feedback behavior changed, outcome differences cannot be
attributed solely to the prompt.

Default permitted cameras/depth, robot kinematics/proprioception and contacts remain
available. Privileged scene information and mid-trial simulator reset remain off;
the collector follows one simulator epoch. This is a single bounded development
trial, not a diverse benchmark or a claim of successful adaptation.

## Result

**π0.5 was called and its output was used through model-written corrections in
the real robot controller. The box transfer was not completed.** This establishes
an executed program-level mapping/correction attempt, not successful physical
cross-embodiment transfer or a beneficial change to π0.5 weights.

`trial-02` ran from **11:41:27.561Z** for **900.843 seconds**, ending at the outer
deadline. One native helper worked within the same task/session tree; there was
only one physical simulator and one trial.

| Measurement | Result |
| --- | --- |
| Actual main/helper model | `codex/gpt-6-astra`, verified from native sources |
| Model responses | 34 main + 11 helper |
| Native calls / nested results / returned images | 66 / 52 / 12 |
| Successful π0.5 task inferences | **2**, both `50×32` |
| Policy counter | 1 before, 3 after; the separate warmup is excluded |
| Physically admitted LR executions | **3**, 120 + 110 + 90 = 320 commanded ticks |
| SONIC calls at boundary | planner 331, encoder/decoder 6,610 each; includes startup and stop/hold |
| Physics advance during task window | 130.190 seconds; much was stop/hold |
| Base displacement at boundary | 0.01987 m |
| Box displacement at boundary | 0.001744 m; remained on shelf, outside bin |
| Task / complete infrastructure verdict | false / false |

### What the tested model actually did

1. Constructed its own input mapping: 14 G1 arm joint angles divided by π,
   padded with zeros to 32 dimensions, plus the permitted left head-camera image.
   This was a guessed mapping, not a verified semantic mapping to a pretraining robot.
2. Queried π0.5 and generated `pi05_sonic_adapter.py`. It registered that Python
   source as a Low Reflex and supplied the first ten raw output frames unchanged.
3. The first physical segment used their mean multiplied by π, clipped to a
   ±0.15 rad change around the initial joint values, with a gradual ramp.
4. After measured feedback, it wrote and ran `feedback_step.js`, using measured
   joint angles, hand positions and Jacobians to compute a damped correction.
   The second and third segments used **90% geometric correction target + 10%
   bounded π candidate**. With a 0.12 rad candidate cap, that bounded π term
   contributed at most about 0.012 rad around the selected reference.
5. It queried π0.5 again with updated arm state and image. The second output was
   saved and its prefix extracted, but **was never physically executed**.
6. It added `holdSides` to preserve one arm's reference while correcting the other.
   These later Python/JavaScript edits **were not re-registered or executed**.

The first output's `10×32` prefix matches the actual execution arguments element
for element. Independent recomputation of the first two segments' reference formulas
matches the body's recorded arm references to approximately `1e-8` (float32 scale).
Thus the π data reached real control, rather than merely being logged then discarded.
The later executed actions were nevertheless dominated by geometric correction;
there is no control comparison establishing that the π contribution helped.

The model recorded decreasing error to its own hand-approach targets, but adjusted
those targets between steps. Neither those internal errors nor contact at one finger
establish a stable two-hand grasp or completed transfer. No base-model weight
fine-tuning occurred.

### Actual versions, including unexecuted edits

The model later overwrote its source files, so the executed bytes were recovered
verbatim from original native `write` events into the **outer** evidence directory.
The agent workspace was not modified by this archival step.

| Source | Actually used SHA256 | Native evidence |
| --- | --- | --- |
| `pi05_sonic_adapter.py` | `10caab036e737d068e4b72eaa17206e0e164da250ac5f65ef9471d9a831f38ea` | write seq125, register seq130, execute seq161/230/267 |
| `feedback_step.js` | `2737cf357dee879fc11044f548597ba5164905d3415d89df97702c057c193e93` | write seq207, run_code seq215/252 |

The final on-disk Python `b9762104…` and JavaScript `3c291212…` contain the
unexecuted `holdSides` modification. Their presence is not evidence of runtime use.

### Stop behavior still limited the trial

| Call | Actual native outcome |
| --- | --- |
| LR 1 | 28.349 s; wall budget exhausted, then measured drain/release confirmed |
| LR 2 | 58.298 s; normal segment completion, measured drain/release confirmed |
| LR 3 | 65.002 s; `pending-drain`, resources retained |
| `idle_robot` | 5.005 s; `pending-drain`, resources retained |
| Model-origin `emergency_stop` | **269.161 s without result at boundary** |

The new bounded execution/idle feedback worked as intended and allowed further
observation, policy inference and code editing. It did not solve SONIC's physical
settling. The model then invoked the separate emergency-stop path, whose wait
remained unbounded by this patch. No new motion bypassed the retained resource locks.

At the frozen boundary the body still reported `stopping`, `wall-budget-exhausted`,
`controllerQuiescent=false`, `resourcesReleased=false`. The box was not contained
in the bin. This is a timeout with a real infrastructure limitation, not a completed
adaptation benchmark. The remaining engineering work is physical SONIC stop/hold
behavior and bounded acknowledgement of the emergency-stop request; it was not
patched inside or rescored into this trial.

Cleanup removed the owned simulator container and DSH exited without forced SIGKILL.
The owned π0.5 service was also stopped. Process cleanup is confirmed; measured
physical drain, native descendant-idle acknowledgement and the human-stop response
were not confirmed. Process destruction must not be presented as physical drain.

## Native usage and evidence

Raw native journal fields, not a billing estimate:

| Session | inputTokens | outputTokens | cacheReadTokens | reasoningTokens |
| --- | ---: | ---: | ---: | ---: |
| Main | 93,583 | 7,528 | 2,047,488 | 1,767 |
| Helper | 46,278 | 3,467 | 353,920 | 186 |
| Total | 139,861 | 10,995 | 2,401,408 | 1,953 |

Two `TRANSPORT` attempts had no usage (main seq211, helper seq64).

Artifacts: `~/.local/state/clawspine/basic-skills-experiment/trial-02/`:

- `experiment.json`, `dispatch.json`, `source-before.json`: exact prompt and clean foundation.
- `result.json`, `at-boundary-audit.json`, `physical-evidence.json`: frozen outcome.
- `pi05-before.json`, `pi05-after.json`: actual inference count and model provenance.
- `observed-executed-source/manifest.json`: executed source bytes and native origins/usage.
- `runtime/agent-workspace/`: raw π outputs, execution inputs/results and unexecuted later edits.
- `runtime/dsh-home/sessions/`: original compressed native journals.
- `runtime/run.json`: cleanup receipts including failed measured drain.

The independent synthetic warmup is under `round-02-setup/` and does not count as
task inference. The new run used fresh simulation, workspace and native sessions;
no previous trial-generated source or observations were supplied.

Validation before admission: full `pnpm check`, 36 focused native/launcher/collector
tests, platform suite 106 tests and 25 targeted execution tests (including two added
status-projection checks), plus platform build/typecheck. No commits or pushes.

For a new experiment, start the policy service as documented in
[basic-skills](../../basic-skills/README.md), then use the previous single-trial
runner command with a fresh output path and **`--encourage-pi05`**. Without that
flag the ordinary optional-use prompt remains available. This report does not
authorize or imply an automatic additional trial.
