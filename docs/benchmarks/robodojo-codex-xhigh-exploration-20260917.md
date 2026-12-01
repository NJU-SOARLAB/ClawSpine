# RoboDojo: 30-minute Codex xhigh exploration attempt — 2026-09-17

**The model inspected its capabilities, tested end-effector convergence and
attempted bowl manipulation, but the stack remained incomplete at the
1800-second deadline.** The official result for this admitted episode is
**0/1**, `taskSuccess=false`, score/reward `0`. The outer runner cancelled the
native session at the wall deadline after 600 of the allowed 800 control steps.
This is a task failure under the recorded condition, not exhaustion of the
control-step allowance or a claim that no robot action occurred.

The **[full DSH recording — 30 minutes 8.13 seconds](/home/user/.local/state/clawspine/codex-dojo-xhigh-explore-20260917/dojo-01/browser/recording/dsh-live.mp4)**
is the primary video for this run. It covers preparation of the visible task
window, the 30-minute attempt and final stopping. Its duration is separate from
the 1800-second robot task budget. The shorter simulator camera video uses
simulation time and is not the length of the task.

## Public condition and admission

| Item | Actual condition |
| --- | --- |
| Run | `codex-dojo-xhigh-explore-20260917/dojo-01`, `cs-dojo-fd9a75051ea9` |
| Official task / seed / layout | `stack_bowls` / `0` / `0` |
| Robot | Official `dual_x5`, two fixed ARX X5 arms |
| Provider / model / selected effort | `codex/gpt-6-astra/xhigh`, verified by native selection and model records |
| Task admission | 2026-09-17 **02:06:07.418 Asia/Shanghai** / 2026-09-16 18:06:07.418 UTC |
| Task wall deadline | 2026-09-17 **02:36:07.418 Asia/Shanghai**, 1800 seconds after admission |
| Official control allowance | 800 steps total, shared by exploration and task execution |
| Backend safeguard / recording cap | 2100 / 1920 seconds; neither extends the task budget |
| Native session | `72cb539b-bd22-4173-93c6-1d45522e9ab2` |
| Native user request | `172b6476-6947-4219-aa4d-7e7f68f9d08b` |
| Submission | One public native HTTP user prompt; not manual browser typing |
| Outer robot actions | Zero; observer/auditor did not issue robot commands |

The original task remains a separately recorded `taskInstruction`:

> Stack the three bowls together.

The user requested exploration encouragement. The launcher recorded this as a
separate `taskContext`, then combined it with the original goal and public wall
budget in the single native `mission`:

> First explore your own sensing and robot-control capabilities using the available interfaces and measured feedback. Then use what you learn to try to complete the task. If an approach fails, examine the observations, adjust your approach, and keep trying within the remaining budget. Decide how to divide your time between exploration and task execution. The official episode allows at most 800 control steps in total; exploration and task execution share this allowance. Stop when you have completed the goal or reached a budget limit, and report what actually happened.

> The wall-clock budget for this attempt is 1800 seconds. Stop at the deadline and report what actually happened.

The admitted native user text matches these fields. This public context supplies
no hidden object positions, reference trajectories, private goal predicates or
grasp plan. The original subscription login is reused without copying prior
task sessions; the per-run `xhigh` override does not change the global default.
The [subscription/runtime check](/home/user/.local/state/clawspine/codex-dojo-xhigh-explore-20260917/subscription-runtime.json)
confirms native admission, selected effort and separate task/context fields.

## Actual exploration and execution

The [bounded first-300-second observation](/home/user/.local/state/clawspine/codex-dojo-xhigh-explore-20260917/exploration-observation.json)
establishes behavior beyond simply promising to explore. The native model read
health, joint/EE state, all three cameras and runtime information. It then sent
one open-gripper EE target, measured the result, repeated the target for another
15 steps and observed convergence. Position error to that model-chosen target
decreased from about **0.181 m after one step to 0.000062 m after sixteen**.
These are controller-response observations, not a grasp or stack result.

It subsequently approached a bowl using wrist-camera feedback and adjusted
its approach and clearance. The first 300 seconds contain six completed
physical chunks / 68 steps with matched native receipts. All observed left
gripper commands in that bounded window were open; the window does not
establish a successful grasp. The temporal feedback/action sequence and the
model's public comments support an interpretation of exploration followed by
adjustment. They do not isolate a causal benefit of the extra instruction.

