# 72 小时外层 Codex harness 复盘

审计时间：2026-09-21。运行目录记作 **R**：`/home/user/develop/ClawSpineVLN72h/navigation-20260917T183002Z`。本报告只读检查源码、配置、systemd、完成回执和公开汇总；没有启动 GPU、调用被测模型、重启服务或改写试验。这里的 harness 指外层 Codex 编排，不把它与被测的 native DSH + ClawSpine 混为一谈。

## 判断

这一轮主要没有完成的是**稳定执行后的完整比较**。终局报告仍是 inconclusive：g007 的 152 个计划行只有 1 valid、8 invalid、111 unrun、32 unavailable；唯一有效行是 Qwen control timeout，success/SPL 均为 0。386 个注册 job 全部终态不能证明实验完成。不能据此断言导航算法没有潜力，也不能把“工程回执通过”当作获得了导航提升。

外层系统确实过于繁琐。它在试验进行中逐步叠加了主 review、分支 continuation、运维 incident、research cycle、benchmark checkpoint、独立 oversight、收尾 timer 七类控制机制。多数机制本身有合理目的，但共同控制“下一步何时做、谁做、能不能继续”，缺少单一任务状态和统一恢复语义。结果是：很多时间在修编排器、补回执、重新证明部署身份、解释旧 blocker，同时真正可比较的 native 批次迟迟没有成为固定主路径。

**不是每次复核都无效，也不是 43 小时都在空转。** 例如 A60 输入链路修复确实获得了真实端到端证据；A61–A70 有原生执行。但大量成本投向了让下一次执行能够开始，而没有转化为足够多的有效、可比较任务。

终局证据：[final-report.md](/home/user/develop/ClawSpineVLN72h/navigation-20260917T183002Z/reports/final-report.md)；运行内权威路径 `R/reports/final-report.json`、`R/control/benchmark-checkpoints/benchmark-g007-43abfbf5fd2e/decision.json`。本链接指向开发机原始只读证据；归档迁移应增加仓内证据索引。

## 1. 实际规模与费用行为

下列数字由本次只读脚本从当前文件统计，范围明确，不等同于所有 Codex 客户端/桌面会话的全量账单。

| 项目 | 实测 | 含义与边界 |
|---|---:|---|
| `control/` 顶层 Python | 30 文件、6,399 行 | 不含 Habitat/G1 子目录、dashboard、依赖和测试 |
| 顶层 JSON / lock | 68 / 18 | 配置、状态、队列、投影相互分散 |
| `control/tests/test_*.py` | 30 文件 | 很多验证是本地状态/回执测试，不能替代真实部署 smoke |
| `control/reviews` 子目录 | 282 | 169 `review-*`，56 `oversight-*`，其余为维护/派生记录 |
| 主 supervisor 完成回执 | 169 | completed 154、failed 14、interrupted 1 |
| 主 review 模型 | Astra 168、Terra 1、Sol 0 | 统计不包含独立 maintenance/oversight 全量；路由表存在不代表实际节省 |
| 已记录 effort | high 96、medium 37、ultra 26、xhigh 8 | 2 个完成记录未含 effort；早期用户要求 ultra，不能用后期策略倒扣早期执行 |
| 主 review 执行时长之和 | 43.675 小时 | 从 started/ended 差值加总，是 CLI 墙钟，不是 GPU 时间/全部模型推理时间 |
| 主 evolution SID review 数 | 135 | 几乎所有工程、研究和恢复共享一个长期上下文 |
| 主 evolution SID累计输入 / 缓存输入 / 输出 | 538.850M / 464.662M / 2.186M | 取该 SID 最大累计 checkpoint，不能再把各轮累计值求和计费；缓存是输入子集 |
| 主 review 触发 | scheduled 60；Operations 42 | 其余手动/其他分派；这些轮有的做了实际工作，不能全部算空耗 |
| 独立 oversight | 32 定时巡检轮；56 个记录目录 | 用户消息/派单回执也可启动额外 turn |
| oversight 累计输入 / 缓存 / 输出 | 95.291M / 77.161M / 0.194M | 单独 SID，不能误计为主 SID 或额外叠加缓存 |
| oversight 消息 | 49 scheduled、9 dashboard 用户消息 | 32 巡检外另有回执追踪；用户显式对话不能算无意义轮询 |
| Habitat `durable_supervisor.py` | 57 份副本、9 种 SHA256 | 不是 57 个不同能力；适合归并代码和内容寻址历史 |
| 运维 incidents | 64 | 30 resolved、10 closed、23 unknown、1 investigating |
| 通用 `review-blocker:*` | 26 | 由自然语言 blocker 散列自动产生；构成大量不稳定元状态 |

