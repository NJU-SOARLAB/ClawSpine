# Documentation

当前导航进化工作从 [自进化入口](self-evolution/README.md) 与 [72 小时复盘](retrospectives/navigation-72h-20260921/README.md) 开始。

[Self-evolution canonical operations, live plan and full role matrix](self-evolution/README.md)

Start with the native DSH path. `demos/` contains both current integration notes
and **dated evidence**; an old result is not a guarantee about the latest code.
Documents retain stable paths so existing experiment references remain readable.

## Get started and operate

| Guide | Use it for |
| --- | --- |
| [Getting started](guides/getting-started.md) | Prerequisites, one-command simulation launch, models and day-to-day operation |
| [Playground sources](guides/playground.md) | Unified repository layout, external assets and migration |
| [Native root and network access](demos/native-dsh-startup.md) | Robot discovery, native session binding, LAN/Tailscale trust and dated smoke evidence |
| [Plugin settings](demos/native-plugin-settings.md) | Observation permissions, simulation time, rendering and sparse logs |
| [Recovery and body posture](demos/native-recovery-posture.md) | Human stop, recovery, reset and crouching capability boundaries |
| [Provider inheritance](demos/native-provider-inheritance.md) | Reuse local model configuration without copying sessions or exposing keys |
| [Point-cloud calibration](demos/native-pointcloud-providers.md) | Render-product camera geometry and measured projection tests |
| [Real PiPER and RealSense](guides/piper.md) | Native DSH control, measured joint feedback and main camera |
| [Stereo cameras](guides/cameras.md) | Wide-FOV1080p rig, half-resolution tool requests, depth and raw-ray geometry |
| [Model catalog troubleshooting](demos/native-gpt6-catalog.md) | Transient discovery failure versus an unavailable model |

## Understand and extend

- [Basic policy skills](../basic-skills/README.md): optional SONIC and π0.5 interfaces,
  external weights and native workspace discovery.
- [Canonical architecture](migration/ARCHITECTURE.md): ownership, native UI,
  robot execution, human rules and the outer/inner agent boundary.
- [Package map](reference/packages.md): native packages, optional HR compositions
  and Protocol v2 libraries.
- [Thin RSI design](migration/THIN_RSI_STAGE1.md): the stage-one rationale and
  implementation plan; read its dated acceptance claims as historical.
- [Contributing](../CONTRIBUTING.md): toolchain, tests, changes and evidence.
- [Upstream compatibility patches](../patches/README.md).
- [Safety Intent Kernel TODO](migration/SAFETY_KERNEL_TODO.md).
- [Security and credential hygiene](migration/SECURITY_BASELINE.md).

## Design and run experiments

- [Benchmark 并行执行/修复与导航自进化协作经验（2026-09-18）](benchmarks/navigation-operations-lessons-20260918.md)：task依赖、formal汇合、最短checkpoint与现行操作约定；不回写冻结规格。

- [Benchmark inventory](benchmarks/README.md): current environments, native DSH
  entry points, dated evidence, blockers and the policy for maintaining results.
- [Parallel evolution skill](../skills/parallel-evolution/SKILL.md): the maintained
  project workflow, shared-NAS file handoffs and evidence-driven next generations;
  start here for new ClawSpine RSI rounds instead of the global training skill.
- [Independent concurrent RSI trials](benchmarks/parallel-rsi.md): worker
  isolation, native task dispatch, module feedback and honest aggregation.
- [Scene-grounded task design](benchmarks/scene-task-design.md) and the
  [authoring skill](../skills/design-scene-tasks/SKILL.md).
- [Scene asset preparation](../scripts/scene-assets/README.md).
- [RoboDojo benchmark integration](../playground/tools/robodojo/README.md): pinned
  sources/assets, official dual-X5 task inventory and isolated basic tests.
- [Task contract](../scripts/scene-bench/CONTRACT.md) and
  [outer evaluator](../scripts/scene-bench/RUNTIME-EVALUATOR.md).
- [Native interface recording](../scripts/dsh/NATIVE_RECORDING.md).
- [Arena suite runner](../scripts/arena/RUN_SUITE.md) and
  [physical receipt interpretation](../scripts/arena/RECEIPTS.md).

## Read measured results

| Report | What it actually establishes |
| --- | --- |
| [Codex xhigh exploration, 2026-09-17](benchmarks/robodojo-codex-xhigh-exploration-20260917.md) | 1800-second official-goal attempt with explicit exploration encouragement: measured capability tests, 600/800 controls, 55 completed chunks + 2 IK failures; stacking 0/1 at wall deadline; full DSH recording 30:08.13 |
| [Codex subscription GPT-6 RoboDojo, 2026-09-17](benchmarks/robodojo-codex-subscription-20260917.md) | Actual `codex/gpt-6-astra/high`, 16 returned images and 373 physical controls; native turn ended normally within budget, stacking 0/1; separate provider condition from BuzzAI |
| [BuzzAI GPT-6 RoboDojo, 2026-09-16](benchmarks/robodojo-buzzai-gpt6-20260916.md) | Global provider + native vision/tool verification; 60 real controls and 34 cm sampled EE displacement, then provider overload; stacking incomplete |
| [Native RoboDojo DSH, 2026-09-16](benchmarks/robodojo-20260916-native-dsh.md) | 14/14 interface checks and real DSH videos; separate 180-second official stacking attempt 0/1, no physical action; inherited text-only V4 Pro |
| [Encouraged π0.5 correction, 2026-09-15](benchmarks/basic-skills-encouraged-20260915.md) | Fresh GPT-6 trial: 2 π inferences, 3 real executions using candidate/correction code, transfer incomplete; delayed drain and emergency-stop acknowledgement |
| [Basic skills, 2026-09-15](benchmarks/basic-skills-local-20260915.md) | One local GPT-6 trial with SONIC and optional base π0.5: self-written IK used, π0.5 unused, transfer incomplete and drain unresolved |
| [Recorded RoboDojo smoke, 2026-09-16](benchmarks/robodojo-20260916-recorded-smoke.md) | 100 real dual-X5 hold controls and a three-camera MP4; no native DSH task evaluation in this run |
| [RoboDojo, 2026-09-15](benchmarks/robodojo-20260915-report.md) | 42-task source inventory, official WebSocket and real dual-X5/three-camera control smoke |
| [Native concurrent batch, 2026-09-15](benchmarks/parallel-rsi-20260915-report.md) | Real stereo GPU acceptance and two independent Flash trials: 1 physical closed loop, 0 completed transfers; explicit post-trial example repair |
| [Native thin RSI stage one](demos/thin-rsi-stage1-report.md) | Model-written control modules and a brief lift; the recorded transfer was **not completed** |
| [Multi-scene infrastructure, 2026-09-12](benchmarks/new-scene-infrastructure-20260912.md) | Scene/backend closed-loop availability, separate from task success |
| [Lightwheel kitchen, 2026-09-12](benchmarks/lightwheel-kitchen-20260912-report.md) | A dated ten-case experiment with explicit limitations |
| [Arena mobile manipulation](demos/arena-mobile-manipulation.md) | The earlier single-skill regression and evidence requirements—not a diverse benchmark |

Some evidence links name files on the experiment host. These are provenance
references, not portable downloadable release assets. Missing local evidence must
be reported as unavailable, never regenerated and presented as the original.

## Historical designs

See [the archive index](archive/README.md) for the retired migration architecture,
earlier plans and old optional HR experiments. Git history preserves deleted
runtime code; it is not installed as a fallback on `main`.
