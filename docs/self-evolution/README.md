# 自进化文档入口

[执行容量与软复查（2026-10-01）](execution-capacity-20261001.md)：统一 TOML 以
8 卡、每卡 32 任务为参考；资源不足按 4/2 卡回退，Controller 按本地模块实际
开销和执行反馈调整未来作业，默认两个作业后复查。

[基线优先、关键节点完整验证的 12 小时重启（2026-09-30）](pipeline-12h-20260930.md)：
确定性可运行冒烟、必做完整 B0、普通候选部分 DEV、冻结名单后的最终配对；
复用 md_ai_kit 与并行 infra，统一算法跨全部 benchmark。

[停止运行后的全管线审计与重构设计（2026-09-30）](pipeline-review-20260930.md)：
本轮已停止并核对全部 59 个云作业终态；冒烟回归可运行性、基线成为必做对照，
统一测量/状态来源。该报告保留停止时的审计；后续实施与接续见上方 12 小时运行记录。

[后端测试清理（2026-09-30）](backend-tests-20260930.md)：删除 43 项旧兼容/退役流程用例，
合并重复场景；默认 76 项核心验收约 9.5 秒，按模块补测，完整回归显式运行。

[Codex CLI、Krill 检索与恢复接续修复（2026-09-30）](codex-recovery-20260930.md)：
服务实际旧版 0.154.0 与终端安装统一到 0.159.2；检索/压缩实测、救场解析修复，
后续外层 Controller/研究切换 GPT-6.1 Sol，保留原实验和失败证据。

[24 小时统一导航树实验（2026-09-29 启动）](tree-search-24h-20260929.md)：官方 DeepSeek V4.1 Flash，用户 GPU 上限 64，重点观察并发效率与多代树搜索；截至 9 月 30 日 23:19:49 北京时间。

[外层发布与云作业解耦（2026-09-29）](publication-handoff-20260929.md)：独立执行进程携带原版本继续云作业，Controller 发布接管同一 attempt；本地排队复现约 4.3 秒进入新 CPU 任务，未启动新 GPU 试验。

[共享算法树与原生并行执行：实现记录（2026-09-29）](tree-search-implementation-20260929.md)：
`tree_search` 分支已接入持久提案池、分阶段测量、同父并行分支、用户 GPU 上限与
md_ai_kit / RSI Infra 原生桥。[两小时 DeepSeek V4.1 Flash 短测](tree-search-short-test-20260929.md)单独保存测量、失败及释放，
三天长测须手动开启。

[动态资源下的统一算法树状进化（2026-09-29，设计稿）](tree-search-design-20260929.md)：
HGM 启发的分层搜索、异步多分支实施/测量、动态资源准入和公平比较。
附[八篇原论文归档与阅读笔记](literature/tree-search-20260929/README.md)。设计与实测范围分别记录。

[统一启动与干净运行（2026-09-29）](system-entry-20260929.md)：
`./scripts/evolution start --fresh` 创建独立状态和会话，从预检/冒烟开始；
`start` 继续当前运行，`doctor` 检查所有运行服务的目录绑定。

[2026-09-26 三天重启](../benchmarks/navigation-72h-restart-20260926.md)：部署与阻塞修复后的72项新测量，目标8–16卡，保留新版Dashboard。

- [Dashboard 视觉、实时接入与三种 Controller 对话模式（2026-09-26）](dashboard-visual-live-20260926.md)
- [Model Integrity 按钮修复与持续检测启用（2026-09-26）](integrity-live-recovery-20260926.md)

