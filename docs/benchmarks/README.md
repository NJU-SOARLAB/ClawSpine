# Benchmark inventory

[任务定义与数据绑定](../self-evolution/task-profiles-20260930.md)：
[`tasks/vln.toml`](../../tasks/vln.toml) 明确当前本地 R2R/RxR 数据集、路径与划分，
配置 SR/SPL/nDTW/时延目标及统一 VLN 研究使命；载入时与真实冻结输入校验一致。

当前执行[基线优先的 12 小时进化](../self-evolution/pipeline-12h-20260930.md)：可运行性冒烟、完整 B0、部分 DEV 树搜索、关键节点补全及最终名单 selection 已实施；修复后的独立 r2 已启动，原截止不延长。旧 24 小时轮已停止，59 个云作业均终态，原基线 12/72 与所有历史记录保留；原因见[全管线审计](../self-evolution/pipeline-review-20260930.md)。

[2026-09-30 检索与恢复接续修复](../self-evolution/codex-recovery-20260930.md)：统一实际 Codex CLI 到 0.159.2，后续外层使用 GPT-6.1 Sol；原导航模型、冻结输入、111 条已有 DEV 和截止保留。

[24 小时树实验（2026-09-29）](../self-evolution/tree-search-24h-20260929.md)：DeepSeek V4.1 Flash 官方直连，新预检/冒烟，64 卡用户上限；PRO 候选池另行非计分资格检查，实际并发、树进展与失败在本轮记录。

[外层发布不中断云作业（2026-09-29）](../self-evolution/publication-handoff-20260929.md)：新 md_ai_kit attempt 独立执行、同身份接管，排队不再阻挡 Controller 发布；停止、截止、回退和一次提交经本地进程集成测试，未改冻结 GPU 版本或历史分数。

[共享树搜索与真实 DSH 并行桥（2026-09-29）](../self-evolution/tree-search-implementation-20260929.md)：
DeepSeek V4.1 Flash、同一候选跨 R2R/RxR；新增分阶段固定前缀测量和逐题回传。
真实单卡 4 episode、双卡 6 episode 并发已观测，GPU UUID 与实际 renderer 对应。
[两小时短测结果、失败及释放](../self-evolution/tree-search-short-test-20260929.md)单独记录；不是 fixture 吞吐或完整算法提升证明。

[SOARLAB-RSI-Infra 并发原型与独立实测（2026-09-29）](../self-evolution/rsi-infra-concurrency-20260929.md)：单/双卡4–1024逻辑窗口、真实驻留边界、三提供方API阶梯与固定N复测；属于infra fixture，非DSH导航评分。

[2026-09-29 Benchmark infra 性能与单卡归属复测](../self-evolution/benchmark-infra-performance-20260929.md)：RTX6000 单卡作业暴露 8 卡，不能归属 GPU 采样；新增 worker/Habitat UUID 校验，在独立 4090 单卡环境完成三组非计分复测。每秒采样显示约 1% 设备活跃率；任务行为不同，未证明并发方案加速。当前自进化冻结 runtime 未切换。

[2026-09-28 统一算法重启](../self-evolution/unified-algorithm-20260928.md)：一个B0与共同源码哈希跨R2R/RxR固定各24 DEV+12 selection，从新预检/冒烟开始；旧轮分scope候选树已停止归档，成绩不导入。当前验证矩阵与历史失败分开显示，截止仍为9月29日04:12北京时间。

[2026-09-26 三天重启](navigation-72h-restart-20260926.md)：Qwen单模型、同两类型72项、GPU目标8–16动态；12小时检查，72小时截止。

[2026-09-26 Agent-native首周](../self-evolution/implementation-20260926.md)：原生Codex
作为实际负责人，新测量从零，先2 GPU、容量10；R2R/RxR固定20条起步。资源预检
57739通过；Controller已完成回执分类修复，R2R/RxR新版本冒烟均通过，基线推进中，
尚不宣称导航提升。详见[首周测量与恢复记录](navigation-week-20260926.md)。

当前基线前先执行确定性的原生可运行性冒烟，Dashboard 按 benchmark×模型显示接入状态；算法表现留给正式计分。旧[外层 Codex 语义冒烟说明](../self-evolution/benchmark-smoke.md)仅用于解释历史轮次，不是新管线的准入要求。

