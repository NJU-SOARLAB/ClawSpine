# 72 小时导航实验：结果、资源与阻塞复盘（只读审计）

审计日期：2026-09-21（中国时区）。审计对象是冻结运行
`/home/user/develop/ClawSpineVLN72h/navigation-20260917T183002Z` 的已存档控制面、事件和报告快照；没有启动服务、提交 GPU 作业或调用模型。本报告不复制私有日志、密钥、封存题目或媒体内容。

## 结论

实验的最终科学结论应为**比较不完整、导航泛化改进未建立**，而不是“成功”“整体无增益”或“账单已结清”。确实有两类较窄的正面证据：

- 一个匹配的 DeepSeek R2R DEV 导航对照为 0/0 成功、SPL 0/0，属于**有有效比较的无增益**；
- 一个 DeepSeek 引导回忆对照为候选 4/4、参考 2/4，候选的调用和报告 token 更少，属于**单一回忆问答对照的改进**，不是导航、跨模型或默认版本的改进。

最终 g007 选择检查点则只有 1 条有效 Qwen control timeout（`success=0, SPL=0`）、8 条 `integrity_failure` 无效记录，不能计算候选相对控制的增益。把 386 个调度作业的终态、50 个“本轮关闭”条目或上述回忆结果写成导航成功，都是错误的分母替换。

## 分母与可比性

| 名称 | 精确计数/含义 | 不能推出的结论 |
|---|---:|---|
| 原始 B0 | 228 = 178 已执行 + 2 准入前终态失败 + 48 G1 blocked/unrun | 不是本次 g007 的 152；不可被新 DEV 作业或 closed50 消耗、补齐或重写。|
| 原始 G1 | 48 | 是上述 228 中的 G1 任务身份；本轮未形成正式冻结试验。|
| closed50 | 50 = 48 个 G1 `SKIPPED_THIS_ROUND` + 2 个 MP3D-EQA `FAILED_TERMINAL` | 是阻塞处置账本，不是 50 个通过、也不是“已完成 G1-48”。其账本明确 `original_denominator=228` 且 `original_history_unchanged=true`。|
| g007 选择计划 | 152 = 76 control + 76 candidate；其中 120 可执行、32 不可用 | 不是旧 228 的重新评测。|
| g007 实际状态 | 1 valid、8 invalid、111 unrun、32 unavailable；32 条原序 R2R 已排，9 条结束、23 条未结束，另 88 条可执行项延期 | 不构成任一 suite/model/arm 的完整配对。|

因此，`closed50` 与 G1-48 是**同一组 48 个 G1 历史身份在本轮被跳过**（另加 2 条 EQA 历史失败），而非与 228、g007-152 相加或相减的成功样本。G1 账本本身还说明任务目录未正式冻结，不能倒造冻结 trial ID。

还需纠正“整个 72 小时只有 g007 一条有效记录”的误读：原始 228 的历史汇总是 **178 条已执行 = 177 valid + 1 invalid，另有 2 条准入前终态失败和 48 条 G1 blocked/unrun**。但这 178 条不是最后 g007 的同一批试验，也不是 formal B0 成绩：它们使用的条件标明为 `navigation-local-frozen-v1` / `local_vln_ce_like`、`official_equivalence=false`。后来的 A60 输入可靠性验证只对其新冻结来源和新 cohort 有效，不能回溯证明早期 178 条的输入链路可靠；同样，早期记录仍是已执行历史，不能因为后续发现输入问题而被抹掉。

### 哪些“初始/改进”结果可比

| 对照 | 可比性 | 结果 | 限制 |
|---|---|---|---|
| A60 core vs A69 feedback，匹配 DeepSeek R2R DEV | 可比 | 两行均合格；success 0 vs 0，SPL 0 vs 0 | 一个 DEV 任务/模型，不能推广；Qwen 的两条预声明行 UNRUN。|
| pose-gated vs pose-independent 图像回忆，匹配 DeepSeek | 可比但仅限回忆 | 4/4 vs 2/4；候选 4 model / 5 tool calls、82,651 tokens，参考 5 / 7、103,445 tokens | 不是导航评测；任务提供序列标识，不能证明自然提示检索、路线完成或跨模型迁移。|
| g007 candidate vs control | 不可比 | 唯一有效记录是 Qwen control timeout（0/0）；其余 8 条无效 | 没有完整 arm、没有成对有效行；无效记录的 post-actor 异常/退出码/耗时已被历史 handler 丢弃。|

### B0/P1/P2/P3：已存档 SR 小表