读取范围：`R/control/reviews/*/completion.json`、`R/control/supervisor-events.jsonl`、`R/control/oversight/state.json`、`R/control/operations-incidents.json`。review 总时长不包含独立 oversight、维护子任务或前台会话；不能把这些局部数当成整个项目总消耗。

当前 prompt/文档体积也反驳了“短交接”的实现效果：`HANDOFF.md` 65,853 字符，`steering.md` 59,570 字符，operations policy 12,244 字符，context policy 5,019 字符。每轮被要求读取的 HANDOFF + operations + context 合计 86,703 bytes；最终一轮的 `prompt.txt` 10,220 bytes，名为 compact 的 `input-snapshot.json` 26,777 bytes。存在 180k 原生压缩阈值不等于每次任务上下文都很短。

证据：`control/supervisor.py:312–331` 的共同长 prompt；`:318` 强制读 HANDOFF/steering，`:321` 每轮读两份 policy；`control/context-budget-policy.md` 的保持原 SID 规则；`control/oversight/config.json` 的 500k 压缩阈值。

## 2. 当前结构

```mermaid
flowchart TD
    U[用户 / 前台 Codex] --> M[手动 review-request]
    U --> D[Dashboard 对话]
    D --> O[独立 Oversight\nAstra xhigh / 30min / 500k]
    O --> OQ[oversight actions 队列]
    OQ --> S
    M --> S[主 supervisor.py\n单一阶段 SID / 最多45min每轮]

    T[systemd watchdog 每60秒] --> K[tick allow_review=false\n硬时限 / GPU预算]
    K --> C[continuation: 分支owner/回执]
    K --> I[operations: incidents/自动唤醒]
    K --> B[benchmark: integration/evaluation/decision]
    K --> R[research: review/implementation/recovery]
    S --> C
    S --> I
    S --> B
    S --> R
    C --> AQ[automatic-review 队列]
    I --> AQ
    AQ --> S
    B --> S
    R --> S

    S --> CLI[Codex CLI Krill\n工程Astra / 统计Terra / 协调Sol]
    CLI --> H[prepare_future_pair / 专用aN脚本\nsource overlay / hash回执 / NAS发布]
    H --> J[md-ak2.3.0 多个独立job]
    J --> W[worker + durable supervisor\n私有jail / native DSH / renderer / memory]
    W --> E[原生轨迹 / 传感器 / evaluator / 释放回执]
    E --> P[多种collector和JSON投影]
    P --> C
    P --> I
    P --> B
    P --> R
    P --> V[Dashboard / progress / Feishu]
    P --> O
```

真实优先级在 `supervisor.py:519–566`：手动请求 → benchmark → oversight → research → automatic operations → scheduled checkpoint。`benchmark_dispatch` 或 `research_dispatch` 返回“blocked对象”也会直接 return；这个实现容易让某个最高优先级的阻塞遮住其他已准备好的自动工作。用户反复要求“独立任务并行继续”，而执行器主分派仍是单一串行队列，只有已经显式派出的 worker/分支能并行。

watchdog 并非纯预算守护：`watchdog.py` 调用 `supervisor.tick(allow_review=False)`，后者还运行 continuation、operations、live_plan、benchmark/research projection。两个服务共享同一组投影写入，虽然局部文件有锁，但“观察事实”和“推进任务状态”边界不清晰。

## 3. 主要设计问题，按影响排序

### 3.1 验收对象从完整 native 路径漂移到了局部回执

A60 验证的是受限部署条件下的 DEV 输入链路；接受范围包括单 GPU 单活 renderer、同状态有限恢复、实际双模型 compaction/工具/STOP。后续完整 benchmark 还要将它接到 scored batch 入口。这个差异直到最后一天才进入主编排器的强制队列。

`benchmark-cycle-config.json` 的 `enabled/cadence_anchor_at` 是 2026-09-20 08:49 UTC；距原截止只有约 9 小时 41 分。它自己同时写明：G1 16 selection 行没有 authored frozen identity、默认 DEV preparation 不能冒充 selection、完整 holdout 预计 17.68 小时。这意味着当“完整比较”变成强制义务时，完整研究目标在剩余时间内已经不可行。

