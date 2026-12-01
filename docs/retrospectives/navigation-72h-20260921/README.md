# 72 小时 VLN 自进化全面复盘

2026-09-21。对象：`navigation-20260917T183002Z`，北京时间 9 月 18 日 02:30 至 9 月 21 日 02:30。本文区分已发生的事实、根因判断、本次已整理的代码和尚未实施的重构方案。复盘没有开启新 GPU 或导航模型任务。

## 结论与责任

这轮投入产出了真实的局部工程修复，但没有建立完整、稳定、可比较的导航提升。最主要的失败不是“给模型的时间还不够”，而是在共同执行路径还不稳定时同时铺开多套 benchmark、G1、记忆、进化和展示；随后不断给故障叠加控制机制，却没有把有效对照作为每日必须交付的核心产物。

外层 Codex 应承担主要的流程设计与验收责任：没有及早用真实生产入口完成完整生命周期；完整 selection 回测接入过晚；长期把局部通过写得像整体接通；让用户反复充当阻塞发现者和推进者。用户增加 dashboard、费用等需求是明确授权，但任务拆分、优先级和主线保护应该由外层负责。不能把失败笼统归给 Qwen/DeepSeek、Sonic 精度、NAS 或需求增加。

### 关键结果

| 事实 | 结果 | 应如何理解 |
|---|---:|---|
| 原始 B0 计划 | 228 = 178 已执行 + 2 准入前失败 + 48 G1 未执行 | 不是整个 72h 只有一次有效试验；178 中旧账本记 177 valid、1 invalid，但属于当时本地条件 |
| closed50 | 48 G1 本轮跳过 + 2 EQA 终态失败 | 处置完成，不是任务成功 |
| 最后 g007 计划 | 152 = 1 valid + 8 invalid + 111 unrun + 32 unavailable | 未构成完整候选/控制比较；唯一有效行为 Qwen control timeout，SR/SPL 为 0 |
| 早期 P3 R2R | Qwen 1/8→4/8；DeepSeek 1/8→0/8 | 小样本且两模型相反；旧输入条件未被 A60 追溯认证，不能宣称通用改进 |
| P3 OVON | Qwen 2/8→0/8；DeepSeek 0/8→0/8 | 明确反证；RxR/ObjectNav/GOAT 总体 SR 也无提升 |
| 修复后匹配 DEV 导航对照 | DeepSeek 0→0，SPL 0→0 | 一对可比无收益；不能推广为所有方法无效 |
| 引导记忆回忆对照 | DeepSeek 2/4→4/4 | 单个回忆任务有效，不证明导航/跨模型/自发使用 |
| 注册作业 | 386：290 SUCCEEDED、92 FAILED、4 STOPPED | scheduler 终态不等于有效试验或导航成功 |
| 作业生命周期 ≤5 / ≤10 分钟 | 38.34% / 52.33% | 含排队时间的上界，证明碎片化明显；不等于实际 GPU 利用率 |
| 主调度 completion | 169：154 completed、14 failed、1 interrupted | 168 Astra、1 Terra、0 Sol；不是 154 次成功实验 |
| 已知总 token | 约 30.54 亿，usage 覆盖 99.397% | 含缓存输入；不能把缓存/推理子集重复相加，也不能累计各时刻快照 |
| 费用页参考小计 | ¥1,310.06，partial estimate | 混合套餐窗口与市场参考，非现金账单；实际总现金/GPUh仍未知 |

完整 suite×model 小表、分母与费用口径见 [结果审计](results-and-blockers.md)。本轮 `official_equivalence=false` 必须保留：资产存在和沿用指标不构成官方 benchmark 等价。

## 1. 根因与因果链

```mermaid
flowchart TD
    A[过宽并行范围 + 没有共同真实执行入口] --> B[输入/依赖/服务/评分缺陷混入实验]
    B --> C[低分无法区分感知故障与策略弱点]
    C --> D[提示词小修补和局部DEV反复试验]
    B --> E[每个故障新增gate/回执/恢复队列]
    E --> F[状态冲突、旧blocker重入、上下文增长]
    F --> G[更多Astra审阅与部署小作业]
    D --> G
    G --> H[完整selection接入过晚]
    H --> I[生产路径再次出错 + 缺失关键异常]
    I --> J[没有完整比较；不能证明导航涨分]
```

