# Minimal native continuation：实际执行与最终收尾（2026-09-22）

本次补齐了原始八项基线，并完成 RxR 两项 selection 的候选配对，成功率 **0/2 → 0/2，增益 0 个百分点**。R2R 候选只有一项有效 DEV 测量，selection 未执行；RxR 候选 DEV 无有效测量。**完整进化闭环和两个 benchmark 的完整配对比较均未完成。** Renderer 故障未解决，交付完整性修复仅有 CPU 验证，不能据此宣称导航改善。

这是此前[一小时试运行](minimal-trial-20260921.md)的延续，保留原四项有效失败、所有首错和失败 attempt。基线最终 8/8 有效、0/8 成功；两个候选在同样八项上的有效覆盖合计 3/8、成功 0/3。不可用项没有伪造为有效失败，也未从原始覆盖分母删除。

## 授权与实际收尾

- 授权窗口：2026-09-22 **00:39:34–02:39:34 Asia/Shanghai**，截止未延长。
- 01:29:32 完成预算不可用项收尾；01:34 确认 Node 24 完整本地验收通过。最终报告精确生成时间见最终 JSON 的 `generated_at`。
- 这是**截止前提前收尾**，原因是累计 token 预留不足，没有声称持续执行整整两小时。最后一项远端作业 01:08:17 终止，随后完成计量核对、交付修复和报告。
- RUN：`/home/user/develop/ClawSpineEvolution/minimal-20260921T152100Z`。事实源为 `state.sqlite`、`attempts/` 和 `reports/evolution.json`；本报告是其归纳。
- 复用 `clawspine-evolution-continuation-20260922` controller，`max_workers=3`、`max_gpus=2`，累计上限 6 GPU 小时 / 5M tokens。所有 GPU 作业通过该 SQLite 队列和 mdak 适配器从无影提交，没有第二个 controller，没有在 `dev_H100` 跑 GPU。
- 本工作项 `t-d391e79c023a40f3` 是收尾快照中唯一仍运行的 CPU 项，等待 CLI 返回后由原 controller 收取；自身最终收取没有被写成已经完成。
- DSH / `qwen3.8-flash` 自行执行全部机器人工具。外层仅做提案、调度、观察、核对和未来交付修复，没有驾驶或提供路线答案。没有外部消息、Git commit/push 或 Dashboard/UI 修改。

## 冻结版本与证据类型

每个 benchmark 原始两个 DEV、两个 selection 不变；actor 固定 **90 秒**，本轮启动容许时间 180 秒，二者分开。Smoke 不计导航成绩。Prompt-only 候选复用模型和 runtime 相同的已通过 Codex smoke，没有由 benchmark 分数或 actor 自述批准 smoke。

| 范围 | Foundation / archive SHA-256 | Smoke |
| --- | --- | --- |
| R2R 基线及候选 | r4 / `d60e139f8bb235cafd9ab187b5383d3c6f17e52673f798a46aebb915391c4987` | `t-b9fee65addbc4079` 第二次 attempt 已通过 |
| RxR 基线及候选 | r3 / `b3fd1deebe4a09c7c753544f187ae5b5f8074ff831dde339642eef4b42789926` | `t-c354c4e93f364302` 已通过 |
| 不计分 renderer 探针 | r5 / `85c22db410fb8dc05fb0bbe7d2414524d1180539ea30165960f2f1a426f84dd3` | 仅增加 `habitat_render_probe.py`；未计分或批准新 smoke |

具体环境绑定保留于 RUN 的 `private/r2r_ce-runtime-index.json`、`private/rxr_ce-runtime-index.json` 和 renderer probe index；不复制隐藏路线。新 runtime 必须经 `tools/self_evolution/foundation.py` 不可覆盖发布，随后做相同入口实际 smoke；本次本地交付修复未塞入已执行 foundation。

mdak 集群名 `aliyun_sh_h100`，实际 worker GPU 为 **NVIDIA L20Z、81559 MiB、driver 580.105.08**，不能据集群名写成实际 H100。镜像 `md-ak-sh-registry-vpc.cn-shanghai.cr.aliyuncs.com/infra/ai-base:ubuntu22.04-sim5.1.0-lab_2.3.2-ray2.52.0-cu12.8_devel-v2`。被测机器人为 Habitat 虚拟导航 agent 0 的离散动作接口，**没有 G1 或物理机器人实测**。证据是原生调用/停止回执、公开 trajectory 和图像帧；本轮没有新增硬件视频或 DSH 窗口录像。