后续 g002–g007 连续暴露 assigned GPU、外层 transport import、setup I/O、private service startup、dataset registry、post-actor verifier 遥测丢失。这些不是 DSH 应通过提示词进化解决的问题，是外层部署路径不一致和冷启动检查没有覆盖真实生命周期。

改法：同一 executor 同时支持 smoke、DEV、selection、holdout，只改冻结的任务清单/候选/评价模式，不能四个入口分别拼装运行环境。每个基础版本只允许用真实入口完成一次 `准备→启动→观测→模型→工具→动作→后验验证→释放`；随后按组件变化做差分检查。不能拿 direct Habitat 或 pre-actor 检查去替代 post-actor native 路径。

### 3.2 多重 continuation 规则制造了实际死锁

已经发生、不是推测：`docs/self-evolution/research-cycle.md` 的 “Completed outcomes continue the ongoing run” 明确记录旧 closed-cycle guard 要求新的外部 qualified cohort，而下一 cohort 只能在调度恢复后产生，形成循环依赖。后来加 `continue_from_completed_outcomes` 修复。

同一系统还有多个“继续资格”：分支 `continuation.json` 的 freshness/ownership、`continuation-dispositions`、research recovery 的不同源码 hash/先前资源/原 envelope、benchmark integration 的 dependency artifact/previous completion hash/新 fingerprint。`benchmark_cycle.py:495–560` 为一次工程续做检查大量跨文件条件；失败多数静默 return。`finish():619` 在没有显式 bound transition 时将任务设成 `OWNER_RETURNED_WITHOUT_BOUND_TRANSITION`。

这些条件避免覆盖失败历史的初衷正确，但**尚未完成的工程任务**被等同于**缺乏新的科学试验授权**。用户多次说“继续直到跑通”，系统却需要人为补 recovery request 才继续下一小段。这是编排设计缺陷，不是用户授权不足。

改法：一个任务含多个 attempt。bootstrap/transport/packaging 失败保留 attempt，任务在既定恢复预算内仍为 READY_REPAIR；无须再造 research cycle。模型 no-gain 才结束该候选假设；外部依赖才进入 WAITING_EXTERNAL。一个失败不能自动结束整个工作流。

### 3.3 运维 incident 由 prose 生成，旧事件变成新的付费入口

`operations_recovery.py:196` 对最终 JSON 的自由文本 `blocker` 取 hash，生成通用 `review-blocker:*`；`:227` UNKNOWN 自动排 owner-audit。相同原因换一种表述就成为新 incident。64 个 incidents 中有 26 个这种泛化 blocker，最终还有 23 UNKNOWN。最终“研究结果未证实/尚有报表工作”也可以变成 blocker，而不一定是运行故障。

记录还显示：A36 sparse first observation 的 bounded-diagnosis 触发主 review 7 次，A47 repeat frame 触发 3 次。A60 已于 13:23 UTC 宣布修复后，仍有 10 轮由 Operations 触发。必须公平说明：这些轮也实际完成了 A61–A70，不能全算重复诊断；但唤醒的因果标签已经脱离真正任务，严重增加理解和调度复杂度。

改法：incident 只能来自机器失败事件，或显式 `incident_upsert`，主键为 component + cause_code + affected_version，不能散列整段自然语言。缺字段是同一任务的 telemetry_gap，最多一次补采样动作；不能再产生递归 owner-audit。恢复事件直接解锁依赖，只有仍需判断的失败才唤醒模型。

### 3.4 上层监控越多，责任并未越清晰

独立 oversight 再读主 review、research、成本、incidents，并通过另一个队列派发主 CLI，随后自己再次查派单结果。它有价值：补上了整体方向感和网页对话；但同时相当于“模型监督模型监督脚本/worker”，与原本确定性监控、按事件调用模型的目标相冲突。

`oversight/config.json` 固定 Astra xhigh、1800 秒巡检、500000 token 原生压缩。执行记录含 32 自动巡检轮、49 scheduled 消息、95.485M 总 tokens。原用户对代码/研究用 Astra 的要求可以保留，但无新信息的进度跟踪不应持续使用 xhigh。

截至本次审计，oversight systemd 仍 active/running，但 `state.json` idle、turn_id=null；最后完成 2026-09-20 18:03:31 UTC，未观察到截止后的新付费 turn。定时巡检分支有 deadline guard。**潜在漏洞**：`:392–395` 已完成 action 回执分支位于 deadline guard 外；未来出现一个尚未 seen 的 action 终态，理论仍能调用模型。不能声称它当前已产生超期费用；应在迁移时将所有付费入口统一置于预算/截止判断之后。

