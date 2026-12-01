# HGM 启发的候选搜索

2026-09-29：面向当前共享导航算法与动态资源的后续方案见
[统一算法树状进化设计](tree-search-design-20260929.md)。下文的单 scope 接口与
部分模型说明属于旧实现记录，不应直接启用为当前 shared/native Controller 的搜索器。

2026-09-25目标架构见[Codex Controller](codex-controller-architecture-20260925.md)：
`search.py`作为持续Codex负责人的可调用建议工具，DSH与编排保留不同评价字段；
不作为第二个自主决策者。以下描述当前Python调用方式，尚未切换线上主决策入口。

实现：[search.py](../../tools/self_evolution/search.py)。这是 controller 的一个无状态策略函数，只建议下一项工作；它不调用模型、不提交 GPU、不启动另一套监督循环。一次建议进入同一任务表，由同一个 worker 执行，结果回到同一事实投影。

## 借鉴什么，保留什么区别

来源为用户提供的 [Huxley–Gödel Machine 论文 v3](https://arxiv.org/abs/2510.21614v3) §3.3、Appendix B Algorithm 1，以及 [HGM 官方实现](https://github.com/metauto-ai/HGM/tree/013872d95da978483f5b540e531db063d23890da)，读取版本为 `013872d95da978483f5b540e531db063d23890da`。核对文件包括 `tree.py`、`hgm.py`、`hgm_utils.py`。

论文指出，当前任务成绩不一定代表一个版本产生好后代的能力，因此分别估计本节点任务表现和整个后代家族的生产力，并分开调度“评估现有版本”和“扩展出新版本”。我们借鉴这些机制，**不声称复现其算法或获得其理论最优性**。机器人输入、运动和基础设施错误，不满足论文编码任务设定下的全部假设。

| 机制 | 本实现 | 和原论文／官方代码的边界 |
| --- | --- | --- |
| 保留候选家族树 | 每个不可变 artifact 对应节点，`parent_id` 保留血缘 | 外层 Codex 实施候选，DSH 是被改进并评测的系统；不让被测 DSH 改 controller 或私有评测器 |
| own 与 clade 分开 | 评估选择用节点自身结果；扩展选择用节点加任意深度后代的结果 | 对应论文 §3.3。不是按静态家族平均数选最大值，也不是逐层走树 |
| Thompson sampling | 分别采样 `Beta(1+s, 1+f)`，选采样值最大的节点 | 保留 `tau=1`；不加入论文预算冷却调度或官方代码的根节点伪样本截断 |
| 渐进增加候选 | 有效 DEV 样本数 `N**alpha >= m` 时倾向扩展，默认 `alpha=0.5` | `m` 包含保留节点和待完成扩展；冷启动先获得一个有效样本；评估额度用尽时允许扩展，避免空转 |
| 保留低分分支 | 低分、甚至零分节点仍可能被扩展 | 不复制官方 `hgm.py` 对扩展父节点的 `mean_utility > 0` 过滤；不能把零分等同没有发展潜力 |
| 评估和扩展解耦 | 返回 `evaluate` 或 `expand`，都是普通任务 | 不复制一套异步调度器；在现有任务表中原子预留，多个 worker 领取不同任务 |
| 最终版本选择 | 由固定 selection 对照、成功率及成本事实决定 | 不采用论文的 posterior percentile 作为发布／晋级依据；TS 仅分配 DEV 计算量 |

HGM 的 clade 统计是祖先与后代共享证据的树结构统计，选择动作仍是对合格候选的一次 Beta 抽样比较，不是额外嵌套一个“家族管理 agent”。一棵树的祖先和后代抽样存在相关来源；不把这些样本解释为独立证据，更不据此构造导航提升的置信区间。

## 最小数据流

```mermaid
flowchart LR
  F[任务表内已完成 DEV 事实] --> S[纯函数 choose]
  C[候选及 parent_id] --> S
  P[任务表内待执行／运行任务] --> S
  S --> D{建议动作}
  D -->|evaluate| E[同一 worker 评估现有 artifact]
  D -->|expand| X[外层 Codex 提出可验证假设并实现子版本]
  X --> C
  E --> F
  F --> V[唯一事实投影／Dashboard]
  Q[冻结 selection 对照] --> V
  Q --> R[依据实测结果选择版本]
```

这里的“外层 Codex”沿用模型路由策略：代码与模块实施用 Astra；它提出假设并处理 API、传感器和工程故障。一个 DSH instance 内仍固定其导航主模型，Qwen 与 DeepSeek 分开统计。内层 DSH 的生成模块可以作为候选输入，不让它替代外层实验设计。没有新增 hypothesis-review、proposal-approval 或 blocker 审阅任务。

## 函数接口

```python
choose(candidates, evaluations, *, scope, rng, pending=None, config=None)
# => {"action": "expand" | "evaluate", "candidate_id": "...",
#     "reason": "...", "statistics": {...}} | None
```

输入都是普通字典列表，不需要第三方依赖、数据库访问或网络。候选字段为 `id, parent_id, scope, artifact, status`；评估字段为 `candidate_id, scope, valid, success, episode_id, model, split`。`cost` 等更多事实留在任务表和投影中，不偷偷混成另一种成功分数。

`scope` 由 controller 绑定实际主模型、环境／任务集及评测条件。不同模型不得共用统计范围；共享 artifact 可以在不同 scope 中注册不同节点。跨 scope 的父节点关系只表达来源，不搬运其成绩。只有严格 `valid=True`、布尔 `success`、`split=dev`、当前 scope 的结果计入二项统计。

同一 `(candidate_id, episode_id, model)` 只计第一条有效结果，避免重放任务和重试把样本量刷大。无效基础设施尝试不占这个唯一有效结果位置；已经有有效结果后重跑不能选择性替换失败。需要新随机样本时，在冻结任务定义中明确不同 episode 身份。

支持以下少量配置，预算本身仍由 controller 管理：

| 字段 | 默认 | 用途 |
| --- | --- | --- |
| `alpha` | `0.5` | 候选数量相对于有效 DEV 样本的增长速度，范围 0–1 |
| `min_evaluations` | `1` | 首次扩展前的有效样本数；失败样本同样有效 |
| `max_candidates` | 不限 | 本 scope 的候选上限，含待完成扩展 |
| `max_evaluations_per_candidate` | 不限 | 单节点有效 DEV 样本上限；对应固定任务池大小时可避免无限重测 |
| `model` | 无额外过滤 | 可选精确模型 ID 过滤；不替代 scope 隔离 |

返回统计只携带选中节点的 own/clade 成败数、有效样本数、忽略及去重数量、待完成扩展数和此次随机样本值。记录随机种子与输入事实即可回放选择；不保存整棵树的重复文本日志。

## 并发、失败与退出

- controller 通过单一进程锁串行选择，任务插入与领取使用SQLite事务，随后才交给 worker。纯函数本身不能防止两个调用者同时抢到同一节点。
- `pending` 中同候选的任一评估或扩展都会暂时排除该候选；正在扩展的节点计入扩展数量。不同节点仍可并行，不锁住整棵家族树。
- 初始节点没有样本时先运行普通评估。工程失败不记为导航零分，也不生成新的演化节点；任务重试与修复由 controller 处理，有效导航失败才进入搜索统计。
- 保存的低分版本保持 `active` 就能被再次探索；`retired` 是明确暂停调度，不是“分数低自动淘汰”。已退役节点的历史结果仍贡献给同 scope 祖先统计；恢复只需显式改回 active，没有审批链。
- 无 artifact、退役或正在运行的节点不被选择；没有可执行动作返回 `None`，controller 不因此付费唤醒 Codex。重复 ID 或家族循环属于输入错误，直接报出具体原因。
- 此策略不决定任务成功、不读取 holdout 答案、不批准候选晋级，也不自动改动已冻结的试验。项目沿用固定对照；DEV 自适应结果只能指导下一项工作。

## 验证与限制

旧分 scope 搜索测试已退役；当前使用 `pnpm test:self-evolution tree` 验证共享算法树。原测试范围包括冷启动、深层家族证据、真实随机采样、零分分支探索、scope/model 隔离、无效输入与 holdout 排除、重放去重、pending 占位、退役保留、预算边界、确定性和不修改输入。

这些是策略正确性测试。尚未以新的 GPU 导航轮次证明 HGM 启发的搜索优于轮流评估、随机扩展或其他策略。本次修改不启动新的云端实验预算，也不将旧轮次重算为新策略的成功证据。