[飞书当前方案（2026-09-26）](https://example.feishu.cn/wiki/ZFxwwQ2Oxi8Dy8kAWfDc536znWh)：
挂在 Embodied Evolutionary Harness System 下，以已上线的 `54546c2` 为版本锚点，
涵盖原生Codex负责人、双对象进化、长期记忆、模型路由、Dashboard稳定性与验证边界。

**2026-09-26实施已开始并部署首版**：[实施证据与首周运行](implementation-20260926.md)。
真实Codex CPU派工/故障修复/记忆/自发布/同SID接续已验；新周运行01:16启动，
初始GPU并行2、容量10。原12页Dashboard和同会话对话保留，记忆与程序巡检已上线。
下面“待审阅/未开发”描述保留此前设计时点，不代表当前实施状态。

[2026-09-26方案自我审计](plan-self-audit-20260926.md)：确认agent-native方向，补齐
事件恢复、会话责任、实际发布、记忆纠错和Dashboard基线，收缩最小实施范围。
仅修订规划，未开发或重新启动实验。

**旧实验已停止（2026-09-25 23:54）**，Dashboard和历史数据保留；新方案待审阅。
优先恢复[GPT-6检测和同一Codex会话对话](dashboard-preservation-plan-20260925.md)，
按2026-09-26范围收敛：现有Dashboard对话UI直接接实际Codex会话，
不引入cc-connect/HAPI；模型检测与程序回归规划保持。

最新综合方案：[2026-09-25 自进化方案](../dev_plan/self_evolution_2026_09_25.md)。
已补充Dashboard稳定契约与持续程序检测设计，并完成[云模型接口验证](memory-provider-validation-20260925.md)。
当前待用户审阅，不开展正式代码开发；协议探针成功不等于完整Hindsight已经接通。
按用户最新要求采用agent-native：原生Codex直接控制worker并主动使用Hindsight，
工程/研究策略保留为可修改指令与skills；外部程序只负责可靠执行、记录和唤醒。
采用Hindsight作为优先验证的外层经验服务，保留直接检索对照；近期单套部署与现有
SQLite不变，百卡/千卡仅预留扩展边界。配套[选型与源码核对](long-term-memory-research-20260925.md)。
当前交付为设计与调研，不代表记忆服务或Codex决策架构已经上线。

2026-09-25 用户明确：controller应由Codex CLI承担，同时进化DSH与编排。当前线上
仍是Python决策加Codex工作项；目标架构及迁移验收见
[Codex主导的双对象自进化架构](codex-controller-architecture-20260925.md)。该方案已经
形成文档，尚未将线上决策方式切换；下面的v2章节保留为实际实现说明。

- [编排自主性审计：权限、提示词与发布闭环（2026-09-25）](orchestration-autonomy-audit-20260925.md)
- [2026-09-25 Qwen单模型20任务十小时模块进化](qwen-10h-20260925.md)

- [2026-09-24 基础设施修复与论文驱动模块演化](infra-module-evolution-20260924.md)

- [2026-09-24 最小八小时实验基础设施全面复盘](../retrospectives/navigation-minimal-20260924/infra-review.md)

- [2026-09-23 Dashboard 全部12页接入矩阵与实测](dashboard-wiring-audit-20260923.md)

2026-09-23：已修复无预算运行、真实controller持续对话、手动ModelTrace/AIG、完整阶段轨迹；当前说明见[修复与行为改进计划](infrastructure-repair-20260923.md)。旧的budget/只读对话默认不再适用。

- [2026-09-23 八小时最小自进化：4090 对照、试运行和独立干净阶段](overnight-iteration-20260923.md)
# 自进化系统 v2

当前实现已按一个 controller、一张可调度任务表、一个可复用 worker、一套事实投影重构。入口：[运行与配置](../../tools/self_evolution/README.md)，命令 `python3 -m tools.self_evolution --root RUN …`。旧72小时的失败记录完整保留，不再作为活跃控制面。

```mermaid
flowchart LR
  Q[SQLite tasks] <--> C[唯一controller]
  C --> H[HGM启发选择<br/>纯函数，不调模型]
  H --> Q
  Q --> W[一个worker<br/>本地或md-ak执行]
  W --> N[native DSH + ClawSpine<br/>每instance固定主模型]
  N --> F[结果/首错/成本/释放]
  F --> Q
  F --> P[唯一事实投影]
  P --> D[Dashboard / Markdown / Feishu]
```

- [HGM机制、论文/源码对应与边界](hgm-design.md)
- [SOARLAB-RSI-Infra：跨假设并发、模型容量与GPU实测（2026-09-29）](rsi-infra-concurrency-20260929.md)
  - [飞书完整本地副本（revision 57，含全部图表与CSV附件）](rsi-infra-concurrency-20260929-feishu-copy.md)
- [基线前小型冒烟测试：外层 Codex 检查与逐项展示](benchmark-smoke.md)
- [实验流程图、初始/候选冒烟与恢复语义（2026-09-26）](workflow-and-smoke-20260926.md)
- [无唤醒条件等待的修复与恢复（2026-09-26）](empty-wait-recovery-20260926.md)
- [C17 评审与 Controller 误报恢复（2026-09-27）](policy-recovery-20260927.md)
- [轻量恢复 Codex：按新故障唤醒、单次接续（2026-09-27，已实施）](recovery-agent-design-20260927.md)
- [评审及其他 Codex 阻塞恢复、半小时状态检查（2026-09-29）](recovery-coverage-20260929.md)
- [恢复诊断切换百炼 Qwen3.8-Max、高推理及 DNS 修复（2026-09-27）](recovery-qwen-max-20260927.md)
- [统一模型配置与百炼双 key 优先级（2026-09-27）](ai-routes-20260927.md)
- [主 Controller 切换 Sol/max 与统一 TOML（2026-09-27）](controller-sol-toml-20260927.md)
- [主 Controller 的 benchmark 进度与异常管理职责（2026-09-28）](controller-progress-duty-20260928.md)
- [独立历史评审与方案 Codex：Astra/low 与长期记忆（2026-09-28）](research-agent-20260928.md)
- [统一算法、双 benchmark 覆盖与缺项处置（2026-09-28）](unified-algorithm-20260928.md)
- [首页排版收紧与信息展开（2026-09-28）](overview-compact-20260928.md)
- [主 Controller 半小时心跳与外部等待复查（2026-09-28）](controller-heartbeat-20260928.md)
- [提示词整理：从导航需求和实际反馈提出方案（2026-09-28）](prompt-review-20260928.md)
- [实际重构与验证记录](v2-implementation.md)
- [Dashboard v2及历史只读模式](../../tools/self-evolution-dashboard/README.md)
- [72小时复盘](../retrospectives/navigation-72h-20260921/README.md)
- [历史源码版本](../../experiments/navigation-72h-20260917/README.md)

Codex负责假设和工程；被测DSH负责导航执行。工程/代码Astra high，统计解释Terra high，必要文字协调Sol；通常的采集/统计/派单状态转换不用模型。HGM只分配DEV探索：用本节点结果选择评测对象，用后代家族结果选择扩展对象。selection固定对照决定成绩，holdout不进入搜索。

新的工程失败在同一task的有限attempt内恢复，模型失败是有效测量；外部依赖明确指向负责动作，局部不可用不堵全局。去掉重复review、来源回执审批、自由文本blocker派单、按aN复制源码和定时高推理巡检。仍保留真实来源、首错、固定分母、预算/停止和必要的资源释放。

初始化和本文不授权新付费轮次。本次CPU/fake-scheduler验证证明代码流程；真实GPU native driver、传感器、evaluator需下一次授权的小批同入口验证。旧文档见[历史索引](navigation-72h-index-20260920.md)，不再逐轮全文注入。

- [一小时真实试运行：接入通过，闭环未完成及实际修复](minimal-trial-20260921.md)
- [资源与数据预检后的 Qwen 十小时新轮次](qwen-preflight-10h-20260925.md)

- [2026-09-26 固定基线覆盖恢复](baseline-recovery-20260926.md)：修复版对照显式关联、历史失败保留、仅补无效缺失项；71/72 状态与复用准则。

- [Dashboard 侧聊、模型费用与紧凑排版（2026-09-28）](dashboard-side-billing-20260928.md)

- [当前模型自动检测与费用页整合（2026-09-28）](dashboard-integrity-periodic-20260928.md)
## 任务配置入口

[Per-task 元指令、数据集与优化指标](task-profiles-20260930.md)：领域目标来自任务 TOML，
在统一启动与外层 Codex 提示词中绑定；当前 VLN 文件包含网络大模型/嵌入式本地模块目标。


- [2026-10-01 统一 VLN 树搜索收尾复盘](../retrospectives/tree-pipeline-20261001/README.md)：31节点/724有效DEV，最终selection缺48项；真实并发、元指令采用、排队恢复缺口和已修正DeepSeek假期计价。

- [2026-10-01 修复实施计划](repair-plan-20261001.md)：P0排队恢复/确定性收尾，P1真实模块/新运行基线与树证据，P2资源效率；计划尚未实施。