### 3.5 路由表很好，但任务切分使小模型几乎没有工作

主 supervisor 的 169 条 completion 中 168 次 Astra、1 次 Terra、0 次 Sol。`model_routing.kind` 对缺失/未知/mixed 都回 development；`next_kind` 由同一个长期 Astra 的输出决定。协调经常混着“顺便修一处/核对判据”，于是天然升级到 Astra。

不是简单把同一大 prompt 改成 Sol 就能省钱。应把采集、费用、状态呈现变成确定性作业；确需自然语言协调的短任务才 Sol；统计解释才 Terra；有明确 code diff/故障实验/假设决策才 Astra。硬性预算放 dispatcher，不能只在 prompt 说“省 token”。

### 3.6 长 session 保留了上下文，也保留了过时限制与噪声

本轮用户明确选了按阶段保持 session，保持原 SID 是当时的授权选择，不能指责为违约。但按“evolution”一个大阶段覆盖 135 次 review，使不同故障、历史恢复和研究假设共享上下文。HANDOFF 变成 65k 字符的历史汇编，新的 reader 必须判断“superseded / closed / current”，与后来堆积的限制相互作用。

这解释了“同样问题一直出现”和“反复强调继续”的一部分，但不能单凭累计输入量证明模型没有压缩。代码设置了 180k 触发，oversight 是 500k；真实输入费用应从去重 request/累计 delta 算，不能重复累加 session 快照。

改法：保留原 session 档案与 replay 能力；下一轮以**工作项**而非整个实验阶段为 session 边界。每个复杂问题可在一个 SID 连续施工，完成即写 1–2 页结果/负知识；新任务读源事实和短包。重开任务明确继承 parent_task/decision/source，不重抄所有对话。若用户仍要求单 SID，则至少只提供 delta 任务包，彻底停止将历史 HANDOFF 当强制全文。

### 3.7 模板靠字符串改源码，部署缺陷随版本复制

`prepare_future_pair.py:59–90` 复制 A61 脚本再多次 `.replace(...)`：替换 cohort 名、model 数组、hypothesis 段、imports、env 注入、submission 削减等。它还用 `.index()` 切出源码片段。这个机制不是稳定参数化接口，任一模板文本微改就可能遗漏补丁、改变控制流或使 hash 失配。57 份 durable supervisor 仅 9 种内容说明大量复制本可共享。

同类错误已在日志出现：collector pin mismatch、source root changed、replay namespace assumption、local contract remote path、PYTHONPATH omitted、socket path too long、shell command split。每次新 aN 都重新拼路径/打包，意味着“上一轮基础设施已通过”不能自然复用到下一轮。

改法：所有可变条件只写 JobSpec JSON；一个版本化 runner 读取。只复制小型 immutable manifest，不复制可执行 Python 再文本替换。共享只读 runtime/assets，私有 state/cache/socket 用短 UUID 路径。目录长度、imports、device映射、env、permissions、registry 在同一部署 smoke 验证。

### 3.8 追求完整证明，却丢失最关键错误

大量 receipt/hash 验证并没有防止 final g007 的 8 个 invalid 丢失 post-actor verifier exception/returncode/timing。终局只能确认 `POSTVERIFY_TELEMETRY_DISCARDED`，pre-actor 3.875 秒通过无法复现 post-actor 状态。这是比“少一个回执 hash”更重要的可观测性缺口。

类似地 A61 durable collector 的 `except Exception` 只保留 exception type 和 EXPORT_FAILED/TIMEOUT，原 stderr/returncode 信息可能被折叠。正确做法不是删除真实性检查，而是保留所有关键失败的首因、阶段、退出码、耗时和有限尾部，并让失败成为一种完整有效的数据类型。

### 3.9 收尾不幂等，日志与预算含义混淆

`supervisor-events.jsonl` 1,201 个事件中，829 个是 `budget_stop`。独立 watchdog 每分钟继续调用 tick，截止后每次重写 finished_at/stop report 并发相同事件。它没有模型费用，但违反“只保留有效进化日志”的目标，且让“第一次实际停止”很难直接读取。

终局资源账本同时有 watchdog 62.56 GPUh、conservative jobs 100.63 GPUh、research holds 7.72、benchmark holds 192；一些 hold 与实际使用重叠。保守上界用于防超支合理，但长期不结算释放会把“可花的预算”变成一系列陈旧保留，调度表和费用页都难解释。最终报告已诚实区分，后续系统应从数据模型层面分开 requested/reserved/allocated/measured/settled。