## 固定分母与实际测量

“—”表示没有有效候选测量，绝非成功或有效零分。所有有效行的 success、SPL、oracle success 均为 0。

| Benchmark | Split | 原始 unit | 基线 steps / 终点距离 m | 候选 steps / 终点距离 m | 候选状态 |
| --- | --- | --- | --- | --- | --- |
| R2R | DEV | `78a7167a6f84fcc6d47ad3bb` | 31 / 12.874691 | 1 / 12.466564 | 账本有效失败；动作 RPC 超时 |
| R2R | DEV | `1e3b1fc7a71a98e4b2429313` | 0 / 8.160346 | — | 启动失败；补跑预算不可用 |
| R2R | selection | `09e94ff84d82070a644db716` | 16 / 7.204763 | — | 未运行，预算不可用 |
| R2R | selection | `b55a550e205631df8592ba65` | 0 / 6.656449 | — | 未运行，预算不可用 |
| RxR | DEV | `83df3b5a823838d9464674b1` | 0 / 16.626951 | — | 启动/交付失败；后续补跑预算不可用 |
| RxR | DEV | `b44200657ead9fd3649cd7d1` | 34 / 22.487835 | — | 同上 |
| RxR | selection | `d5b1c0e2fb89387cfdc73b64` | 0 / 19.975164 | 23 / 20.125700 | 有效失败 |
| RxR | selection | `cfd9645005d921f7db2e7a4c` | 0 / 27.614700 | 36 / 26.812033 | 有效失败 |

旧四项有效失败是 SQLite evaluation IDs **1–4**，verdict 不变；新基线 IDs 5–8，候选 IDs 9–11。最终 JSON 的 `ledger_evaluations` 含账本完整精度 metrics、task/attempt 和时间。

RxR selection 两对采用同一 r3 / 90 秒预算，成功率变化 0；nDTW 分别为 `0.1546505622 → 0.1541600638`、`0.0325414566 → 0.0391725645`。小样本混合变化不支持泛化改善。原生回执证明两项 admitted、prompt 上线、输入未改写和最终释放；deadline 附近仍有未知计量请求。DEV 未完成，不能称完整 DEV→selection 闭环。

R2R 一项账本有效失败同时有 `HABITAT_RPC_TIMEOUT_ACTION_MAY_HAVE_EXECUTED`，路径约 `2.38e-7 m`，不能根据步数/距离变化推断提示词有效。另一项服务启动失败，selection 无候选结果，不能计算完整配对增益。

## 有限提案与失败诊断

原 RxR 候选 `c-2026063679884a4d`：RUN/attempts/t-2026063679884a4d-2/source，903 字节 prompt，SHA-256 `60524c1b00b13859383c08016dd350d9438b0ab3e98e884ade248608ed75ea05`，要求观察后调用真实动作、避免仅陈述意图。

本项生成 R2R 候选 `c-r2r-continuation-d391e79c`，真实目录 **RUN/attempts/t-d391e79c023a40f3-1/source**。Prompt 从 797 增至 1235 字符，SHA-256 `3334ea2053c24a49203d06d9404e23e53ba30601dcb5ec24cffc498d2d4ae67f`。附加要求同一轮调用 `navigation_act`、使用声明的 schema 和新 `invocation_id`，根据真实反馈继续观察，在目标/时间/故障边界调用实际停止；没有路线提示。

假设来自 DEV 公开记录：observe 成功后 actor 仅写移动意图、以 stop 结束。`actor-audit.json` 记录两次 HTTP 200、23/47 output tokens、`tool_choice=auto`；系统上下文 42,303 字符、35 个工具及编码身份可能稀释任务。**未证明 API 解析故障**，没有完整上游原始增量支持该结论。可证伪预测是两个 R2R DEV 均执行移动；实际故障使其无法完整检验。提案未读取隐藏 selection，后续 selection 结果未用于修改候选。