**优先级 1：先后顺序错。** A60 的真实输入验收在中后期完成；覆盖完整候选/控制清单的统一 benchmark-cycle 编排直到 9/20 08:49 UTC 才接入，距截止约 9.7 小时，而当时全 holdout 自身预计 17.68 小时。不是最后多留一小时就能解决，应在第一个最小批次中同时打通完整生命周期和汇总。

**优先级 2：部署版本分裂。** checkout、overlay、collector、SDK patch、memory 包和 aN 生成脚本分别演化。`prepare_future_pair.py` 用字符串替换复制脚本，57 份 durable supervisor 实际只有 9 种内容。前一层通过并不保证下一 wrapper 能启动。正式链后来继续暴露 GPU ordinal、PYTHONPATH、socket、setup、service registry 问题。

**优先级 3：修复资格比真实执行复杂。** continuation、operations、research、benchmark 和 oversight 同时决定能否继续；出现过“下一 cohort 要由调度产生，调度又等待新 cohort”的实际死锁。`blocked` 还会遮住其他可运行工作。已有用户授权的工程续修被当成新的科学授权问题，导致频繁手工解锁。

**优先级 4：研究迭代缺少可区分的假设。** 初始 B0 并非空白或随便写的：已有观察、短步、记忆、反馈、停机约束。但很多后续改动仍是“不要转圈、短动作、记住阶段”。A64–A68 十条合格执行全 timeout；A64 已有 89/89 短动作合规，仍无任务收益。需要转向可观测的能力瓶颈，而不是再添加行为训诫。记忆模块存在不等于被有效使用：A68 两臂只有 4/74、8/83 次观测入库且无检索，定位丢失和检索触发机制值得优先研究。

**优先级 5：成本约束停留在文字。** preflight/baseline 每请求输入中位约 23.6 万/31.5 万；后期虽然已有 69 次压缩，中位仍约 12.8 万并发生 4,348 条去重 usage 请求。不能说一直没压缩，但确实在高价长会话中做了太多确定性搬运。主 review 累计墙钟 43.67h，含真实施工，不能全部算浪费；路由却几乎没有实际降级。独立监督的 xhigh/500k 后期是用户要求，问题在实现没有减少重复上下文与无变化调用。

## 2. 是否一直带错运行

**不是全程同一个错误；是多次在尚未闭合的运行链上继续扩展，并反复把一层的通过外推到另一层。** 不能用这个区分淡化问题：在最终 g007，8/9 已结束试验无效，相应 lane 作业却是 SUCCEEDED，且 verifier 的 exception/exit/timing 被丢弃，最终无法定位原因。

| 时段/层次 | 证据与判定 | 应有的阻断点 |
|---|---|---|
| 输入未修复期 | 条纹/近黑/重复图像确实到达 provider，HTTP200 不是可用感知 | 实际 worker 首帧 + 动作后帧 + native 图片交付 |
| native/记忆接口 | compaction service scope、超时、图像尺寸、描述服务等实际缺陷 | 同一 native 入口测试图像、工具、压缩后工具和 STOP |
| A60 | 限定配置下真正通过输入/工具/压缩/释放；每 GPU 单活 renderer | 保留该边界；不宣布所有 suite/评分器已通过 |
| A64–A68 | 接口可运行但导航仍不进展；记忆实际使用低 | 视为算法/模块假设的反证，改变机制而非无限延长 |
| 最终 formal wrapper | DEV 与 scored 路径不同；新增打包和结束校验失败 | 一个生产 executor；结束校验也在首个 smoke 覆盖 |
| 最终未知错误 | 历史关键日志已被丢弃 | 明确 invalid；修未来日志，不反复付费猜历史根因 |

会话中 9/20 09:58 强调数百软件测试，11:12 才补充真实集群全流程未通过；08:31 才承认完整回测没有自动接入。这些交付表述过宽，外层应负责。今后交付必须分别写**软件契约、真实 worker、有效比较**，不以测试数或谱系节点数替代。

