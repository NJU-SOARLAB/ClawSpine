# Basic skills: first local SONIC + π0.5 experiment

## Frozen intent

One local DSH 0.1.5-rc.2 native session, requested route `codex/gpt-6-astra`.
The outer developer installs policy infrastructure; the native model chooses tools,
perception, code and robot movement. Actual model-source events establish the route.

Reuse the Galileo single-box scene and the existing 43DoF G1 articulation. Replace
the deployment's Homie controller with the real SONIC encoder/decoder/velocity
planner. Preserve scene geometry, collisions and fingers. SONIC uses its controller
gains; this is a changed controller condition, not a replay of the earlier baseline.

The other optional skill is official OpenPI `pi05_base`, without additional training.
The service exposes original model-space inference and the checkpoint's pretraining
statistics. The outer developer supplies no G1 state/action mapping, IK or grasp plan.

The native task is:

> 把货架上的小棕色箱子搬到旁边桌上的蓝色筐里。

The dispatcher adds a 900-second time limit. Normal system context lists the available
skills; no special instruction asks for cross-embodiment adaptation or forces policy
use. The model may choose neither optional policy inference nor a particular coding
method. SONIC is the installed balance controller for commanded movement.

## Trial rules and evidence

This is bounded module evolution, not a frozen-policy scored benchmark. The agent
may edit/load workspace modules and Low Reflexes. The outer developer observes,
dispatches once and stops at the deadline. An infrastructure repair before another
attempt gets a new directory; no algorithm intervention enters an admitted trial.

Default permitted cameras, depth, proprioception, kinematics and robot contacts are
available. Scene ground truth remains off. Restart is off for this first attempt,
because the reused collector audits one simulator epoch. No reset-based success
is combined with an earlier attempt. No parallel workers or remote cluster jobs.

`scripts/run_basic_skills_trial.mjs` records the initial source manifest, original
native session, model/tool events, source changes, policy inference artifacts,
physical journal and measured transfer/release evidence. A successful tool call,
plausible action chunk or text claim alone does not prove task success.

Report separately: backend readiness; actual π0.5 queries; agent-generated mapping
code and whether it executed; real SONIC control steps; final physical box outcome;
deadline/errors and cleanup. Lack of a policy query is a valid model choice and
cannot be presented as successful π0.5 adaptation.

## Status

SONIC standing/native-session preflight passed in `sonic-smoke-01`: 100 encoder,
100 decoder and 5 planner calls; final base linear speed 0.000760 m/s. No task
was submitted. The owned body and DSH exited cleanly.

Official OpenPI commit `215abfb217dbac7d5f1273282331b9b1866c0479`; base checkpoint
29 files, 12,441,749,581 bytes, verified against source CRC32C plus local SHA256.
Manifest digest `f206dadd881152ecbada590f61df7f1eb11106eb33ae8407dc4b1c7c7e217c26`.
Two synthetic-input GPU preflights returned finite 50×32 chunks. The second used
JAX's platform allocator to return freed temporary buffers to the co-hosted GPU.
Neither synthetic input represented a robot task or tested task success.

An Ollama daemon model outside the launcher’s process ownership occupied approximately 33 GB during policy preflight;
it expired by itself before the trial. No foreign workload was stopped. The
second policy process occupied approximately 6.8 GB after inference. Preflight
query count is captured separately and excluded from task policy usage.

## Result: one local attempt

`trial-01` ran for **900.075 seconds**, from 10:42:06.160Z to the frozen boundary
10:57:06.236Z. **The box transfer failed. No π0.5 adaptation was observed.**
This is one exploratory trial with a controller drain problem, not a general
claim about model capability or π0.5 transferability.

| Measurement | Observed result |
| --- | --- |
| Actual main and helper model | `codex/gpt-6-astra` in native model-source records |
| Model responses | 32 main + 12 helper |
| Native tool calls / nested results / returned images | 66 / 20 / 13 |
| Skill discovery | `list_basic_skills`, followed by reading SONIC instructions |
| π0.5 task calls | **0**; service counter remained 1 before/after (the synthetic warmup) |
| Model-written code | `arm_ik.py`, three measured-state/metadata JSON files, `attempt_lessons.md` |
| Actual code use | Helper wrote and ran FK/IK; main ran the helper and submitted its angles |
| Physical execution | 7 admissions; 575 commanded control steps |
| SONIC at boundary | 346 planner, 6,870 encoder and 6,870 decoder calls, including startup and drain/hold |
| Physics advance during trial | 135.395 seconds |
| Final base displacement | 0.01595 m |
| Box displacement | 0.08606 m; remained on the shelf, outside the bin |
| Final box hand/bin support | 0 N / 0 N in the measured configured contact sensors |
| Overall infrastructure verdict | Failed: terminal drain/release was not established |