下表只汇总具有明确控制/候选映射的历史本地记录；SR 是 `verified_successes/planned`。P1/P2 的数值均为**未计分单例 DEV fixture**，只能说明那一次对照，不能与 P3 完整 selection 或正式 228 混合。P3 的各 suite 仍受“全多套件 selection 未完成、不得晋级”的冻结规则约束。

| 代际/套件 | Qwen：B0 → 候选 SR | DeepSeek：B0 → 候选 SR | 可比性与结论 |
|---|---:|---:|---|
| P1，R2R-CE（各 arm 1 条） | 0/1 → 1/1 | 1/1 → 1/1 | unscored 单例、局部输入/任务；不可推广。|
| P2，R2R-CE（各 arm 1 条） | 0/1 → 0/1 | 0/1 → 0/1 | unscored 单例；无 SR 改进。|
| P2，RxR-CE（各 arm 1 条） | 0/1 → 0/1 | 0/1 → 0/1 | unscored 单例；无 SR 改进。|
| P3，R2R-CE（各 arm 8 条） | 1/8 (12.5%) → 4/8 (50.0%) | 1/8 (12.5%) → 0/8 | 两模型方向相反；不可据此选择。|
| P3，RxR-CE（各 arm 4 条） | 0/4 → 0/4 | 0/4 → 0/4 | 完整配对、无 SR 改进。|
| P3，HM3D ObjectNav（各 arm 4 条） | 0/4 → 0/4 | 0/4 → 0/4 | 完整配对、无 SR 改进。|
| P3，HM3D-OVON（各 arm 8 条） | 2/8 (25.0%) → 0/8 | 0/8 → 0/8 | Qwen 下降 25pp；是明确反证。|
| P3，GOAT（各 arm 2 条） | 0/2 → 0/2 | 0/2 → 0/2 | 完整配对、总体 SR 无改进；DeepSeek 子目标 SR 0 → 8.33%，不等于任务成功。|
| P3，MP3D-EQA（各 arm 4 条） | 1/4 → 0/4（候选仅 2 valid） | 1/4 → 1/4（候选仅 2 valid） | 不是完整可比 cohort；EQA 指标为 accuracy，不能并入导航 SR。|

早期 B0 本地 R2R completion 也单独记录了 DEV Qwen 0/16（15 valid）与 DeepSeek 1/16（16 valid），以及 selection 两模型各 1/8；这些是描述性历史基线，不是 P1/P2/P3 共用的可交换全局分母。

## 成本、用量和资源：不应累计快照

应采用最后一次冻结报告所绑定的 `snapshot-b64694ca40275280867e`（2026-09-20 16:31:53Z）作为滚动总览：34,669 accounting units，34,460 条有 usage（99.397%），3,053,882,371 已知总 token，209 条缺 usage；已知实际调用 34,666。它覆盖多轮/多模型，不是 g007-only；`cached_tokens` 和 `reasoning_tokens` 分别是输入/输出的字段或子集，不能在总 token 之外再相加。

早一份 acceptance 快照为 `snapshot-339dd9e0bc45ce3a4dd4`（14:50:23Z）：34,616 units、34,407 有 usage、3,046,408,839 tokens、参考小计 ¥1,302.912146。最后快照是对它的**更新**（+53 units、+53 有 usage、+7,473,532 tokens；参考小计 ¥1,310.062811），绝不可把 ¥1,302.91 与 ¥1,310.06 相加，也不可把两个 token 总量相加。快照的计价基准明确为“每个已知账户池一个当前窗口参考、不得 token→quota 换算”。

¥1,310.062811 是 `partial_estimate`，并非发票、现金支出或完整项目归属：Krill、embedding、GPU 均部分缺失，provider/account 归属也不完整；真实现金和实际 GPUh 均为 unknown。保守资源账本分别记载 100.634875 job GPUh、7.716667 research hold GPUh、192 benchmark hold GPUh；它们允许重叠且不退款，不能同实际 GPU 消耗等同，亦不能与 watchdog 的 62.561457 allocation-duration 指标替换。全局预算 8 GPU / 576 GPUh，按该保守算术余额 275.648459 GPUh，不代表可用实机余额或节省。

若只问“这个参考小计中最大一项”，不是实际现金的 Krill 等效估算 ¥740.196817（56.50%）最大，其次为 GPU 市场参考 ¥263.282374（20.10%）、OpenAI 当前账户窗口参考 ¥208.795708（15.94%）、百炼账户参考 ¥96.923077（7.40%）。它们混合账户窗口、套餐假设与市场代理，故只能解释为**该 reference subtotal 的构成**，不能解释为付款流向。