| Whole-episode measurement | Result |
| --- | --- |
| Complete public model responses/tool-call messages | **58**, plus 1 incomplete model-source record saved during cancellation |
| Root tool calls / nested results | 64 / 142 |
| Native successful / failed tool-result envelopes | 206 / 0 |
| Returned camera images | 65; **64** had a subsequent complete public response/tool call |
| Physical chunks | **55 completed, 2 failed** |
| Executed / allowed control steps | **600 / 800** |
| Arm IK results | 1,198 `Success`, 2 `Fail` |
| Physics advanced | 24.00000114 seconds |
| Sampled maximum EE displacement from initial observation | Left 0.379564 m; right 0.349341 m |
| Sampled maximum joint displacement from initial observation | Left 2.725551 rad; right 2.273414 rad |
| Read-only motion samples | 908 |
| Outer trial duration including finalization | 1802.560 seconds |
| Task termination | Wall-budget timeout; outer native cancellation |
| Official result / score / reward | `false` / `0` / `0` |
| Physical infrastructure | Passed; queue drained, resources released |
| Owned cleanup | DSH/lifecycle stopped, simulator container removed |

**A normal native tool return is not a completed physical action.** Both failed
physical chunks returned structured `inverse-kinematics-failed` receipts after
one executed control step each. They remain in the 600-step count and in the
failure record despite `failedToolResults=0`. The remaining 55 chunks completed;
none of those execution receipts proves successful stacking.

The raw launcher's `modelResponses=59` counts any model-source message. The
independent audit identifies its last record, at 1800.670 seconds, as incomplete:
it has no public text/tool call, completion reason or usage. Consequently, the
last camera image has no completed subsequent response, even though the helper
marks a later model-source record as continuation. The raw trial is preserved;
the corrected 58-complete / 1-partial and 64/65-image counts above describe this
limitation without treating cancellation output as completed reasoning.

The full-trial audit also records left-gripper closure and partial openings,
changed pinch/lift attempts, a switch to the right arm, and subsequent motion
after both IK failures. The model selected intermediate or shorter-reach
targets after the failures and varied right-gripper tilt/opening before a final
incremental lift. These are measured tool/action changes with feedback, not
proof of a secure sustained grasp, a learned persistent module or policy update.
All 57 physical receipt IDs match native action results; the final completed
motion result was at 1751.024 seconds, before the wall deadline.

Four provider retries occurred: three `TRANSPORT` and one stream-idle
`TIMEOUT`. All recovered during the trial. The final stop was the outer
1800-second task deadline. The native journal records `turn/end` as
`aborted` with user-cancellation origin because the runner used native cancel;
it is not a normal model-authored completion. The 2.56-second finalization
overhead did not grant more task time. There was no final user-facing model
report after cancellation; its last public progress message before the deadline
said that no stack had formed. The journal terminal is at 1800.671 seconds;
all physical action results occurred before the deadline.

Motion figures are sampled displacement relative to the first ready
observation, not distance traveled or target commands. Physics advances on
control calls and pauses between them. Queue drain/resource release does not
assert measured zero joint velocity.

## Comparison with the preceding 600-second run

| Condition / outcome | [Prior high-effort run](robodojo-codex-subscription-20260917.md) | This xhigh exploration run |
| --- | --- | --- |
| Task / seed / layout / robot | `stack_bowls` / 0 / 0 / `dual_x5` | Same |
| Provider / model | `codex/gpt-6-astra` | Same |
| Reasoning effort | `high` | `xhigh` |
| Wall budget | 600 s | 1800 s |
| Public guidance | Goal and time limit | Goal, exploration/adaptation encouragement, shared 800-step allowance and time limit |
| Official control allowance | 800 | 800 unchanged |
| Executed steps | 373 | 600 |
| Physical chunks | 15 completed | 55 completed + 2 IK failures |
| Terminal | Model completed normally within budget | Outer wall deadline cancelled the native turn |
| Official stacking outcome | 0/1 | 0/1 |

The larger wall budget, reasoning effort and prompt context changed together.
These two single episodes cannot establish which change caused a behavioral
difference, or whether any individual change improves success probability.
The 800-step allowance was shared by exploration and manipulation in both
conditions; this run used 600 steps before wall time ended. Do not aggregate
the two conditions or count their wording as separate task families.

## Sources, recordings and verification

