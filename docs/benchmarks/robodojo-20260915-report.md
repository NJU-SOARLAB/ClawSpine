# RoboDojo integration and basic tests — 2026-09-15

RoboDojo is available as an optional outer benchmark tool in
[`playground/tools/robodojo`](../../playground/tools/robodojo/README.md).
The official task inventory and protocol tests pass. A real Isaac Sim test
loads the official dual-X5 scene, captures all three cameras and executes ten
measured-position hold commands. This is infrastructure acceptance; no learned
policy or native DSH/G1 task-success score was produced.

## Scope and sources

| Input | Pinned value |
| --- | --- |
| RoboDojo | `ee67a1468510da7624a089164402359f2afc72c8` |
| XPolicyLab | `432f82b1758c5b1202e42a3dfe014546dbc50871` |
| Upstream Isaac Lab fork | `afca7b09d60d8beb9c1cb28b43066499940b969b` |
| Upstream CuRobo fork | `d17b54ce32cba095c0b000c4c58777075d11de0e` |
| HF asset dataset | `0a709fe7863f6c869a8d141676585a883fce4270` |
| Simulator image | `sha256:d668a7fa9ff958028804388526f84e8f3e167bd59f228838154b192a49e3ae52` |
| Simulator | Isaac Sim 5.1; pinned upstream Isaac Lab source loaded |
| Robot | Two ARX X5 arms, `dual_x5`, original `arx_x5` configuration |
| Test | `stack_bowls`, evaluation seed 0, official layout 0 |
| Policy | Measured joint-position hold over official XPolicyLab WebSocket |
| Cameras | Head, left wrist and right wrist; each 640 × 480 RGB |
| Control | Absolute joint/gripper targets; upstream interpolation/execution |
| Planner | Upstream `need_planner=false` for this joint-only smoke |

The source inventory contains 42 canonical tasks, 12 randomized variants and
54 runnable configurations. Capability counts are Generalization 12, Memory 6,
Precision 8, Long-Horizon 8 and Open 8. All configurations have their upstream
task class and YAML. This count establishes source availability, not execution
of all 42 tasks.

The complete pinned Assets tree has been downloaded and materialized: **15,365
files / 41,269,513,111 bytes (38.44 GiB)**, including 8,070 evaluation layouts
across seeds 0, 1 and 2. Every materialized file passed its pinned byte-size and
SHA-256 checks. All layout JSONs parsed; all 162 configuration/seed combinations
have at least their upstream-required episode counts (6,300 configured episodes
total). These are asset checks, not 6,300 simulator executions. The initial smoke
used the verified 217-file / 464,495,655-byte subset.

[Full download receipt](/home/user/.local/state/clawspine/robodojo-20260915/full-assets-verified.json)
and [layout audit](/home/user/.local/state/clawspine/robodojo-20260915/layout-check.json).
A second independent, read-only [full SHA-256 integrity pass](/home/user/.local/state/clawspine/robodojo-20260915/full-integrity.json)
also passed for all 15,365 files.
The official ModelScope mirror accelerated acquisition. One mirrored
`Assets/Robots/x5/X5A.urdf` differed from the locked HF hash and was rejected;
the verified HF version from the earlier smoke cache was used. All other mirror
payloads matched the authoritative HF hashes. The initial mirror-error receipt
is retained; no mismatched robot file was accepted.

## Measured tests

| Check | Result |
| --- | --- |
| Portable tests | 10 passed, including upstream registry/client, mirror corruption/deduplication and verified-cache reuse |
| Real upstream WebSocket | Handshake, RGB byte equality, 6+1+6+1 joint action and reset passed |
| Container imports | Actual CuRobo planner module, XPolicyLab client and added dependencies imported |
| Official task/robot/layout load | Passed |
| Three real camera observations | Initial and final images saved; all nonconstant, correctly shaped |
| Executed control calls | 10; checked using `EvalEnv.take_action_cnt` |
| Physics elapsed in action window | 0.400000018999 s; expected 10 / 25 Hz |
| Simulator worker wall time | 190.079 s, including cold startup and rendering |
| Container and policy cleanup | Both stopped; owned container removed |
| Task success | `null`; deliberately truncated hold smoke |
| Native DSH / G1 / trained policy | Not exercised |

The task's official reward and score initialization executes before the control
loop. No success predicate, goal location or reference plan is sent to the hold
server. The three bowls remain on the table; there is no stacking claim.

[Actual head-camera image](/home/user/.local/state/clawspine/robodojo-20260915/sim-03/final-cam_head.png)
and [measured simulator result](/home/user/.local/state/clawspine/robodojo-20260915/sim-03/sim-smoke.json).

## Preserved development attempts

- `sim-01`: Isaac started, then a generic `utils` package collision prevented
  task imports. Kit exited with status 0 while closing; the outer runner rejected
  the missing structured result. The source namespace is now explicitly bound
  to RoboDojo's actual utility directory.
- `sim-02`: real scene/cameras and first action worked, but the smoke did not
  register the task's reward checks. The environment ended after one action;
  ten submitted API calls advanced only 0.04 simulated seconds. Its original
  `passed=true` is retained as a **superseded smoke-verifier false positive**,
  and is not used for acceptance.
- `sim-03`: after adding the upstream reward initialization and independent
  executed-step/time checks, all ten calls executed and advanced 0.4 seconds.
  This is the accepted basic simulator result.

All three attempts are independent development runs. None is a scored ClawSpine
robot task. Subsequent wrapper changes add input validation, source-hash recording
and bounded cleanup; those do not retrospectively add fields to earlier receipts.

The renderer emits upstream camera-aperture normalization and material-binding
warnings. The real RGB images were inspected and are usable; these warnings are
retained in logs rather than claimed fixed. EE planning, complex/deformable
tasks, learned-policy evaluation and native ClawSpine control remain untested.

## Reproduce

Follow the [Playground integration guide](../../playground/tools/robodojo/README.md).
From the parent repository:

```bash
corepack pnpm@11.7.0 bench:robodojo list
corepack pnpm@11.7.0 bench:robodojo status
corepack pnpm@11.7.0 test:robodojo
```

Private local artifacts:
`/home/user/.local/state/clawspine/robodojo-20260915/`.
Source and asset cache:
`/home/user/.cache/clawspine/robodojo/`.
These are local provenance paths, not published dataset endpoints. Source,
configurations and small integration files are versioned; assets, runtime
dependencies and execution logs remain outside Git. No commits or pushes were
performed by this integration task.