| 首错 / 事实 | 处置 |
| --- | --- |
| RxR DEV 55057：外层 `SCHEDULER_FAILED`，内部 `PRIVATE_SERVICE_START_FAILED` / `INPUT_ACQUISITION_UNRECOVERABLE` | 保留原失败及黑 RGB；零模型调用不作为导航测量 |
| R2R DEV 55066：一项动作 RPC 超时、一项服务启动失败 | 保留有效失败和不可用项；只计划补缺项 |
| RxR DEV 55073：`CANDIDATE_INSTRUCTIONS_REQUIRED` | 原 tar 中 prompt 903 字节，远端该 attempt 实际 0 字节；其他 attempt 为 903 字节。保留空文件/hash，未证明具体写坏者 |
| Renderer 55061 | 两个故障 unit 各 original / original-repeat / isolated-original / isolated-flat，共 **8 个变体**，均无 actor、不计分；环境/进程组关闭 |

探针 RxR 四个最终 RGB 均精确黑图；R2R original 均值 5.3194、标准差 17.8720，但看图是黑色三角碎片，其余三个精确黑图。深度仍有结构。原路径部分 stderr 有 stage-config JSON parse 错误，孤立路径仍黑，尚无单一根因。探针完成不等于 renderer 修复、scene 可用或新 smoke 通过。逐帧路径/SHA/首错/释放见 `continuation-renderer-probe-results.json`。

本地修复 `tools/self_evolution/habitat_transport.py`：从 archive 计算预期文件 hash，在首次解包后和幂等复用时核对实际内容，拒绝文件或父目录 symlink；校验通过才写新发布清单。既有损坏发布保留并报错。修复前副本/后哈希见 `continuation-infra-repair.json`。**仅为未来交付修复，未远端部署或 GPU 验证，未回写旧 trial 成功。**

## 执行与远端释放

既有 controller 00:43 开始实际队列。01:24:09 独立查询八个 mdak job 均为终态，SQLite `release.scheduler_released` 全为 true；此前已结束 mdak attempt 也无释放回执缺口。Episode 未 admitted/released 与整个调度作业最终释放是不同字段。

| Job | Task | 用途 | 调度终态 | 终态更新时间 |
| --- | --- | --- | --- | --- |
| 55056 | `t-1081410ab8f64ff1` | R2R 两项 DEV 基线 | SUCCEEDED | 00:47:08 |
| 55057 | `t-e53b383ac23441d2` | RxR 两项候选 DEV | FAILED | 00:47:06 |
| 55060 | `t-dc05f8b997114125` | 缺失 R2R selection 基线 | SUCCEEDED | 00:49:43 |
| 55061 | `t-1d1f848453ee4eff` | 不计分 renderer 探针 | SUCCEEDED | 00:55:25 |
| 55062 | `t-c9ae64d5318b4bdc` | 缺失 RxR DEV 基线 | SUCCEEDED | 00:53:42 |
| 55066 | `t-3be3873c321144b1` | R2R 候选 DEV | FAILED | 01:04:10 |
| 55067 | `t-14b7f5768f45435e` | RxR 两项候选 selection | SUCCEEDED | 01:04:38 |
| 55073 | `t-4d5b37d2ddc24591` | RxR 候选 DEV 重试 | FAILED | 01:08:17 |

调度 SUCCEEDED 不表示机器人成功。Active GPU reservation 为 0，报告阶段没有新增 GPU 作业。原 controller 留在原位，只有本项等待最终收取。

## 预算、计量与未运行任务

收尾快照尚未计入本工程项最终 CLI 用量。已知 input+output **3,677,154 tokens**；实际发出但缺 provider usage 的请求保留预留，保守口径 **5,067,154**，超过 5M。即使扣除本工作项全部 200,000 预留，仍为 4,867,154；最小待执行项需 200,000，合计仍超限。因此没有提高上限或把未知请求计零来继续运行。

| Provider / model | 已知 input | 已知 output | 已知 cached input（含于 input） | 实际请求 | 缺失 input/output 计量 |
| --- | --- | --- | --- | --- | --- |
| Bailian / qwen3.8-flash | 3,264,229 | 9,657 | 2,667,008 | 135 | 7 |
| Krill / gpt-6-astra | 297,692 | 6,749 | 145,536 | 8 | 1 |
| Bailian / embedding vision flash | 98,554 | 273 | 未知 | 56 | 0 |