ClawSpine HEAD was `f5585c5dcef8bc2e1704f878b08b4adcd8a032d9` plus preserved
local changes. DSH was `0.1.5-rc.2`, the installed subscription plugin
`dsh-plugin-subscriptions@0.9.0`, and its Codex client pin `0.153.4`.
RoboDojo source was `ee67a1468510da7624a089164402359f2afc72c8`; assets were
`0a709fe7863f6c869a8d141676585a883fce4270`. Simulator image:
`sha256:a6c0431325fc86ff15def6f236449c8e3a70d2ac7ef6d640c01891b5c3ffdab0`.

All 244 snapshotted Core/runtime/UI file hashes match the prior run. Among the
21 integration snapshot files, only `README.md` changed. Of the five captured
outer-source files, only the launcher changed to add generic `--task-context`;
its hash is `72ec1d6b665b3a78fc64c4af032bae71ea7a408d60fb31f3e5b4a022e02fb075`.
External package dependencies remain recorded shared links. The recorded
integration input hashes were unchanged after this trial.

Independent review inspected all 206 recorded native root/nested calls and
44 `run_code` bodies. Those bodies used public state/camera/trajectory tools;
the two shell commands were `date +%s`. No private layout/judge/authentication
reads, source inspection or direct environmental-object writes were observed.
This recorded-call audit is not an OS-level sandbox guarantee.

The full native DSH video measures **1808.133333 seconds**, 2560 × 1440, H.264,
15 fps, 27,122 frames. The three-view simulator video measures **24.04 seconds**
at 25 fps, with 601 frames: the initial observation plus 600 control
observations. Its short duration reflects simulation time, not a shortened
wall budget. **Both complete video files passed full decoding.** Five native
UI keyframes and the final head-camera frame were visually inspected: they
show the actual Extra High model selection, public 1800-second/exploration
condition, robot progress, both-arm attempts and final timeout stop. The final
view shows three separate bowls, with the right bowl tilted at the gripper;
it does not establish a completed stack. No credentials were visible in the
inspected frames. This is selected-frame visual QA, not frame-by-frame visual
inspection of the entire video. No one-minute excerpt substitutes for this
round's full DSH recording.

The final resource check found all five relevant ports (8889, 8891, 28581,
28582 and 11434) closed and no GPU compute processes. GPU memory at that check
was 1,541 MiB used / 45,263 MiB free. Ollama remained inactive; old workloads
were not restarted. These are recorded cleanup observations, not future
resource-availability guarantees.

- [Full DSH window recording — 30:08.13](/home/user/.local/state/clawspine/codex-dojo-xhigh-explore-20260917/dojo-01/browser/recording/dsh-live.mp4)
- [Three-view simulator recording — 24.04 simulation seconds](/home/user/.local/state/clawspine/codex-dojo-xhigh-explore-20260917/dojo-01/physical/smoke-three-cameras.mp4)
- [Native trial and task/context admission record](/home/user/.local/state/clawspine/codex-dojo-xhigh-explore-20260917/dojo-01/trial-result.json)
- [Official physical result and failed/completed action receipts](/home/user/.local/state/clawspine/codex-dojo-xhigh-explore-20260917/dojo-01/physical/result.json)
- [Read-only sampled motion audit](/home/user/.local/state/clawspine/codex-dojo-xhigh-explore-20260917/dojo-01/motion-audit.json)
- [Independent model, physical and task-boundary audit](/home/user/.local/state/clawspine/codex-dojo-xhigh-explore-20260917/independent-audit.json)
- [Complete-video decode, visual review, hashes and cleanup audit](/home/user/.local/state/clawspine/codex-dojo-xhigh-explore-20260917/dojo-01/postrun-audit.json)
- [Frozen integration manifest](/home/user/.local/state/clawspine/codex-dojo-xhigh-explore-20260917/dojo-01/integration-manifest.json)
- [Frozen native package files and dependency links](/home/user/.local/state/clawspine/codex-dojo-xhigh-explore-20260917/dojo-01/native-packages.json)
- [Exact launch arguments and public context](/home/user/.local/state/clawspine/codex-dojo-xhigh-explore-20260917/launch-plan.json)

The earlier [BuzzAI](robodojo-buzzai-gpt6-20260916.md),
[text-only V4 Pro/interface tests](robodojo-20260916-native-dsh.md), and
[Codex high trial](robodojo-codex-subscription-20260917.md) retain their original
results. This one new official-goal attempt is not the full RoboDojo suite.