[2026-09-25 Qwen 新轮次](../self-evolution/qwen-preflight-10h-20260925.md)：资源/数据预检与两套原生冒烟已通过，固定基线20/20完成。正在测量模块候选；已接入零模型轮询的低频故障观察。新增插件的原生Schema兼容问题正在修复，不计作导航失败或进化改善。

新外层自进化实现：[Self-evolution v2](../../tools/self_evolution/README.md)，复用native入口与固定selection；[2026-09-22 实际 continuation](../self-evolution/minimal-continuation-20260922.md) 已补齐8/8基线，RxR两项selection配对成功率0/2→0/2，R2R配对及完整进化闭环未完成。CPU验收与实际GPU测量分别记录。

导航72小时轮次已结束；[结果与有效性复盘](../retrospectives/navigation-72h-20260921/README.md) 和 [源码版本归档](../../experiments/navigation-72h-20260917/README.md) 记录当前可复用边界。

[Self-evolution live plan, role policy and evidence audit](../self-evolution/README.md)

This is the maintained entry point for benchmarks and embodied evaluation in
ClawSpine. It records what can be launched, what was actually tested, and the
remaining limits. Dated reports preserve individual experiments; this page does
not replace their frozen inputs or retroactively upgrade their results.

Inventory reviewed: **2026-09-17**. Launcher/source audit: ClawSpine
`f5585c5dcef8bc2e1704f878b08b4adcd8a032d9` plus the preserved local changes.
This audit is not a fresh GPU run of every row. The evidence dates below identify
the last recorded validation, which may precede the current code.

The [2026-09-18 GOAT terminal metric audit](navigation-goat-terminal-metrics-20260918.md)
documents the prospective named upstream/composite success fields and 79 passing
Habitat component tests. Existing frozen results and generic success aliases
remain unchanged; this reporting correction is not a scored task result.
The [original GOAT/EQA authoring report](navigation-goat-eqa-authoring-20260918.md)
records four native development trials with verified release and zero successful
GOAT subgoals or EQA answers; it preserves each complete 228-row job ledger.

The [2026-09-18 G1 freshness diagnostic repair](navigation-g1-freshness-20260918.md)
adds decision-time evidence for future stale-observation stops after two timed-out
native missions. The cause and physical benefit remain unproven; the practical
Sonic configuration and existing trial verdicts are unchanged.

The [2026-09-18 memory image delivery repair](navigation-memory-image-delivery-20260918.md)
addresses a measured provider rejection of an 11×8 memory crop with lossless
delivery padding. It requires a future shared observation condition and matched
control; current B0/P3 releases and results remain unchanged.

The [2026-09-18 G1 camera cadence diagnosis](navigation-g1-camera-cadence-20260918.md)
records16 exact camera-stream freshness cancellations from two real tasks and a
rejected producer scheduling candidate. Physical benefit remains unproven;
the running task and its stopping/precision thresholds were not changed.

[PiPER 实机接口验证，2026-11-19](../demos/piper-realsense-20261119.md) 记录了两台 PiPER 分别通过原生 DSH 执行的腕部往返、双臂 URDF 显示及 D435 RGB8、对齐 Z16、红外取帧和面板切换。该记录属于接口验证，任务成功率尚未测量。

## Available environments and evaluation paths

All commands below run from the `ClawSpine` repository root. GPU launches require
the prepared simulator, external assets, controller weights where applicable,
and a configured model provider. `ACCEPT_EULA=Y` expresses the operator's existing
license acceptance; these commands do not install or license assets.

