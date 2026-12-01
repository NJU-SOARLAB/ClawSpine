# 共享算法树与原生并行执行：实现记录

日期：2026-09-29。分支：`tree_search`。本文记录实现和 CPU 验证；真实 DeepSeek V4.1 Flash 运行的测量、故障和释放另见[两小时短测报告](tree-search-short-test-20260929.md)。三天长测仍需用户手动开启。

设计依据：[动态资源下的统一算法树状进化](tree-search-design-20260929.md)。执行基础：[SOARLAB-RSI-Infra 并发设计与实测完整副本](rsi-infra-concurrency-20260929-feishu-copy.md)。此前 fixture 的吞吐不能作为本轮原生 DSH 导航表现。

## 1. 控制与数据关系

继续使用 md_ai_kit 申请、查询及停止公司集群作业。一个原生 Codex Owner 做研究和实验决策，独立研究任务读全局公开证据，实施任务使用隔离源码目录；没有增加常驻树管理 agent。公司集群调度与实验意图队列保持各自职责。

```mermaid
flowchart LR
  R[独立研究：全树反馈与长期经验] --> P[持久提案池]
  P --> O[原生 Owner：采纳与安排]
  S[分层 own / clade 建议] --> O
  O --> T[已接受的实施 / 测量任务]
  U[用户 TOML GPU 上限] --> A[准入与 md_ai_kit 作业]
  T --> A
  A --> I[RSI Infra：独立原生 DSH 进程]
  I --> E[逐题结果 / worker / 资源事实]
  E --> R
  E --> D[同一 Dashboard 投影]
```

现有 `tasks`、`attempts`、`candidates`、`candidate_benchmarks` 和 `evaluations` 仍是权威记录。新增：

| 记录 | 用途 |
| --- | --- |
| `tree_proposals` | 每条建议的来源、源码父版本、原始内容、处置、实施任务、产出候选 |
| `tree_decisions` | Owner 接受的计划、事实版本、决策序号及中断后的接续身份 |
| `tree_nodes` | 活跃/休眠状态、理由和经验参考边 |
| `tree_measurements` | 已接受样本与原任务关联；身份不随物理批量改变 |
| `infra_allocations` | 云作业及请求/分配/释放事实 |
| `infra_workers` | allocation 中的原生执行 lane、GPU UUID、当前工作及状态 |
| `infra_progress` | 本地持久的增量结果游标与容量事实 |

候选继续只有一个代码 `parent_id`。`inspiration_ids` 是经验参考，不能沿参考边重复累计家族分数。相同源码复用已有候选，保留这次提案/实施记录，不把无变化实现算成新算法。

## 2. 从首次空树到并行分支

Owner 的实际提示词和工具都已接入，不能只在 Dashboard 上画树：

1. 从新运行的预检、基线冒烟开始，使用一份共同种子候选。
2. 提案池为空且无研究任务在途时，Owner 委托独立研究。研究与初始测量可以并行；输入是统一导航需求、可访问的历史经验、代码和已有公开 DEV 反馈，不是预先替研究指定一个修补机制。
3. 研究可提出多个不同机制。每条明确一个已登记父版本，程序导入全部建议；Owner 对每项记录采纳、暂缓、放弃或阻塞。没有合适的第二方向时不凑数，也不把其余建议遗忘。
4. 有两项以上值得实验且实施资源允许时，分别派出隔离实施任务。同一父版本不会被一个整体锁挡住；每条 proposal 有自己的任务和资源身份。
5. 冻结子候选后，测量其共同任务池前缀。每个候选保留自己的冒烟依赖；分支之间可以并行测量，部分测量和完整比较分开显示。
6. Owner 根据结果补测、扩展历史父版本、暂缓或休眠分支。当前最佳由完整比较后的显式决定产生，不随着最新候选登记自动移动。