## 4. Block 分类与防复发

| 类别 | 本轮证据 | 责任 | 下一轮处理 |
|---|---|---|---|
| 外部依赖 | 上海 developer NAS metadata stall；quota | 编排器先廉价区分、必要时 infra/account owner | 明确 scope；同站 worker NAS 备用路径；只阻塞依赖任务；首页警告写清需谁做什么 |
| 部署/打包 | socket 在 NAS不支持、路径太长、mknod、PYTHONPATH、shell拆分、source root/pin | Astra repair + reusable executor | 一次 worker契约smoke；短本地socket；参数化JobSpec；CPU可测先测 |
| 传感器 | RGB黑图/条纹/重复；同GPU renderer 并发 | renderer adapter | 首帧和运动后帧验证；单活renderer lease；同状态有限重建；保留首个失败样本 |
| native/API | memory工具缺失、JPEG被collector拒绝、小crop低于provider下限、30s tool timeout、compaction服务scope | native adapter / provider wrapper | 原生任务入口检查能力与图像字节到provider的一致性；实际compaction后再调用工具 |
| 编排器自锁 | closed-cycle没有后续producer；integration缺bound transition；needs_attention无施工owner | controller | task/attempt分离；允许预算内工程续修；block必须有生产者或外部依赖；活锁/死锁测试 |
| 历史重入 | 旧incident诊断再次唤醒、closure/ownership对不上 | controller投影 | stable cause ID；完成事件恰好一次消费；无变化不付费；旧尝试只归档 |
| 模型能力/no-gain | matched pair 0/0；memory单个guided任务改善未泛化 | Astra科学判断，DSH执行 | 先看首个行为偏离与反馈可用性；更有区分度的小对照；no-gain正常完成，不是infra block |
| 不可行/未准备suite | 48原G1未形成正式任务链；后期G1 selection无frozen identity | benchmark author | available/unavailable单独列表，固定分母；不让不可用suite堵住可用suite；任务设计完成前不许承诺完整进度 |
| 证据丢失 | g007 postverify telemetry discarded | executor/collector | 错误必须结构化且落盘；缺证据保留invalid，下一版本修logger；不无限重试试图修复历史事实 |

恢复预算示例（是建议，不是宣称已实施）：同 cause 最多 2 次便宜重试；一个有具体区分性预测的诊断；仍无进展则 scope-local unavailable/needs_external。已验证的新源码可用同一 repair task 的新 attempt 继续，不要求用户重新批准每次内部重试；新的科学假设另开 task。恢复不能修改已经 admitted 的 trial。

## 5. 建议的简化架构

目标是**一个 controller、一个任务表、一个可复用 worker、一套事实投影**。不保留第二个自动付费 oversight loop；Dashboard 聊天作为 controller 的人工指令入口。

```mermaid
flowchart LR
    U[用户 / Dashboard对话] --> Q[单一任务队列 + SQLite事务]
    EV[worker状态/异常/批次结果] --> Q
    C[controller\n确定性事件驱动 / lease / retry / budget] <--> Q
    C -->|明确代码/故障任务| A[Astra high\n有边界的工作项session]
    C -->|新假设/候选选择| S[Astra high或xhigh\n仅新证据触发]
    C -->|文字协调/统计解释| L[Sol medium / Terra high\n可选一次性短任务]
    A --> F[版本化runtime + JobSpec]
    S --> F
    F --> W[常驻或长批次worker pool\n每GPU单活renderer]
    W --> N[native DSH + ClawSpine\n固定Qwen或DeepSeek]
    N --> EV
    Q --> P[确定性metrics/cost/media投影]
    P --> D[Dashboard / 四小时Feishu / 报告]
    G[独立最小watchdog\n仅硬停止] --> W
    G --> C
```

```mermaid
stateDiagram-v2
    [*] --> READY
    READY --> RUNNING: 取得lease且预算足够
    RUNNING --> DONE: 产物及终态提交
    RUNNING --> READY_REPAIR: 可恢复基础设施失败
    READY_REPAIR --> RUNNING: 有界新attempt
    RUNNING --> WAITING_EXTERNAL: 已确认外部依赖
    WAITING_EXTERNAL --> READY: 依赖恢复事件
    READY_REPAIR --> UNAVAILABLE: 本轮恢复预算用尽
    RUNNING --> FAILED: 模型/任务失败的完整结果
    DONE --> [*]
    FAILED --> [*]
    UNAVAILABLE --> [*]
```