按最后 usage 快照的已知 token，模型最大的是 `gpt-6-astra` 1,831,994,940（59.99%）；native 模型中 DeepSeek V4.1 Flash 736,319,750（24.11%）大于 Qwen 3.8 Flash 479,401,500（15.70%）。provider 最大为 `bailian_token_plan` 1,215,721,250（39.81%），其次 Krill 1,076,396,701（35.25%）和 OpenAI Codex subscription 745,607,062（24.42%）。这仍是 usage 归属而非账单：34,633 accounting units 的 paid-account identity 未报告，不能由 token 排名推断现金成本。

## 386 个注册作业：终态、短作业与重复错误

`control/jobs.json` 有 386 条，且每条有 `submitted_at` 与 `ended_at`：290 `SUCCEEDED`、92 `FAILED`、4 `STOPPED`，无 active。这里的 `ended_at - submitted_at` 是调度生命周期上界，**不是已观测 GPU 运行时间**。

为使“短片/短作业”可复算，按该上界定义：小于等于 60 秒 52 条（35 failed、17 succeeded）；小于等于 120 秒 89 条（49 failed、40 succeeded）；小于等于 300 秒 148 条（69 failed、77 succeeded、2 stopped）；小于等于 600 秒 202 条（78 failed、121 succeeded、3 stopped）。因此大量作业在很短时间终态，不能把“提交过 386 次”说成“386 次长任务/有效试验”。

换算成注册作业占比，≤60/120/300/600 秒分别为 **13.47% / 23.06% / 38.34% / 52.33%**；在 92 条失败中，相应占 **38.04% / 53.26% / 75.00% / 84.78%**。这些是 lifecycle 上界的短作业比例，而非 GPU 使用率或视频长度。

显式 `failure_class` 只存在于 35 条记录；92 个失败中有 60 个没有该字段，故不能把无字段失败强行聚成同一根因。能由注册表直接证实的重复失败类只有五类、每类各 2 次：

1. `predispatch_native_cli_passthrough_argument_order`：52907/52908；
2. `bounded_initial_simulation_app_update_timeout`：52927/52928；
3. `bounded_replicator_render_step_timeout`：52947/52948；
4. `predispatch_jail_composition_preparation_failed`：52955/52956；
5. `predispatch_native_memory_describe_transport_failure`：52984/52985。

另有更严重的试验层重复：g007 的 8/9 已结束试验均为 `integrity_failure`，只剩 1 个有效 timeout；其对应 8 个 lane 作业（54289、54294--54300）却被调度器标为 `SUCCEEDED`。这是“重复带错运行”的确证：调度成功被错误地当作试验成功/有效会掩盖 8 个无效结果；但由于空日志和被丢弃的 verifier 信息，不能再声称这 8 个是同一个已识别技术错误。

可量化但必须保守的“重复成本”只有两类。五对有相同显式 `failure_class` 的第二次尝试（52908、52928、52948、52956、52985）累计 scheduler lifecycle 上界为 **0.586637 GPUh**；其中四条有 `scheduled_running_gpu_hours`，合计 **0.493770 GPUh**，52908 没有该运行时证据。因此前者不是实际消耗，后者也只覆盖四条，均不能外推为所有重试浪费。g007 八个 lane 的 lifecycle 上界合计 **1.596506 GPUh**，但并不能精确分摊到八个 invalid trial，且不等于实际 GPUh。除此之外，注册表缺少足够的硬件/运行时证据，不能可靠量化“总重试浪费”。

## 前十阻塞、最早可观察节点与证据