## 3. 当前结构与简化目标

现有外层结构如下；被测机器人仍是 DSH+ClawSpine，不是 Codex。

```mermaid
flowchart TD
    U[用户/前台] --> S[主supervisor + 阶段长SID]
    U --> O[独立30min Oversight]
    O --> Q[额外派单/回执队列]
    Q --> S
    W[watchdog] --> S
    S <--> C[continuation分支]
    S <--> I[operations incidents]
    S <--> R[research cycle]
    S <--> B[benchmark cycle]
    C --> Q
    I --> Q
    S --> L[Codex CLI]
    L --> P[aN脚本/overlay/NAS发布]
    P --> J[md-ak作业 + 各自durable supervisor]
    J --> N[仿真 + native DSH + memory]
    N --> E[轨迹/评价/usage]
    E --> V[多组JSON投影/报表/Dashboard]
    V --> O
    V --> S
```

建议减少为**一个 controller、一张任务表、一个 worker 入口、一套投影**：

```mermaid
flowchart LR
    U[用户/页面对话] --> T[任务表 + 事件]
    C[确定性controller<br/>预算/依赖/lease/有限重试] <--> T
    C -->|确需判断或改代码| A[按工作项调用Codex]
    A --> P[一个runtime + 参数化JobSpec]
    C --> P
    P --> W[长批次worker pool<br/>每GPU一个renderer]
    W --> N[统一native DSH入口<br/>Qwen或DeepSeek固定实例模型]
    N --> E[结构化结果/首错/usage/释放]
    E --> T
    T --> D[同一投影: Dashboard/飞书/报告]
    G[小型独立硬停止watchdog] --> W
```

完整字段、转换、优先级与迁移验收见 [harness 设计审计](harness-audit.md)。下列是可施工方案，**未把新 controller 冒充已实现**。

| 部件 | 简化做法 | 必须留下的能力 |
|---|---|---|
| controller | 合并四组续跑队列；SQLite事务存 task/attempt/candidate/usage | task完成与试验成功分开；幂等、lease恢复、deadline |
| watchdog | 仅硬停止/释放；closeout一次 | 不再运行整个supervisor.tick和反复发budget_stop |
| 监督 | 移除默认自动付费巡检；页面对话直接写同一任务表 | 新异常/新结果需要判断时才调用模型 |
| Codex上下文 | 一个工作项一个session；复杂修复可连续，完成后短交接 | parent任务和源码引用；不强制重读65KB HANDOFF |
| 模型路由 | 脚本做数值/状态；Terra解释统计，Sol协调，Astra修代码/假设 | 实际调用token比例和工作类别可追踪 |
| executor | smoke/DEV/selection/holdout共用入口，只换清单/配置 | 包含首帧、动作后观测、压缩、后验、释放 |
| worker | 长批次顺序吃多episode；准备/上传在占GPU前 | episode隔离的session/memory/cache；跨GPU并行 |
| 错误 | component+cause_code+version稳定主键 | 首个异常、returncode/signal、耗时、有限stderr；不只记UNKNOWN |
| 成本 | reservation与allocated/runtime/settled分别计 | 累计usage取delta；缺失是unknown；真实现金不由token硬推 |
| 展示 | 默认有效paired覆盖、最近有效结果、真阻塞 | 比较谱系不混入每次维护；低质量/不可比项明确显示 |

### 恢复和并行规则

已知临时外部错误退避等待配置/健康事件；同一版本同一错误不因摘要换句话就生成新任务。可修工程故障留在同一 task 的下一 attempt，保留失败；预算内不要求重造研究周期。一个分支失败只阻塞依赖它的任务。模型 task failure/no_gain 是有效研究结果，不触发基础设施修复。

默认建议：相同明确瞬时错误最多两次廉价重试，然后一次能区分原因的诊断；仍失败标该环境 unavailable 或需要外部动作。修复代码后以新版本继续相同工作项。不要把这些建议又扩成大量互相校验的门槛；唯一目的为避免已发生的重复付费与全局自锁。

### 下一轮最小施工顺序与验收

