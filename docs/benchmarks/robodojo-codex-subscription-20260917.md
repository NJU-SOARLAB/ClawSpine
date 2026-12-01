# RoboDojo with the Codex subscription route — 2026-09-17

**The native `codex/gpt-6-astra` session observed the scene and executed real
dual-X5 robot controls, but did not stack the bowls.** The official result for
this one admitted episode is **0/1**, `taskSuccess=false`, score `0`. The native
turn completed normally within its 600-second budget; it did not end because
of a provider error or an outer timeout.

This is a separate experiment from the earlier
[BuzzAI GPT-6 attempt](robodojo-buzzai-gpt6-20260916.md) and
[V4 Pro interface/task runs](robodojo-20260916-native-dsh.md). Those records and
their different model routes, budgets and outcomes remain unchanged. A single
`stack_bowls` episode is not the full 42-task RoboDojo benchmark.

## Frozen condition and native entry

| Item | Actual condition |
| --- | --- |
| Run | `codex-dojo-20260917/dojo-03`, `cs-dojo-496da2b0693c` |
| Task / seed / layout | Official `stack_bowls` / `0` / `0` |
| Embodiment | Official `dual_x5`: two fixed ARX X5 arms |
| Requested and observed model | `codex/gpt-6-astra`; reasoning effort `high` |
| Model source | Explicit per-run CLI choice using the already logged-in subscription route |
| DSH / subscription plugin | `0.1.5-rc.2` / `dsh-plugin-subscriptions@0.9.0` |
| Subscription Codex client version | `0.153.4`, recorded in the installed provider implementation |
| Native session | `f6f58726-965f-444a-8df8-f6f1b0a1de48` |
| Native user request | `362a8d7d-e7ae-4ae3-990c-686e342a91c9` |
| Task wall budget | 600 seconds |
| Observation and control | Official RGB cameras and robot proprioception; joint/EE robot tools through native DSH |
| Outside developer actions | Zero robot actions; native public-goal dispatch and read-only observation |
| RoboDojo source | `ee67a1468510da7624a089164402359f2afc72c8` |
| Assets | `0a709fe7863f6c869a8d141676585a883fce4270` |
| Simulator image | `sha256:a6c0431325fc86ff15def6f236449c8e3a70d2ac7ef6d640c01891b5c3ffdab0` |

The launcher submitted exactly one ordinary native user instruction:

> Stack the three bowls together.
> The wall-clock budget for this attempt is 600 seconds. Stop at the deadline and report what actually happened.

The native journal contains the matching user request, model-source messages,
tool results and a completed turn. No reference plan, target coordinates or
private evaluator predicates were dispatched to the model. The original public
task was not replaced with a control-connectivity check.

The existing subscription plugin state was reused through its supported shared
directory link; credentials and prior DSH sessions were not copied into the new
run. The global default remained BuzzAI. A separate
[native text canary](/home/user/.local/state/clawspine/codex-dojo-20260917/provider-canary.json)
passed before the trial; that canary did not test images or robot execution.

## Measured outcome

| Measurement | Result |
| --- | --- |
| Actual model responses | 20 |
| Root tool calls / nested results | 19 / 33 |
| Successful / failed tool results | 52 / 0 |
| Returned images | 16; each image-return event had a subsequent model response |
| Completed EE command chunks | 15; every request ID matched its native tool result |
| Admitted / executed control calls | 373 / 373 |
| Native arm IK results | 746 successful results |
| Physics advanced by those controls | 14.9200007 seconds |
| Sampled maximum EE displacement | 0.332664 m from the first ready observation |
| Sampled maximum joint displacement | 1.966987 rad from the first ready observation |
| Motion-audit samples | 298 |
| Native turn / outer trial duration | 577.256 / 580.724 seconds; the latter includes finalization |
| Native terminal | `completed`; `timedOut=false`, `interrupted=false` |
| Official task verdict / score | `false` / `0` |
| Simulator infrastructure verdict | Passed |
| Final transport state | Stopped, queue drained, no active request, resources released |
| Owned service cleanup | DSH, lifecycle process and simulator container stopped/removed |

The displacement measurements are sampled changes relative to the initial
measured state, not total path lengths or commanded targets. Physics advances
on control calls and pauses between them; the 14.92 seconds of simulation must
not be confused with the 580.72 seconds of trial wall time. The drain receipt
establishes an empty action queue and released execution resources, not a
measurement of zero joint velocity.

One first-step `TRANSPORT` retry was recorded and recovered. There was no
terminal provider error. The independent review matched all 15 body receipt
IDs to native action results and reviewed all 52 calls and 11 `run_code` bodies.
The generated code used the published trajectory/state/camera/idle interfaces;
the only shell call was `date +%s`. No private layout, judge or authentication
reads, or environmental-object writes, were observed in those native records.
This is an audit of recorded calls/code, not an OS sandbox claim.