研究在本轮的所有独立 session 中读取同一份配置的 `engineering` / `research-dev` 记忆库。新 campaign 是否能够检索旧 campaign 的经验，取决于其实际 memory bank 绑定和明确允许的历史来源；新建空 bank 本身不等于继承了旧记忆。不能把旧结果当新模型、新协议的测量。

被测导航 actor 为本轮显式配置的 **DeepSeek V4.1 Flash**，实际 API model ID 与路由须由运行回执记录。外层 Owner、研究和实施继续使用统一 AI TOML 的既有角色，不能把 actor 标签当成外层模型替换指令。

## 3. 树搜索与分阶段测量

`shared_search.py` 是无 I/O 的纯建议函数。它按配置的 benchmark 分层统计有效 DEV，默认各域等权；自身统计用于测量分配，代码后代的家族统计用于父版本推荐。合法的导航失败仍计入；selection、holdout、基础设施失败、不同模型和不匹配条件不参与抽样。同一样本采用第一条有效结果，pending 只影响待办/扩宽位置，不制造虚拟失败。

随机序列由 run、policy version、decision index 和本次动作序号决定。聊天、检测和页面刷新不消耗决策序号。渐进扩宽使用有效 DEV 数和已预留实施数；待测任务正在运行不能冒充“测量已经耗尽”。较少探索的父版本和长期未服务的分支有调度机会。这是 HGM 启发的调度启发值，不是校准后的改善概率。

`enqueue-stage` 在所有必需 benchmark 上选择预先冻结任务池的前缀，先事务预留样本身份，再创建现有执行任务。任何 key、物理 batch size 或资源调整都不能重复登记已经接受的样本。中途退出可用同一个请求身份继续完成剩余入队。

默认只排 DEV。`--split selection` 需要各域完整可比 DEV，由 Owner 显式提名；不为每个新版本预排整套 selection。`tree-champion` 还要求各域冒烟通过及 DEV/selection 完整覆盖。部分覆盖仅是已观测结果，不用完整分母伪装完成。

`tree-plan` 读取当前事实给出多个具体动作；`tree-accept` 检查事实版本并持久预留决策，再幂等兑现。进程中断后 `unfinished_decisions` 保留原 key 和 plan；应接续原决策，不能另开 key 重复派工。

## 4. Owner 的可执行入口

下列命令通过统一的 `python -m tools.self_evolution --root RUN native-tools ...` 入口提供；示例中的 RUN 是实际新运行目录。

| 子命令 | 实际效果 |
| --- | --- |
| `tree-status` | 读取全树、提案、探索集合、当前最佳及未完成决策 |
| `tree-import --task ID` | 从完成且有效的研究结果导入全部建议；通常由完成 hook 自动执行 |
| `tree-proposal --proposal ID --state ... --reason ... [--parent ID]` | 记录逐项处置，必要时明确源码父版本 |
| `tree-plan --max-actions N --output FILE` | 保存建议计划，不启动任务 |
| `tree-accept --plan FILE --key KEY --reason ...` | 重验并真正派出保存的计划；同 key 可接续中断 |
| `tree-implement --proposal ID --reason ...` | 为一个独立提案排入实施任务 |
| `tree-materialize --task ID` | 核对已完成实施和已登记候选；通常由完成 hook 自动执行 |
| `tree-adopt --proposal ID --reason ...` | 工程实施失败但原产物完整时，重新核验原源码与真实 native CPU 注册后登记；保留原失败 attempt |
| `enqueue-stage --candidate ID --key KEY [--target N] [--split dev\|selection]` | 接受固定任务池的下一段测量 |
| `tree-retry-missing --task ID --reason ...` | 原已释放 infra 失败批次只排仍缺有效结果、且无在途工作的样本；不更换科学条件 |
| `tree-node --candidate ID --state active\|dormant --reason ...` | 保留明确的分支去向 |
| `tree-champion --candidate ID --reason ...` | 在完整比较后记录当前工作最优 |