The native helper is part of this one session tree and physical trial; no second
robot/simulator trial ran in parallel. The model chose visual localization plus
its own G1 IK and SONIC. It did not read π0.5 instructions, query its policy,
or create an input/output mapping. Thus the result does **not** demonstrate an
attempted π0.5 mapping that failed; the optional policy remained unused.

### The final wait materially limits interpretation

The first, second, third and sixth whole-body calls ended with
`whole-body-segment-complete`. The fourth/fifth ended with `wall-budget-exhausted`;
their non-error tool envelopes are not normal movement completion.

The seventh call began at 10:51:24.134Z with `maxDurationMs=25000` and still had no
native tool result after **342.102 seconds** at the boundary. Physical status was
`stopping`, reason `wall-budget-exhausted`, with `controllerQuiescent=false` and
`resourcesReleased=false`. Intermittent small upper-joint velocities did not satisfy
the required continuous stop interval. Much of the final window was spent waiting
for the body, rather than additional model reasoning or adaptation attempts.

The model's notes independently identify SONIC reference-tracking error and loss
of hand contact. Small mathematical IK residuals did not translate to the requested
physical joint angles or a stable grasp. No outside developer repaired the admitted
trial, changed its scene, reset it or supplied additional instructions.

At cleanup, the owned simulator container was removed and DSH exited without a
forced SIGKILL. The π0.5 service was also stopped. **Process cleanup is confirmed;
measured physical drain and native descendant-idle acknowledgement were not.**
Do not interpret process removal as a successful stop/release receipt. The next
engineering question is bounded reporting of a SONIC drain failure and actual
reference tracking; it requires a separately identified development run.

### Native usage, not a billing estimate

The read-only observer summed raw `session/follow` usage fields:

| Session | inputTokens | outputTokens | cacheReadTokens | reasoningTokens |
| --- | ---: | ---: | ---: | ---: |
| Main | 78,967 | 5,124 | 1,671,296 | 1,354 |
| Helper | 42,470 | 3,157 | 392,832 | 0 |
| Total | 121,437 | 8,281 | 2,064,128 | 1,354 |

Two main-session `TRANSPORT` attempts had no usage record. The compact collector
snapshot omits usage/attempt fields; the original compressed native journals remain
available. These fields are not combined into an inferred charge.

## Evidence and reproduction

All artifacts: `~/.local/state/clawspine/basic-skills-experiment/`.

- `sonic-smoke-01/`: standing-only preflight and controller hashes.
- `pi05-synthetic-*.json`, `pi05-platform-*.json`: two synthetic GPU preflights.
- `trial-01/experiment.json`, `dispatch.json`, `prompt-receipt.json`: exact input and admission.
- `trial-01/result.json`, `physical-evidence.json`, `at-boundary-audit.json`: frozen outcome.
- `trial-01/native-session.json`, `native-descendants.json`: compact trajectory.
- `trial-01/runtime/dsh-home/sessions/`: original native journals.
- `trial-01/runtime/agent-workspace/`: generated source and unchanged initial skill library.
- `trial-01/pi05-before.json`, `pi05-after.json`: policy call count and actual provenance.
- `trial-01/runtime/run.json`: owned-service cleanup, including failed drain.

The installed library is [basic-skills](../../basic-skills/README.md). To reproduce
in a new directory, first start the cached service in one terminal:

```bash
~/.cache/clawspine/basic-skills/openpi/.venv/bin/python basic-skills/pi05/serve.py --port 8115
```

Then, from ClawSpine, use the single-trial runner (a fresh output directory is required):

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/run_basic_skills_trial.mjs \
  --output /path/to/new-trial --wall-seconds 900 \
  --controller sonic --sonic-model-dir "$HOME/develop/GR00T-WholeBodyControl/gear_sonic_deploy" \
  --pi05-endpoint http://127.0.0.1:8115 \
  --model-provider codex --model gpt-6-astra --reasoning-effort high
```

This command starts a new experiment, not a continuation of the measured result.
The caller owns the separately started π0.5 server and stops it afterwards.

Validation: full `pnpm check`, platform build, 36 focused native/library/launcher/
collector tests; pinned-container SONIC 7 (including real ONNX CPU inference),
whole-body 26 and HTTP 31 passed. Component checks do not override the failed
physical task or drain observations above. No commit or push was made.