| # | 阻塞（影响） | 最早应观察/阻断的位置 | 审计证据 |
|---:|---|---|---|
| 1 | g007 post-actor verifier 8 条无效，根因不可恢复；直接破坏最终比较 | 每一 trial 的 post-actor verifier 应先保存 exit/signal/timeout、单调耗时、受限私有 stderr 和前后 seal，再判 invalid | `control/final-artifact/audit-20260920T143415Z/postactor-differences.json` |
| 2 | g007 只有 1/152 valid；没有完整 arm 或 pair | dispatch 前强制检查“有效 pair 计数”，不把 completed lane 当 completed comparison | `.../benchmark-g007-43abfbf5fd2e/collection-0b7e907358220a28.json` |
| 3 | 48 个 G1 条目缺冻结的任务接受区/评估器；不是可计分试验 | scene/task authoring 时冻结并实测 acceptance region 和 evaluator，而非在执行后补文案 | `control/blocker-closeout/ledger.json`、`closure.md` |
| 4 | G1 InternScenes renderer 两次均 0 RGB，且 `app.update()` 卡住 | 第一次真实相机首帧、RGB 非空/有限值检查；失败即定位 renderer/asset path，不启动正式任务 | `control/maintenance/g1-render-20260918T105532Z/result.json` |
| 5 | 观察组件已修复 API mismatch，但完整 mission 后仍 timeout，最后 release 未纳入终审 | 先将 observation/lifecycle/semantic acceptance 作为独立 gate；任务结果需要结束后 release join | `control/maintenance/g1-observation-20260918T105532Z/result-recovery.json` |
| 6 | 早期 G1 native bootstrap 的 PATH、EULA、SCP、pnpm/no-TTY 等入场错误 | job freeze 前的 worker preflight：解释器、EULA、交付哈希、不可重装依赖 | `reports/g1-admission.json`、`control/jobs.json`（52499/52500/52502/52504） |
| 7 | Native memory/descriptor transport 在两模型/两条作业上重复失败 | jailed session pre-prompt `describe`/socket 真实握手，按模型各一次验证后才进入任务 | `control/jobs.json`（52984/52985），`control/maintenance/g1-unblock-20260918T104703Z/result.json` |
| 8 | 多轮组件成功被误投射成导航成功；A60/回忆结果与路线完成混淆 | 每次 report 写 `component/DEV/selection/held-out` 字段，并要求 `success/SPL` 的正式 evaluator 证据 | `control/research-knowledge.json`、`reports/final-report.md` |
| 9 | 研究调度被运维事件挤占，有限窗口内未及时转向可区分的科学假设 | review 进入队列时保留 `task_kind` 与前轮科学 handoff，并拒绝被无关 operations 覆盖 | `reports/evolution-diagnosis-20260920/why-review-missed.md` |
| 10 | 费用、GPU 运行和账户归属可观测性不足，易使累计快照重计 | 每次快照 bind 一个 ID；分开“当前账户参考”“已知 usage”“reservation”和“实际账单” | `control/final-artifact/report-20260920T163100Z/usage-snapshot.json`、`expenses-snapshot.json` |

## “宣布修复后又失败”的节点：审计判定

应区分“组件修复后出现另一层失败”与“同一 bug 被错误宣布根治”。证据支持以下三个需要改写沟通边界的节点：

1. **A60/健康输入或 pre-actor 验证不等于 post-actor 全流程修复。** 54347 对相同部署源的 10 秒 pre-actor 检查在 3.875 秒通过；随后 g007 仍有 8 条 post-actor `integrity_failure`。最终审计实际上已经把 54347 标为 scoped，而非资格证明；任何将它宣称为“完整恢复”的历史表达都是过度外推。应声明为“pre-actor pass，post-actor 未测得”。
2. **G1 observation API 修复不等于任务闭环修复。** 53098 已验证真实 RGB/instance-mask；后续 53195 仍在 180 秒任务 timeout 且最终审计早于最后 Core release。原恢复报告没有把它标成成功，但如果摘要只写“observation repaired”而省略这一层，就会制造错误的已修复印象。
3. **G1 memory descriptor 修复不等于导航成功。** 53084 修正描述服务后的 pre-prompt memory-tools 可用；后续 53212 是 native timeout，53217 仅是 settled，语义 success 均为 null，且不替代正式 G1-48。把“memory recovery”缩写成“G1 navigation fixed”会是错误宣布。

相反，InternScenes render 的两次试验明确保留 `TEMPORARILY_UNAVAILABLE`，并未发现其被正式宣布修复；不能把第二次失败诬为“修复后回归”。g007 的精确 failure cause 也是 UNKNOWN，不能给八次无效强安一个相同的已修复/复发根因。

## 建议的下一轮最小准入顺序

不建议以更多相同 GPU 重试来弥补这些证据缺口。若未来另行授权，应依次完成：

1. source-bound post-actor 记录与可读但受限的失败捕获；
2. 一个可复核的完整 control/candidate 同条件配对，而非 `SUCCEEDED` lane；
3. G1 的冻结任务合同、可执行 evaluator、首帧与 release 端到端证据；
4. 新快照只发布 delta 或明确“替代 snapshot_id”，绝不累计历史 subtotal。

## 主要证据索引

- `reports/final-report.md` 与 `reports/final-facts.json`：最终结论、g007、预算和资源口径。
- `control/benchmark-checkpoints/benchmark-g007-43abfbf5fd2e/{decision.json,collection-0b7e907358220a28.json}`：152 行清单与唯一有效结果。
- `control/blocker-closeout/{ledger.json,closure.md}`：228 / closed50 / G1-48 的关系。
- `control/jobs.json`：386 条作业终态、失败类与时戳。
- `control/final-artifact/report-20260920T163100Z/{usage-snapshot.json,expenses-snapshot.json}`：最后一次绑定快照。
- `control/final-artifact/acceptance-20260920T144559Z/{usage-public-snapshot.json,expenses-public-snapshot.json}`：较早 acceptance 快照，仅用于差分核对。
- `control/research-knowledge.json`：两个有限比较及其边界。