| Benchmark / environment | Embodiment and covered interface | Launch / evaluation entry | Last verified evidence and result | Current availability / limits |
| --- | --- | --- | --- | --- |
| **Navigation72h Habitat** | Native DSH RGB-D observation and discrete Habitat actions; private official-metric bridge | [Integration guide](../../playground/benchmark/navigation/habitat/README.md); [fixed-denominator driver](../../playground/benchmark/navigation/habitat/BASELINE_DRIVER.md); [2026-09-18 implementation](navigation-habitat-20260918.md) | Native RGB-D/action and memory components;90dev/selection scene diagnostics; four-suite bridge2/4strictpasses; no scored B0 or prompt gain | Official/full freeze remains separate from prospective local frozen VLN cohorts. Batch worker supports up to228logical partitions and optional per-shard compact NAS checkpoints every30seconds and at terminal; scheduler GPU caps are unchanged. |
| **Navigation72h local frozen condition** | Original selected VLN tasks, explicitly frozen local assets and Habitat-Sim0.3.3; official equivalence unclaimed | [Condition and prospective cohort freeze](navigation-local-frozen-20260918.md) | Cohort-aware inventory/materializer/worker checks; first queue R2R dev32, then selection16, retaining228plannedrows | Requires actual scoped receipts and subsequent trials; earlier authoring results are not promoted. |
| **Navigation72h G1/Sonic practical waypoints** | Same 43-DoF G1 and Sonic; local waypoint controller configuration | [Configuration and measured accuracy](navigation-sonic-practical-20260918.md); [shared experiment profile](../../playground/benchmark/navigation/README.md) | Practical config portable checks pass; combined task 52573 failed package-manager download before either model or body started, zero requests; no new-configuration navigation score | Offline native profile composition has portable tests only. Continue normal navigation tasks after deployment; combined smoke budget consumed. Preserve old failed/cancelled verdicts and actual stop/release. |
| **RoboDojo** | Official `dual_x5`: two ARX X5 arms, head + two wrist RGB cameras; joint/gripper and native CuRobo EE interfaces; 42 tasks / 54 configs | `ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 corepack pnpm@11.7.0 dsh:dojo --task stack_bowls --record-ui`; [latest xhigh/exploration condition](robodojo-codex-xhigh-exploration-20260917.md) uses explicit Codex subscription, `--evaluate --wall-seconds 1800 --reasoning-effort xhigh --task-context ...`; retain the recorded exact public context | [2026-09-17 xhigh exploration](robodojo-codex-xhigh-exploration-20260917.md): 58 complete model messages + 1 cancelled partial, 65 images (64 with complete continuation), 600/800 controls; 55 completed chunks + 2 IK failures, stacking **0/1** at the 1800-second deadline; full DSH video 30:08.13. [Prior high run](robodojo-codex-subscription-20260917.md), [BuzzAI](robodojo-buzzai-gpt6-20260916.md) and [V4/interface checks](robodojo-20260916-native-dsh.md) remain separate | **Native DSH runnable with measured robot motion, exploration and feedback.** Latest attempt exhausted wall time, not its control allowance. Global default remains BuzzAI; Codex was a per-run choice. Budget, effort and public context changed together; no causal improvement claim or combined score. One task/seed/layout is not the full suite; all 42 tasks have not been run. |
| **Galileo single-box, native DSH** | G1 43-DoF; ordinary DSH session, camera/depth/proprioception, direct whole-body control and generated Low Reflexes; Homie V2 by default | `ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_rsi.mjs`; [interactive guide](../guides/getting-started.md), [concurrent runner](parallel-rsi.md) | [2026-09-15 native batch](parallel-rsi-20260915-report.md): two independent `deepseek-official/deepseek-flash` trials, one measured physical closed loop, neither transfer completed; source `3e961ddb…` / platform `3f05a7b7…` | Native DSH interactive and experimental batch paths available. One box-transfer task family; no diverse benchmark score. |
| **Galileo fixed GR00T regression** | G1 + Homie V2 + pinned GR00T box-transfer policy; ten robustness cases of the same skill | `ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_arena.mjs --scene-readiness /absolute/verified-readiness.json`; [fixed suite runner](../../scripts/arena/RUN_SUITE.md) | [2026-09-12 audited report](../demos/arena-mobile-manipulation.md): strict native/physical/video chain **7/10**; actual frozen versions and ten videos in that report | Historical scored baseline with a retained launcher and evaluator. Requires a verified readiness file. Latest native RSI code is a different configuration; its score is not inherited. |
| **Lightwheel RoboCasa kitchen, layout 1 / style 1** | Same G1, generic navigation + GR00T manipulation; kitchen USD is environment data | [Scene launcher configuration](../../playground/tools/vla_isaac/UNIFIED_SCENE_BACKEND.md); `node scripts/launch_dsh_sim.mjs --help`; [outer experiment runner](../../scripts/scene-bench/run-scene-experiment.mjs) | [2026-09-12 ten-task report](lightwheel-kitchen-20260912-report.md): 9/10 cases had physical control, strict full-chain success **0/10**; DSH `0.1.5-alpha.1`, `deepseek-official/deepseek-flash` | Dated native DSH execution established. Supply explicit scene/spawn/camera configuration and frozen tasks; no packaged one-command default kitchen suite. Cabinet/appliance skill competence and full robot-asset closure remain limited. |
| **BEHAVIOR / OmniGibson `Rs_int`** | Same native G1, Homie and GR00T; OG 3.9.2 / Isaac Sim 5.1, CPU PhysX + GPU rendering | `ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_omnigibson.mjs --scene Rs_int --spawn '-1.5,0.699999988,0,0'`; [adapter and dependencies](../../playground/tools/omnigibson/README.md) | [2026-09-12–13 infrastructure report](new-scene-infrastructure-20260912.md): ten native tasks, nine with navigation; separate two-query GR00T feedback/stop check; per-run input hashes retained | Native DSH infrastructure path available on the prepared licensed installation. Semantic task judge unvalidated, `goalSuccessRate=null`; separate gesture check ended blocked. Other downloaded scenes are untested. |