任务表最少字段：task_id、kind、scope、dependencies、state、owner/lease_until、attempt_count、max_attempts、next_action、source_ref、result_ref、预算。attempt 单独记录 version、job/session ID、机器失败码、开始/结束、首错、耗时、模型usage和释放状态。配置与状态分离，所有状态转换在事务中进行；报告只读投影，不能反向成为控制输入。

候选表最少字段：parent、proposal、源码/提示词hash、适用model/suite、DEV结果、selection结果、retention状态。`done` 表示工作项完成，不表示 candidate improved；`failed/no_gain/inconclusive` 都是可用于后续研究的正常结果。进化谱系只画真实代码/提示词候选关系，不画所有维护review。

### 分派和预算

| 工作 | 默认执行者 | 唤醒条件 | 不做什么 |
|---|---|---|---|
| job状态、超时、采集、计算费用/指标、报告同步 | 脚本 | 状态事件或廉价定时器 | 不调用LLM |
| 用户进度解释、摘要 | Sol medium | 用户请求/有意义阶段变化 | 不修改代码，不无限复述旧状态 |
| 统计与费用口径解释 | Terra high | 已有数据且需解释 | 不负责工程诊断/候选晋级 |
| 跨组件故障、导航模块/提示词实施 | Astra high | 明确任务、错误和完成判据 | 不兼带日常轮询 |
| 新proposal、复杂机制选择 | Astra high，必要时xhigh | 新合格批次或新因果证据 | 不要求每30分钟想一个新proposal |
| robot actor | 每instance固定Qwen/DeepSeek | 原生任务 | 不由外层GPT代答/代导航 |

给每个 LLM task 设工作预算及续做条件，controller 统计 uncached/cached/output，而不是只限制 wall time。建议初始短包上限 8k–12k 字符、当前 HANDOFF 不超过 8k 字符；更长材料以有意义路径索引按需读。阈值是下一轮需测的工程配置，不是模型能力定律。费用预算耗尽时停止新任务，同时完成资源释放，不丢运行中的证据。

### 批次策略

1. release 级契约smoke先过真实生产入口；模型的同一工具表/图像输入/compaction/终态必须可用。
2. 准备与传输在占GPU前完成；一个不可变runtime每节点准备一次。
3. 每GPU一个worker，顺序吃多个episode；worker复用只读依赖和已加载assets，episode重置session/state/memory/cache，保持试验独立。
4. 第一条首帧/原生/后验/释放 smoke成功后，再开放其余lane；失败只熔断该runtime/site，不停止其他健康suite。
5. DEV用有区分力的短对照；固定selection在时间表第一天就实际跑一小批验证集成路径，随后扩充。完整holdout所需时间倒推最后实验启动时间，不能在最后10小时才发现需要17.68小时。

## 6. 可删、可合并和必须保留

这里“删”指从**活跃执行路径**移除；失败历史先归档，不销毁原始证据。

| 当前部分 | 处置 | 原因 |
|---|---|---|
| `oversight_agent.py` 自动巡检+自动回执LLM | 移出默认运行；保留用户聊天适配 | 与controller/research重复，固定xhigh高成本 |
| `continuation.py` / `operations_recovery.py` / `research_cycle.py` / `benchmark_cycle.py` 各自队列 | 合并为一个task状态机 | 多个不同“blocked/closed/next”语义制造死锁 |
| 自由文本hash `review-blocker` | 删除 | 生成噪声incident和付费审计回声 |
| 所有“确认已恢复”的单独付费review | 脚本解锁依赖，按需人工解释 | 检验具体回执可以确定性完成 |
| `prepare_future_pair.py` 源码replace机制 | 参数化统一runner替代 | 模板文本耦合，容易反复丢修复 |
| aN下重复worker/collector/supervisor | 活跃版本归并；历史按hash归档 | 57 durable副本仅9内容 |
| HANDOFF/steering的全历史注入 | 当前8k以内摘要 + 不可变历史索引 | 保留事实同时减少旧规则干扰 |
| 多份实时计划/状态说明 | 一个run plan/state投影 | 文档不再成为并行真相源 |
| 幂等预算guard之外的watchdog投影逻辑 | 移到controller | watchdog只负责停止，不承担编排 |
| 截止后的逐分钟budget_stop | 改为一次closeout及必要重试 | 829条重复事件没有新增信息 |
| 所有单次历史pin/patch修复脚本 | 归档，退出日常import/入口 | 不成为永久运行API |
| native trace、模型usage、RGBD有效性、释放、frozen条件 | 保留并统一schema | 是实验可信度的必要证据 |
| bounded same-state sensor recovery / exclusive renderer | 保留 | 已实际验收，不能为“简化”删除 |
| 首错完整结构、deadline、独立STOP | 保留并补强 | 是下一轮避免无效运行的底线 |
| 严格保留invalid/unrun/unavailable和无收益结果 | 保留 | 不能通过删分母制造涨分 |