`enqueue-stage` 另有 `--gpus-per-job`、`--batch-size`、`--active-episodes`。Owner 可以在用户上限内选择未来作业的卡数、打包和逻辑窗口；请求超过当前用户总 GPU 上限会被拒绝。这个接口不能提高总上限。每项执行保存 `scheduling_plan` 和 `scheduling_plan_revision`。

研究/实施完成 hook 在原结果提交后运行。若树导入失败，保存错误并通知 Owner 对账，原 worker 的完成事实不被改写为另一种失败。既有自动等待/心跳继续唤醒同一个 Owner。

## 5. 新条件协议与旧运行隔离

新运行显式设置：

```json
{
  "algorithm": {"mode": "shared", "conditions_version": "tree_scientific_v1"},
  "tree_search": {"enabled": true, "policy_version": "shared_tree_v1"}
}
```

这只是新增字段示例，不能作为完整运行配置直接启动。只有这一新条件版本允许将 executor 的 `gpus`、`job.num_gpus`，以及 `batch.infra` 的已声明容量字段与科学条件分开。模型、集群、runtime、图像/渲染设置、任务池、基础设施后端是否启用等仍被冻结。GPU 总上限保存于站点 TOML。

改变打包和逻辑容量仍保存调度版本，实际争用可能影响壁钟限时任务，结果需要结合真实执行计划解释；不是宣称所有并行度天然科学等价。旧运行没有这个字段时继续完整冻结 executor，不能通过本次代码改造重解释旧试验。容量变化也不会让同一新候选反复创建相同科学条件的冒烟。

## 6. 并行 infra 的实际范围

原生批次设置 `batch.infra.enabled=true` 后，md_ai_kit bootstrap 使用新的 `tools/rsi_infra/native_bridge.py`。它真正调用现有 NativeAdapter/DSH，而非把先前固定两步 fixture 接成导航分数。

一份作业中的逻辑任务经过 InfraScheduler 有限窗口与 group 轮转。每个已准入 episode 有独立进程、源码/会话/记忆/输出、actor UID 和明确 GPU 归属。多卡 lane 先轮转不同分配设备，实际 EGL renderer 与分配 UUID 核验；模型等待不持 GPU 短事务许可。HTTP 提供方许可独立于 GPU 许可。

完成的原生逐题结果先写持久批次进度，控制端增量导入原 evaluations。重放结果幂等且不释放整个云作业；资源释放仍依赖 scheduler 和进程清理事实。缺卡时待测任务留在内部，申请和实际分配分别显示。用户从 Dashboard 保存的总 GPU 上限写回同一 TOML 并在准入时读取。

本次桥接仍有明确边界：

- 驻留模式是独立的完整原生 episode 进程，不使用静态 fixture 的 CPU 快照冒充完整导航状态复用。
- 云作业执行已接受的有限批次；当前桥能在该批次内连续领取工作，不代表已完成跨作业、跨节点的永久 worker 服务或无限追加队列。
- provider 许可当前以 allocation 为范围。不能把多个作业各自的 provider limit 加起来当成账号已验证容量；全账号 TPM/RPM/bytes 网关仍需进一步实现与验收。
- 外层保留既有持久 tasks/attempts、远端作业对账、增量游标和 worker 事实；没有声称具备分布式 worker lease 服务或网络请求 exactly-once。
- 逐题事实即时进入投影，Owner 按有意义的任务事件/交接处理，不为每次轮询调用模型。

这些边界需要在两小时实测中验证并据实披露，不能用 CPU 测试数量、成功调度的节点数、GPU 活跃率或 fixture 吞吐代替导航收益。

### 6.1 本轮实际暴露的工程问题

