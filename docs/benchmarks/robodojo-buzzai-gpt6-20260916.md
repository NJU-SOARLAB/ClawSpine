# RoboDojo with the global BuzzAI GPT-6 provider — 2026-09-16

The user's requested provider is installed in native DSH global settings and
became the default `buzzai/gpt-6-astra`, reasoning effort `high`. Real API and
native DSH tests verified image input and function-call continuation. In the
subsequent official-goal Dojo attempt, the model commanded **60 actual robot
control steps**; sampled joint/EE states showed **2.2104 rad** maximum joint
displacement and **0.3441 m** maximum end-effector displacement from the initial
state. The robot moved. Stacking remained incomplete when the provider returned
an overloaded-server error after the action and follow-up observation.

## Global configuration

| Setting | Value |
| --- | --- |
| Native settings | `~/.dsh/settings.yaml` |
| Provider namespace | `llm-pi-ai.providers.buzzai` |
| API | `openai-responses`, SSE |
| Base URL | `https://api.buzzai.cc/v1` |
| Listed, requested and returned model ID | `gpt-6-astra` |
| Model input | `input: [text, image]` in configuration; native descriptor confirmed both modalities |
| Default selection | `agent-default-model: {provider: buzzai, model: gpt-6-astra, reasoningEffort: high}` |
| Credential reference | `BUZZAI_API_KEY`, stored via DSH's native global credential service |
| Credential storage | `~/.dsh/.credentials.yaml`, mode 0600; no inline key in settings or repository |

Existing settings and other credentials were preserved, with private backups
under the user's DSH home. Temporary user-environment changes were restored.
The Dojo launcher inherited the new selection from global settings; it did not
need command-line model overrides. Previously launched isolated DSH homes retain
their recorded provider snapshots; this change does not rewrite those trials.

The model and provider fields establish the requested route and the gateway's
returned alias, not independent identification of its hidden upstream weights.
Configured context/output capacities are conservative client settings, not a
verified maximum capacity or pricing claim.

## Verification before simulation

1. The authenticated `/v1/models` response listed `gpt-6-astra` among nine models.
2. A direct Responses request correctly identified an unseen synthetic image's
   orange circle, purple square and `K7B` label through a function call. The
   [OpenAI Responses format](https://developers.openai.com/api/reference/typescript/resources/beta/subresources/responses/methods/create)
   was used to check compatible image/tool transport; model availability came
   from the requested gateway's response and actual calls.
3. A separate native DSH session verified the resolved image modality, SSE,
   `get_probe_image` → native image attachment → `report_probe` → final response.
   Three actual model responses identified `buzzai/gpt-6-astra/high`, and the
   returned visual report was correct. This was a synthetic transport test, not
   a robot task.

Two earlier native attempts returned provider `busy` errors, including one
after an image tool had returned. The successful canary disabled DSH's optional
background title-generation model request. This single conditional success did
not establish that title concurrency caused the failures. The Dojo trial used
the same `--no-auto-title` setting, yet later received another provider overload.
The provider is configured and usable, but this session demonstrated intermittent
service failures rather than continuous availability.

[Safe native canary summary](/home/user/.local/state/clawspine/buzzai-gpt6-20260916/native-canary/safe-summary.json)
and [direct API canary](/home/user/.local/state/clawspine/buzzai-gpt6-20260916/canary.json)
retain the measured results and earlier outcomes without credential values.

## Real Dojo attempt

| Measurement | Result |
| --- | --- |
| Public goal | `Stack the three bowls together.` |
| Task / seed / layout | `stack_bowls` / 0 / 0 |
| Embodiment | Official `dual_x5`; G1 unchanged |
| Model / effort | `buzzai/gpt-6-astra` / `high`, confirmed in native model-source events |
| Budget | 600 wall seconds |
| Actual outer trial duration | 176.974 seconds; ended on provider error, not the task deadline |
| Native model responses | 3 |
| Root / nested tool results | 3 root calls, 7 nested results; 10 successful tool results |
| Actual robot action | One completed 60-step end-effector trajectory |
| Physics advanced | 2.400000114 seconds |
| Sampled maximum joint displacement | 2.21041846 rad relative to first ready observation |
| Sampled maximum EE displacement | 0.34410635 m relative to first ready observation |
| Outer robot actions | 0; motion observer only read `/state` |
| Terminal error | `PI_AI_ERROR`: provider reported `Our servers are currently overloaded. Please try again later.` |
| Goal outcome | Incomplete; official reward/score 0, `taskSuccess=false` |
| Simulator infrastructure | Passed; no execution error |
| Frozen inputs / cleanup | Runtime hashes unchanged; owned DSH, lifecycle server, browser and simulator stopped |

The joint/EE numbers come from measured robot states, not submitted targets or
model prose. They are sampled maximum displacements from the starting state,
not total travelled path length. The single attempted episode is retained with
its provider-failure cause; it is not a completed policy-capability comparison
or the full RoboDojo leaderboard protocol. The earlier V4 Pro attempt used a
different 180-second budget and remains separate.

## Recordings and evidence

- [60-second actual DSH motion excerpt, normal speed](/home/user/.local/state/clawspine/buzzai-gpt6-20260916/dojo-01/browser/dsh-motion-excerpt.mp4)
- [Complete DSH recording, 184.667 seconds](/home/user/.local/state/clawspine/buzzai-gpt6-20260916/dojo-01/browser/recording/dsh-live.mp4)
- [Three-camera simulation video, 2.44 seconds of sampled simulation time](/home/user/.local/state/clawspine/buzzai-gpt6-20260916/dojo-01/physical/smoke-three-cameras.mp4)
- [Native task, model provenance and judge result](/home/user/.local/state/clawspine/buzzai-gpt6-20260916/dojo-01/trial-result.json)
- [Read-only measured motion audit](/home/user/.local/state/clawspine/buzzai-gpt6-20260916/dojo-01/motion-audit.json)
- [Video hashes, visual review, cleanup and terminal error](/home/user/.local/state/clawspine/buzzai-gpt6-20260916/dojo-01/postrun-audit.json)

The native recording is H.264, 2560 × 1440, 15 fps. Full decoding passed and
pre-task, active-motion and terminal screenshots were inspected. The excerpt
keeps normal speed and original frames, beginning at source time 33.834 seconds.
The camera-only video represents simulation time and is labeled separately.
Credential scans found no supplied key in repository files or textual run
artifacts; private configuration backups remain outside the experiment directory.

Reproduce a fresh attempt from the repository root:

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 corepack pnpm@11.7.0 dsh:dojo \
  --task stack_bowls --seed 0 --layout 0 --evaluate --wall-seconds 600 \
  --record-ui --record-video --no-auto-title
```

The provider remains the global default. No commits or pushes were performed.