## 7. 回主干的完整边界与迁移顺序

本段保留审计时的迁移建议；实际完成范围、最终路径与测试见本目录总报告及归档README。

### 7.1 不可只复制 `src/ClawSpine/playground`

当前有效默认的链路为：

```mermaid
flowchart TD
    P[default-runtime.json] --> D[default-deployment-v2/package + recipe]
    D --> A[A60 control-source-overlay.tgz\n74个源文件 / 491124 bytes]
    D --> M[private native-tree-input.json\n仅source/dependency hash映射]
    D --> T[A61 preparation_templates\n19个脚本/manifest/archive绑定]
    A --> E[71个navigation文件\n3个jail/setup文件]
    T --> F[prepare_future_pair.py\nfuture_runtime.py\nprospective_runtime.py]
    F --> X[后续A6x/A7x候选overlay\n不得直接覆盖accepted parent]
```

默认 parent SHA：`d0166e5d0f77390f1715de13c7f267a7e56c418418a1410bcab356ae5bc2d024`。`control-source-overlay.tgz`只有74个源码文件，不是全体29k依赖；native-tree manifest覆盖更大基础树。overlay包含 `input_recovery.py`、`renderer_lease.py`、`backend.py`、`native-integrated.mjs`、`plugin.mjs`、generation settings、tests等，以及 `build_jail.py`、`jail_guard.py`、`setup_instance.py`。后者不位于正常 playground 树，容易迁移遗漏。

`default-deployment-v2/package.json` 的19个 preparation bindings来自 `endpoint-confirmation-a61/`，包括 prepare/build_jobs/worker/durable_supervisor/publish/submit/check_budget/collect/job_status/preflight，以及collector package/composition/export/startup/source archive、memory tree/base/delivery check、pool binding。必须递归记录这些引用，不能只复制三个入口Python。其 absolute run/private 路径不能直接成为主干的运行要求。

### 7.2 归仓分层

| 内容 | 建议主干位置 | 要求 |
|---|---|---|
| 可维护outer库/统一runner | `tools/self_evolution/` | 配置化 `--run-root`，不要绑定本次时间戳、SID、绝对主机路径；明确这是新架构施工目标 |
| 本轮outer完整源码 | `tools/self_evolution/legacy/navigation_20260917/` | 收齐30顶层py、5 schemas、30 tests及被引用源；标成历史，不设默认autostart |
| Habitat/G1实际运行源码 | `playground/benchmark/navigation/` 的模块，外加版本snapshot | 逐文件diff后选择可复用修复；不能“最新aN即胜者”或让A60被失败候选覆盖 |
| A60与后续候选源快照 | `docs/retrospectives/.../source-archive/` 的manifest + 内容寻址source目录，或专门 `archive/` | original_path→SHA→stored_path映射，重复文件只保留一份；源文件可审计 |
| 大依赖/模型/数据集/video/原始trace | 外部artifact store +仓内manifest | 不进Git；不复制凭据、private任务/holdout答案、第三方node_modules |
| 当前规则和复用指南 | `docs/self-evolution/` | 一份准则；本轮路径/限制放复盘附录，不把临时状态当默认 |
| 模型与费用口径 | 现有费用文档 +schema | 保留官方等效/套餐/实付与unknown的区别 |
| systemd | `tools/self_evolution/deploy/` 模板 | RUN_ROOT参数化；任何模型调用统一预算/截止；不安装就自启 |

临时代码“全部回来”应指**源代码可追溯且未遗失**，不是将数百套试验目录全部变成产品入口。source归档应以文件内容hash去重、保留所有原路径/版本关系；当前真实默认还需明确一条canonical实现。失败候选可以归档和借鉴，不能自动晋级。

### 7.3 四步迁移