1. **统一执行与首错**：从 A60 整体版本抽取共同 runtime，补 post-actor 首错记录，移除脚本字符串替换。验收为同一实际 worker 完整生命周期；不能只测直接 Habitat。
2. **统一任务状态**：完成一条真实配对后接入 controller；用事件重放测重启不重复提交、坏suite不挡好suite、无变化零LLM调用、截止所有入口关闭。
3. **小规模研究闭环**：先一套可用任务与两个模型，形成 proposal→实现→完整对照→保留/拒绝。G1 作为独立能力路径，完成任务/评分/传感器准备后加入，不占住导航主线。
4. **预算倒排与扩展**：先测一个episode实际时长和启动占比，再决定批次与并发；按最终完整评测时长倒推最后改动时间。若最小闭环仍不通，停止扩大suite和时长。

研究 prompt 应要求：指出真实轨迹中的首个偏离、一个可被推翻的机制解释、一个行为预测与反证、同任务同模型对照；同时记录真实成功、token和提示词长度。连续负结果应促使改变表示/工具反馈/记忆接入机制，而不是不断增加“请更谨慎”的条款。每个模型单独比较，不用一个模型的局部胜利来默认覆盖另一个。

## 4. 可删与必须保留

从下一轮活跃路径删：自由文本hash产生的review-blocker、无变化定时LLM审阅、每次确认回执的付费review、按aN复制的worker/collector、用字符串修改源码的模板、追加历史NEXT作为默认prompt、多份实时计划、每分钟重复closeout。旧文件进入归档，不删除失败证据。

保留：允许观测/隐藏答案边界、固定分母与条件、真实native入口、模型身份、组件真实错误、独立STOP/释放、必要的renderer隔离、配对统计、unknown与negative结果。简化不是删掉科学有效性，而是少造控制链，留下对诊断和比较有用的信息。

## 5. 本次实际归主干与测试

本地主库已从与 main 相同 HEAD 的 `vln-self-evo` 切回 **main**，原有未提交工作先完整备份，保留了无关开发改动。未向远端推送，未把无关改动做成提交。

- 合并隔离 checkout 的导航文档、G1/launcher/offline-profile修复；空间记忆适配器的路径改为可移植配置。
- Dashboard 归入 `tools/self-evolution-dashboard/`，显式 `RUN_ROOT`；纯fixture与历史run验收拆开，避免搬出临时目录后误写主库。
- A60、g007 和最终 SDK overlay按**整体版本**保留；g007仍未晋级，A60不被静默泛化为正式套件通过。
- 35,382 个公共源路径去重为 4,278 个对象、压缩约 9.01MB，其中含会话发现的17个 `/tmp` 一次性脚本。恢复工具按原路径读取单个源；历史控制面保留但不自启。
- 原 run、私有数据/holdout、原始轨迹、依赖环境、模型和媒体未改；未修改原冻结方案。归仓不是全依赖重新打包，也不是新框架已跑通。
- 自进化文档入口已缩短，旧运行索引/策略标为历史，避免下轮继续照搬过期指令。

源码定位及准确清单见 [归档README](../../../experiments/navigation-72h-20260917/README.md)、`consolidation-manifest.json` 与本目录 `validation.json`。本地完整 `pnpm check` 通过；导航迁移测试 137 Python、35 Node与24 memory测试通过；Dashboard 298 fixture、23显式run测试及构建通过。上述是本次归仓的软件验证，不是新的 GPU 端到端验收。

## 6. 会话复盘范围

流式分析了49个相关外层会话文件，重点读取三个阶段SID、维护/监督和近期用户纠偏，并核对169份主completion与原生实验记录。没有简单把会话数量等同实验数量，也没有把累积快照求和。近期用户反馈“还在准入、50项卡住、碎片GPU、低分、输入是否真的可用、为什么没有自动推进”均能找到实际缺口。详见 [会话审计及短证据](session-audit.md)。

仍不能确定的事项明确保留：历史坏图的底层硬件根因、g007被丢弃的postverify异常、部分真实现金/卡时及历史scratch释放。已有日志不足以重建，不再用付费重复审计假装能够补回。下一轮应解决产生这些缺口的代码路径，并以有效完整比较验收，而不是再次承诺长时间运行本身会带来进化。