- 原 Worker 只对 Owner、研究与侧聊传递显式模型，实施任务落到了默认模型。现已让树实施采用任务配置；旧调用按真实模型记账，不能改标签。
- 隔离实施隐藏运行数据库时，也隐藏了已加载版本中的验证脚本。准备阶段现在选择隐藏区外且 SHA 完全相同的脚本，并覆盖实际 `SOURCE/tools/self_evolution` workspace；找不到时在付费实施前直接报错。
- 已独立通过验证并登记的产物不再被恢复器当成当前未解决故障。对应事故关联原 task/attempt、源码及验证回执；其他失败继续保留。
- 并行 NAS 文件传输出现 SSH 握手断开。传输层增加每 alias 的连接复用、跨进程四个传输槽和有界握手重试，不修改 DNS、SSH 配置或写死地址。只有明确未提交的任务才新建执行 attempt。
- 云作业完成但收集失败时，先对原 job 做有界补收；原失败、job 身份及图片哈希保留。补收不再次运行身体，也不替 Codex 生成冒烟结论。
- 后续 foundation 会在发起正常清理前标记代理请求的取消原因，避免主动关闭被误分类为意外断流。此项与外层修复分别记录，不能把后续代码归给本轮已冻结的 GPU trial。
- DSH 压缩直接调用 LLM 服务，绕过导航主调用的生成设置。旧代理将缺少温度的摘要请求返回空 400，pi-ai 又误判为上下文超限。后续 foundation 配置独立压缩 provider alias 与明确路径，同模型/上游/凭据；只给该用途补入已冻结的缺省参数，共享 provider 许可并记录用途/用量。主调用仍保持原参数校验；本地拒绝有明确正文及未触达上游的记录。实际安装的 DSH summarizer/LLM adapter 经本地 HTTP fixture 已验证，不等于未来 foundation 已完成 GPU 试验。

## 7. 验证记录与后续实测

本模块的定向 CPU 回归已执行：`test_shared_tree`、`test_algorithm_coverage`、`test_research`、`test_candidate_scope`、`test_smoke_controller`、`test_smoke_lifecycle`、`test_smoke_worker`、`test_native_controller`，最终定向运行 **80 项通过**，包括真实 Controller 完成回调串起研究导入、提案实施任务和候选 materialize 的 CPU 集成用例；完整合并检查由主实现记录补充。

上述测试验证同父不同提案的独立任务、固定前缀补差、中断接续、同 key 幂等、过期计划拒绝、真实 CLI 入队、DEV 分层/第一有效样本、参考边不贡献家族分、selection 显式提名、旧冻结条件、新容量边界以及调打包不重复冒烟。测试全部为明确标识的 CPU fixtures，没有调用提供方或证明真实导航成功。

真实两小时短测至少应记录：新 run 与源码/配置版本、实际 actor API ID、原生冒烟结果、研究提案及各自去向、真实同时运行的分支/episode、逐题回传、每卡 renderer UUID、提供方错误、有效可比样本、截止收尾与最终资源释放。出现科学失败保留；出现基础设施错误先记录，再以明确的新版本修复。短测正常后再由用户手动发起三天长测。

### 部分批次的缺项恢复

`tree-retry-missing` 只登记明确的恢复意图，沿现有任务队列执行；不新增后台循环。它核对原 attempt 已终结及资源释放、候选/模型/benchmark 科学绑定与 GPU foundation 不变，从原始 units 排除全局已有有效结果和同条件在途样本，只创建剩余 units 的一个幂等任务。原失败 attempt、样本预留和已有分数保留，新任务记录来源关联。结果传输失败先使用同作业产物回收，不能因本地没有收到结果就重新运行整批。

树模式的通用 `resume` 遇已有有效子结果的 evaluate 会拒绝，并指向此接口；旧非树运行的恢复语义保持兼容。完全没有有效结果的原任务仍可按既有显式恢复流程处理。该机制不授权跨修复后的新 foundation 拼接旧条件成绩，也没有应用到本次因 compaction 代理缺陷留下的缺项。

缺项补测沿用原任务资源形状，不在恢复接口中重新优化卡数/并发。若第一次调用仅发现别的在途尝试而没有创建任务，同一命令在这些尝试结束后重新核对覆盖，不会永久停留在旧 waiting 回执。