**No combined success rate is defined across these rows.** They differ in
embodiment, policy, task distribution, observation access, code and evaluation
rules. In particular, RoboDojo's dual-X5 arms do not silently replace G1, and
Galileo's ten perturbations do not become ten task families.

The [optional basic policy library](../../basic-skills/README.md) provides SONIC
and π0.5 integration experiments, not another environment benchmark. Its latest
[2026-09-15 native trial](basic-skills-encouraged-20260915.md) used
`codex/gpt-6-astra`, two real π0.5 inferences and three physical executions;
transfer was incomplete and stopping remained limited. Optional skill presence
does not establish compatibility or success for every row above.

## What each status establishes

| Evidence level | Required evidence | Does not establish |
| --- | --- | --- |
| Assets available | Source/asset revision, license status, verified manifest and supported configuration list | Scene load, runnable robot or task feasibility |
| Infrastructure smoke | Real simulator observations, actuator execution and stop/cleanup receipts; label any synthetic protocol fixtures | Native model decision-making or task success |
| Native DSH runnable | Exact public task entered through the native user interface/API; actual configured model, native tool calls, measured actions and subsequent observations | Success from terminal prose or connection readiness |
| Scored trial | Frozen inputs/evaluator, fixed denominator, independently supported goal verdict and evidence linked to the same trial | A current score for changed code, another embodiment or untested task families |

World feasibility, current harness skill coverage and measured task success must
remain separate. An authoring probe can establish feasibility without being a
scored trial. During admitted trials the outside developer may observe and stop
the system; scene edits, privileged hints or code repairs require a new run.

## Running and recording a new trial

1. Use the environment's guide to prepare a fresh isolated run. Record actual
   code/snapshot hashes, model IDs, controller/checkpoint, scene/task/seed/layout,
   allowed observations, budget and evaluator version before admission.
2. For a scored suite, fix tasks and denominator before dispatch. Use the
   [task contract](../../scripts/scene-bench/CONTRACT.md) and
   [outer evaluator](../../scripts/scene-bench/RUNTIME-EVALUATOR.md). Private goal
   predicates and reference plans stay outside the tested model's workspace.
3. Inspect the actual native conversation and simulator images, then start the
   [DSH window recorder](../../scripts/dsh/NATIVE_RECORDING.md) before submitting
   the public user instruction. Record through the terminal outcome and measured
   stop. Simulator camera MP4s and real DSH window recordings are distinct assets;
   never label one as the other.
4. Preserve failures, refusals, timeouts and unreached cases. Link the task receipt,
   native trace, physical measurements, evaluator verdict, video metadata and
   cleanup record. A scheduler `SUCCEEDED`, successful tool call, model statement
   or stationary screenshot is not a semantic task verdict.

The old [Playground benchmark directory](../../playground/benchmark/README.md)
contains the retired Python envelope-protocol runner. It is historical material,
not an entry into current native DSH evaluation. Portable `pnpm check` and
protocol/browser fixtures likewise belong to software validation, not robot
benchmark results.

## Keeping this inventory current

Update this page in the same change that adds, removes or changes a benchmark
entry point. The person or agent completing a round maintains the row; a new
report is written as `docs/benchmarks/<benchmark>-YYYYMMDD-<run>.md` and linked
here and from the [documentation index](../README.md). Keep earlier reports and
their original verdicts intact.

Each maintained row/report must include:

- **Identity and scope:** stable benchmark name, upstream version, robot,
  scene/task families, supported action/observation interface and exclusions.
- **Entry and prerequisites:** tested command, setup guide, assets/license,
  simulator and model/controller dependencies. A help command is explicitly a
  configuration entry, not a tested launch.
- **Last test:** date, unique run ID, source commit plus dirty-file/snapshot
  hashes, image/environment and actual provider/model/checkpoint identities.