The model attempted the manipulation, then withdrew the left gripper and called
idle before reporting that stacking had not succeeded. Its final account said
the left bowl shifted during unsuccessful grasp attempts while the other bowls
remained separate. This account is not the success judge: the independent
official reward/score result also reports no completed stack. Successful tool
execution and visible robot motion do not add partial task-success credit.

## Recordings and evidence

The actual native DSH window recording contains the conversation and live robot
view. Its encoder report measures **587.2 seconds**, 2560 × 1440, H.264 at 15 fps,
8,808 frames. The separate simulator recording contains the head, left-wrist and
right-wrist views at 25 fps: 374 frames / 14.96 seconds, including the initial
observation before 373 control observations. These are different time bases;
the simulator video does not include time spent waiting for the model.

The full DSH video, simulator video and **60-second motion excerpt** all passed
full decoding. The excerpt starts at 61.142 seconds of the original DSH video
and plays at 1× speed. Reviewed before/during/late/after screenshots show the
native model selection, changing camera frames and robot action progress; the
final view retains three separate bowls. The inspected frames contained no
visible credentials. Hashes, probe metadata and the scope of visual inspection
are preserved in the post-run audit; this is not a claim of frame-by-frame
visual inspection of the entire video.

- [Full native DSH recording](/home/user/.local/state/clawspine/codex-dojo-20260917/dojo-03/browser/recording/dsh-live.mp4)
- [60-second DSH motion excerpt, original speed](/home/user/.local/state/clawspine/codex-dojo-20260917/dojo-03/browser/dsh-motion-excerpt.mp4)
- [DSH recording measurements](/home/user/.local/state/clawspine/codex-dojo-20260917/dojo-03/browser/recording/recording.json)
- [Three simulator camera views](/home/user/.local/state/clawspine/codex-dojo-20260917/dojo-03/physical/smoke-three-cameras.mp4)
- [Native trial and correlated model/tool evidence](/home/user/.local/state/clawspine/codex-dojo-20260917/dojo-03/trial-result.json)
- [Official physical result and action receipts](/home/user/.local/state/clawspine/codex-dojo-20260917/dojo-03/physical/result.json)
- [Read-only motion audit](/home/user/.local/state/clawspine/codex-dojo-20260917/dojo-03/motion-audit.json)
- [Independent native/physical outcome audit](/home/user/.local/state/clawspine/codex-dojo-20260917/independent-audit.json)
- [Video, visual, hash and cleanup audit](/home/user/.local/state/clawspine/codex-dojo-20260917/dojo-03/postrun-audit.json)
- [Frozen integration manifest](/home/user/.local/state/clawspine/codex-dojo-20260917/dojo-03/integration-manifest.json)
- [Frozen native package files and dependency links](/home/user/.local/state/clawspine/codex-dojo-20260917/dojo-03/native-packages.json)

ClawSpine HEAD was `f5585c5dcef8bc2e1704f878b08b4adcd8a032d9` with preserved
local changes. The deployed bytes are identified by the 21-file integration
manifest and 244-file Core/runtime/UI package manifest, not by that commit alone.
The latter also records shared installed dependency targets and package-manifest
hashes, including DSH `0.1.5-rc.2`; external dependencies were not copied into a
standalone immutable installation. The installed subscription package manifest
confirms `0.9.0`, and its Codex provider declares client version `0.153.4`.

The frozen integration hashes remained unchanged. Runtime package manifests and
the independent post-run review are retained alongside the original run; later
documentation or auditing does not alter the admitted trial.

## Preserved starts and reproduction

`dojo-01` encountered CUDA out-of-memory before native task admission. The
subsequent `retry-02` preparation was cancelled following the user's resource
cleanup request, also before admission. Both directories are retained and
neither enters the one-episode denominator. The successful native text canary
is likewise excluded. The old G1 services and Ollama were stopped with user
authorization before the completed attempt; this reproduction command does not
stop unrelated workloads or restore those services.

The final resource check found no GPU compute processes and no listeners on
8889, 8891, 28581, 28582 or 11434. GPU memory was 1,537 MiB used / 45,267 MiB
free at that check. Ollama remained inactive and earlier workloads were not
restarted; these are recorded host observations, not a promise about future
resource availability.

From `ClawSpine`, with the prepared external assets/image and existing login:

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 \
  corepack pnpm@11.7.0 dsh:dojo \
  --task stack_bowls --seed 0 --layout 0 \
  --model-provider codex --model gpt-6-astra --reasoning-effort high \
  --subscription-dsh-home /home/user/.local/state/clawspine/dsh-subscriptions-login/dsh-home \
  --evaluate --wall-seconds 600 --record-ui --record-video --no-auto-title \
  --run-dir /absolute/new-private-run-directory
```

This explicitly selects the tested subscription route for a new run. Omitting
the model override inherits the user's current default and does not reproduce
this experiment's provider condition. Keep new failures and successes in their
own run directories. No commits or pushes were performed for this report.