1. **冻结归档**：保持原run只读，统计文件/哈希；源码与依赖/数据/凭据分离；保留A60及后续实验source与receipt关联。先防丢，再简化。
2. **抽取可复用组件**：原生输入修复、资源释放、结构化首错、模型路由、usage、metrics、dashboard作为可测试模块。source/root路径改依赖注入；历史回执保持原hash，不批量改写历史文件来适配新位置。
3. **统一controller/runner**：用一个任务表接入现有worker；移除多队列和源码replace；接入同一个smoke/DEV/selection入口。保留兼容只读历史查看，不保留旧autonomous默认启动。
4. **小规模证明后再长跑**：无需重跑本轮所有失败；对新版本做一小批双模型、同任务、完整生命周期验证，再执行一个有效proposal→实现→对照→保留/拒绝闭环。确认每个阻塞有明确owner和可恢复状态后，才启动下轮长时预算。

迁移验收应包括：相同事件重复输入不产生新model turn；controller crash后lease可恢复而不重复job；一个suite失败不阻塞另一个；无新证据不触发科学review；任何付费入口都遵守deadline；budget closeout只记录一次；同一runtime能经同一入口跑DEV和selection；实际后验失败保留异常细节；source archive每个原源码路径都能解析到同hash文件。

## 8. 是否一直“带错运行”

不能说全程带错：前期存在有效原生任务，A60真实修复，局部guided recall也有作用。但可以确认**多次在未闭合的部署/输入/评价链路上推进下一批，并用不同层级的“通过”替代下一阶段所需的“通过”**。最明显的是 A60 DEV输入修复与后期完整selection的部署差异，以及最后丢失post-actor verifier错误。

把它归因于“冷启动难、模型不聪明、提示词笼统”都不充分。首要问题是：外层版本管理和运行接口不统一，完整比较接入太晚，恢复策略同时过度约束和过度复核，长上下文与重复控制环消耗过多精力。下一轮应先稳定共同执行路径及错误反馈，再研究提示词/记忆机制；本轮可复用的最大产出是已验证修复、反例和这些具体编排教训。

## 证据索引

所有行号以本次审计时R内源码为准：

- `control/supervisor.py:145,252,312,418,472,519–566`：上下文/命令/提示/全局profile阻塞/优先级；`watchdog.py:4–11`：重复tick入口。
- `control/model_routing.py:5–32`：路由与unknown→development；实际采用以completion记录为准。
- `control/operations_recovery.py:184–271`：自由文本blocker、owner-audit、状态投影；`operations-incidents.json`：64事件事实。
- `control/research_cycle.py:244–329,426–477,479–559,592–661`：恢复资格、claims、packet、finish；`docs/self-evolution/research-cycle.md`：实测deadlock/packet oversize和后补修复记录。
- `control/benchmark_cycle.py:438–620`：research barrier、integration continuation、dispatch/finish；`benchmark-cycle-config.json`：最后一天接入时间与不可行holdout估计。
- `control/oversight_agent.py:185–227,382–401`、`oversight/config.json`、`oversight/state.json`：独立付费轮询、500k、deadline分支及本次实测idle状态。
- `control/habitat/prepare_future_pair.py:42–99`、`future_runtime.py`、`default-deployment-v2/package.json`：真实source依赖和模板字符串替换。
- `control/habitat/input-reliability-a60/acceptance.json`：已接受输入链路的范围，不证明全benchmark成绩。
- `reports/final-report.md/json`、`reports/final-acceptance-checklist.json`、`control/benchmark-checkpoints/benchmark-g007-43abfbf5fd2e/decision.json`：终局结果和不可恢复遥测。
- `control/reviews/*/completion.json`、`supervisor-events.jsonl`：review规模、模型实际路由、重复预算事件；累计usage不可跨review直接相加。

## 本次已实施的 Dashboard 可移植性修复

归仓后的 `tools/self-evolution-dashboard` 已将真实运行依赖测试分到 `test/run/` 和 `npm run test:run`；必须显式传入有效 `RUN_ROOT`，缺失数据报错，不跳过、不伪造历史结果。混合文件中的纯 fixture 测试仍保留在默认套件。默认 `npm test` 通过 298/298；只读原运行目录的 `test:run` 通过 23/23；两者均 skipped=0。服务同样要求显式 `RUN_ROOT`，在创建 collector/index 前检查 `run.json`，防止误把主仓库 `tools/` 当作实验根目录写入。README/AGENTS 已说明本轮结束、归主仓库、历史运维说明的边界；没有重启线上服务或调用付费模型。