- **Evidence and outcome:** native trace, physical receipts, judge/version,
  original denominator, per-case outcomes, recording type and path, cleanup.
  Use `null` for an unmeasured goal verdict, not zero or an inferred success.
- **Blockers and freshness:** missing assets, unavailable evidence, unsupported
  controller/task, unverified evaluator, changed code since the last run, and the
  next check required to promote the status.

New wording, seeds and small pose changes are robustness variants. Add a new
task family only when its world-state transitions, operations/dependencies,
objects/destinations or navigation requirements materially differ. Count
families, configurations and executed episodes separately.

Evidence may live in private external run directories; link portable guides and
dated reports from this index, and put host-specific evidence locations in those
reports. Record unavailable original artifacts honestly. Never regenerate a
missing recording and label it as the original, publish authentication links, or
commit large scene/model/video files.

- [Shared navigation prompt development comparison (2026-09-18)](navigation-prompt-authoring-20260918.md): four unscored native trials; candidate retained without promotion.

- [Native EQA development execution (2026-09-18)](navigation-eqa-authoring-20260918.md): both models observed and navigated but did not submit an answer; unscored failures retained.

- [Route-preserving recovery comparison (2026-09-18)](navigation-route-recovery-20260918.md): eight unscored R2R/RxR trials; P2 rejected under preregistered criteria.

- [2026-09-18：Benchmark 并行执行/修复与导航自进化协作经验](navigation-operations-lessons-20260918.md)：组件独立推进、formal证据汇合、固定分母与有界恢复。

## 2026-09-22：v2 一小时真实小样本

[R2R/RxR 各四项的真实运行报告](../self-evolution/minimal-trial-20260921.md)：两项外层Codex冒烟通过，4/8基线测量有效且均失败，一个候选提示词产出但未复测；不构成完整进化闭环或导航涨分。实际GPU任务已全部释放。


## 2026-09-22：两小时授权 continuation 的实际收尾

[独立最终报告](../self-evolution/minimal-continuation-20260922.md)：保留原四项有效失败，补齐原始8/8基线（均失败）；候选有效覆盖3/8，RxR selection完成2/2配对且成功率增益0，R2R selection未运行。Renderer八个无actor变体仍异常；交付完整性修复仅CPU验证。累计token预留不足，三项未启动任务记为RUN_LIMIT，截止前提前收尾，八个远端作业全部终态释放；不宣称完整闭环、物理机器人验证或导航改善。

## 2026-09-23基础设施修复

[修复与行为计划](../self-evolution/infrastructure-repair-20260923.md)：无自设预算，
controller真实持续对话、ModelTrace/AIG实际检测、7阶段进度及原Dashboard交互
已恢复。交付原子发布及消费者校验实测；黑图定位到特定原生渲染分配，健康实例
动作/观测/停止验证通过，集群层隔离仍需Infra。未启动新的计分基准。

## 2026-09-24 下一轮原生模块候选

Habitat适配器新增candidate.json普通DSH插件装载、原生终态错误分型、上下文策略
和独立重复计量ID。此次只做CPU合同/模块加载测试，没有新的GPU评分或G1验证。
见[实施与边界](../self-evolution/infra-module-evolution-20260924.md)。

## 2026-09-25：Qwen 原生插件契约准备检查

[十小时运行记录](../self-evolution/qwen-preflight-10h-20260925.md)新增真实安装 DSH
ToolRuntime 注册检查、启动错误透传和独立兼容性子候选。34 项定向 CPU 回归通过；
不可变 controller/runtime 版本与两个语法兼容子件已准备，实际发布和新 native smoke
仍待原工程任务结束后由桌面线程执行。原失败不回写，不据此宣称导航改善。

- [Habitat 观察图像材质颜色修复与验证（2026-09-26）](../self-evolution/material-color-repair-20260926.md)：新渲染条件保留几何、纹理与评分，旧图和旧成绩不回写。


### 2026-10-01：统一 VLN 树搜索轮次已结束

[完整复盘与实际谱系](../retrospectives/tree-pipeline-20261001/README.md)。同条件本地固定DEV每域24条：B0 4/24、0/24；r4 11/24、4/24；r16 17/24、2/24。基线72条完成，两个入围版本最终selection48次执行因集群排队未启动，仍无完整最终比较/冠军。此为本地VLN-CE-like结果，不等价官方全量/SOTA。全部155个远端作业已确认终态，原始失败与未测项保留。