另五条 `receipt_reconciliation/no_model_execution` 是**会计核对记录，不是付费模型请求**。其原生 receipt 明确 request_count=0、无未知 usage、wire 空且调度已释放；真实请求后 AbortError 缺计量的八项未清零。费用仍未知（null），不能把 known cost=0 当免费；缓存 tokens 不重复相加。GPU 生命周期未结算保守上界 **1.686620227 GPU 小时**、20 个 attempt 无实测 GPU 计量；projection 的 measured=0 不表示无消耗或实际账单。

01:29:32 将三个尚未启动（attempts=0）的任务记为 `unavailable / RUN_LIMIT`：

- `t-d940bddb201f4d41`：R2R 缺失一项候选 DEV，200k。
- `t-a5ea1469401b4059`：R2R 两项候选 selection，350k。
- `t-bf09235dae0a4b9c`：RxR 两项候选 DEV 交付重试，350k。

具体计划仍保留在 `continuation-paired-completion-plan.json`。没有缩短 actor、替换 unit 或改评分口径。未来另获预算才能补齐；若改 renderer/runtime，必须新 foundation、同入口实际 smoke、独立版本配对 cohort。当前未启动。

## 本地验收与制品

新增四项交付 CPU 测试覆盖正常/幂等、零字节、缺文件、同内容 symlink；相关交付/调度 16 项通过。最终以 **Node v24.21.0、corepack pnpm@11.7.0 check** 完整验收 exit 0，含 self_evolution **133 项测试**。第一次 Node 22 执行不作为要求的 Node 24 验收，随后已正确重跑。组件验收不证明 GPU 路径修复。

以下制品均位于 RUN/launch-support/：

- `continuation-final-summary.json`：机器可读事实快照，包含全部 11 条测量、版本、覆盖、预算和释放。
- `continuation-r2r-proposal.json`、`continuation-paired-completion-plan.json`：真实候选源、有限假设、具体任务计划。
- `continuation-final-remote-release.json`：八个 mdak job 独立终态查询；summary 另记录 SQLite 释放核对。
- `continuation-budget-closeout.json`：未改 deadline/上限、逐 attempt 预留和未启动任务终态。
- `actor-audit.json`、`continuation-renderer-diagnosis.json`、`continuation-renderer-probe-results.json`：actor 行为和不计分图像诊断。
- `continuation-empty-prompt-diagnosis.json`、`continuation-infra-repair.json`：交付失败、损坏证据、本地修复及边界。
- `continuation-zero-request-metering.json`、`continuation-additional-zero-request-metering.json`：有凭据的零请求核对。
- `continuation-pnpm-check-node24.log`：正确 Node 版本的完整验收日志。

最终状态：部分实际评估完成、无成功率增益、完整闭环未完成；基础设施和预算阻断有记录，远端作业已释放，历史失败未被后来的修复描述覆盖。

## 最终 CLI 收取后的补充核对（2026-09-22 13:09）

上面的3,677,154 tokens是后台工程CLI尚未收取时的历史快照。现已核对最终
controller账本：已知input+output为 **7,652,771**，其中缓存输入 **5,953,024**
是input子集，另有8条用量不完整。本任务与桌面子agent用量不在该账本范围内。

最后一个后台CLI本身累计input3,929,156、output46,461、cached3,140,480，
于01:44:54以 `TOKEN_BUDGET_EXCEEDED` 收取，状态unavailable；已写出的报告与
候选产物保留。原最终报告所写“工程项仍待收取”仅适用于其生成时点。当前
controller状态finished，无活动任务，20个GPU作业均有终态释放。

5M是本轮编排设定的预算，不是实际供应商账单。预留先阻止了后续测评，而
CLI用量仅在其整轮结束时进入worker计量，导致未能及时限流：最终已知总量
反而超过5M。这是预算监测/结算机制的缺陷，不能描述为预算已严格执行。

导航结论不变：基线8/8有效、0/8成功；两个候选共3/8有效，RxR仅2项selection
完成0→0配对，R2R无候选selection。完整自进化闭环仍未完成。新增核对制品
`launch-support/continuation-final-accounting-readback.json`，不覆盖历史报告快照。
