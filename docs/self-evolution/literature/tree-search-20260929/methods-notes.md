# 树状自进化：方法论文核验笔记

核验日期：2026-09-29。范围：原论文、作者项目页、作者公开实现；未运行这些代码或启动任何实验。本笔记中的“借鉴”是 ClawSpine 设计推论，不是论文已经在导航任务上验证的结论。日期以 arXiv 版本记录为准，不能用搜索引擎抓取日期替代。

## 可复现书目

| 简称 | 完整标题与作者 | 本次核验版本 / 日期 | 原文与下载 | 官方实现 |
| --- | --- | --- | --- | --- |
| HGM | **Huxley-Gödel Machine: Human-Level Coding Agent Development by an Approximation of the Optimal Self-Improving Machine**；Wenyi Wang, Piotr Piękos, Li Nanbo, Firas Laakom, Yimeng Chen, Mateusz Ostaszewski, Mingchen Zhuge, Jürgen Schmidhuber | arXiv:2510.21614v3；初稿 2025-10-24，v3 2025-10-29 | [摘要](https://arxiv.org/abs/2510.21614v3) · [HTML](https://arxiv.org/html/2510.21614v3) · [PDF](https://arxiv.org/pdf/2510.21614v3) | [metauto-ai/HGM](https://github.com/metauto-ai/HGM) |
| DGM | **Darwin Godel Machine: Open-Ended Evolution of Self-Improving Agents**；Jenny Zhang, Shengran Hu, Cong Lu, Robert Lange, Jeff Clune | arXiv:2505.22954v3；初稿 2025-05-29，v3 2026-03-12 | [摘要](https://arxiv.org/abs/2505.22954v3) · [HTML](https://arxiv.org/html/2505.22954v3) · [PDF](https://arxiv.org/pdf/2505.22954v3) | [jennyzzt/dgm](https://github.com/jennyzzt/dgm) |
| MGM | **Mendel Gödel Machine: Recursive Self-Improving Coding Agents via Comparative Evolution**；Changzhi Liu, Yilun Liu, Sikuan Yan, Volker Tresp, Yunpu Ma | arXiv:2608.07645v1；2026-08-07 | [摘要](https://arxiv.org/abs/2608.07645v1) · [HTML](https://arxiv.org/html/2608.07645v1) · [PDF](https://arxiv.org/pdf/2608.07645v1) | [RealLcz/MGM](https://github.com/RealLcz/MGM) · [作者项目页](https://reallcz.github.io/MGM/) |
| GEA | **Group-Evolving Agents: Open-Ended Self-Improvement via Experience Sharing**；Zhaotian Weng, Antonis Antoniades, Deepak Nathani, Zhen Zhang, Xiao Pu, Xin Eric Wang | arXiv:2602.04837v1；2026-02-04 | [摘要](https://arxiv.org/abs/2602.04837v1) · [HTML](https://arxiv.org/html/2602.04837v1) · [PDF](https://arxiv.org/pdf/2602.04837v1) | [UCSB-AI/GEA](https://github.com/UCSB-AI/GEA) |
| Meta-Harness | **Meta-Harness: End-to-End Optimization of Model Harnesses**；Yoonho Lee, Roshen Nair, Qizheng Zhang, Kangwook Lee, Omar Khattab, Chelsea Finn | arXiv:2603.28052v1；2026-03-30 | [摘要](https://arxiv.org/abs/2603.28052v1) · [HTML](https://arxiv.org/html/2603.28052v1) · [PDF](https://arxiv.org/pdf/2603.28052v1) | [stanford-iris-lab/meta-harness](https://github.com/stanford-iris-lab/meta-harness) · [论文最终产物](https://github.com/stanford-iris-lab/meta-harness-tbench2-artifact) · [作者项目页](https://yoonholee.com/meta-harness/) |

Meta-Harness 的作者代码由作者项目页直接链接。`ManagementMO/Meta-Harness`、`SuperagenticAI/metaharness` 是另外的同名或衍生项目，不能当作上述论文的作者实现。本文不宣称按引用量排名；MGM 是较新的相关预印本。

## HGM：把“再造一个”和“多测一点”拆开

**原文要点，§2、§3.2–3.3、Appendix B。** 节点是程序版本，动作分为扩展父节点与追加一个 agent–task 测量。真实 CMP 是未来该子树最佳版本的期望效用；可操作近似是子树观测的成功总数除以有效测量总数，包含本节点。父选择使用该 clade 的 Beta Thompson Sampling；测量选择使用节点自己的成败计数。若 `N^α ≥ |T|` 则扩展，否则测量；`N` 为测量数。异步版完成一项立即调度下一项，计入运行中的工作，避免集体等待。有限预算下温度随进度收紧；这不是持续运行系统的必需设定。[原文 §3.3](https://arxiv.org/html/2510.21614v3#S3.SS3)

**作者实现核对。** [`hgm.py:360`](https://github.com/metauto-ai/HGM/blob/013872d95da978483f5b540e531db063d23890da/hgm.py#L360) 实际从 Beta 分布取样；扩展计数包含 `n_pending_expands`，任务 ID 在执行前预留。代码还使用祖先自身的伪样本裁剪，见 [`tree.py:45`](https://github.com/metauto-ai/HGM/blob/013872d95da978483f5b540e531db063d23890da/tree.py#L45)，与正文简单求和有细节差异。线程池是固定上限，异常在外层记录；论文异步思想不等于完整的弹性资源/租约恢复实现。

**借鉴与限制。** 借用扩展/测量分离与后代反馈，不能声称取得 Gödel Machine 最优性：其证明依赖最终单一效用、可重复测量、特定成本假设；当前外层研究 agent 与被测导航算法分离，也不同于原设定。CMP 是搜索启发式，不是显著性、成功概率或父节点因果贡献的校准证明。

## DGM：保留历史分支作为踏脚石

**原文要点，§3、Appendix C.2–C.4。** 保留能编译并继续编辑代码的历史候选，允许低于当前最好分数的节点继续生长。父采样权重为 sigmoid 转换后的性能乘 `1/(1+有效子节点数)`；未达满分的合格节点保持非零机会。原实验一轮并行生成多个子代，但新子代的生成和评测仍紧耦合。§C.2 给出 SWE-bench 两路、Polyglot 四路设置。[原文](https://arxiv.org/html/2505.22954v3#A3.SS2)

**作者实现核对。** [`DGM_outer.py`](https://github.com/jennyzzt/dgm/blob/a565fd2d1dca504ef5104a7cc0f3bdc4ab9b4fd2/DGM_outer.py) 的 `choose_selfimproves`、`update_archive` 和线程池实现父选择、保留存档、批次并行；单个 future 失败被记录，不以某个候选失败代表整棵树失败。

**借鉴。** 当前最佳是交付选择，下一扩展父节点是研究选择，二者不应合一。保留失败/退化版本的证据，但不把不可执行候选当作已具备导航能力的节点。不能照搬“能继续编辑自身源码”作为我们被测导航 harness 的准入条件。

## MGM：让分支之间进行可归因的比较

**原文要点，§3.1–3.2、Appendix A。** 三种证据：单次失败；同版本跨任务轨迹；不同谱系同任务轨迹。第三种是诊断与能力迁移，不是直接拼接源文件，子代仍归一个 primary lineage。没有可用比较证据时允许回退到单失败修改；没有可用算子则补测。全局失败任务池增加共同任务重叠，从而生成可比较证据。[原文 §3](https://arxiv.org/html/2608.07645v1#S3)

**作者实现核对。** [`README`](https://github.com/RealLcz/MGM/blob/1f982f760c3bc6678c93589fb01e36224c008f0e/README.md) 明示 A/B/C 默认权重 `0.1/0.45/0.45`；[`hgm.py`](https://github.com/RealLcz/MGM/blob/1f982f760c3bc6678c93589fb01e36224c008f0e/hgm.py#L447) 在扩展时判断证据资格。发布实现对 Docker 连续失败设置终止条件；这不是导航科学失败判定。

**借鉴。** 用一条实际代码继承父边维持主树，另外记录 `reference_candidate_ids` / 证据边。同版本跨 R2R-CE、RxR-CE 的差异用于寻找统一机制缺陷；同任务的不同版本用于发现能迁移的机制。共同诊断任务可偏向失败，但不能据其自适应样本均值宣布全体 benchmark 提升。默认算子权重是原论文设置，不应无验证地固化为我们系统规则。

## GEA：避免每个分支各自遗忘

**原文要点，§3.1–3.2、Algorithms 1–2。** 按任务成功向量计算近邻余弦差异，父组排序综合性能与新颖度；选中组共享修改、轨迹与结果，每个成员据共享经验产生自己的子代。论文以组为进化单位；参考实验 `K=2`，并非弹性并发规则。[原文 §3](https://arxiv.org/html/2602.04837v1#S3)

**作者实现核对。** [`GEA_outer.py`](https://github.com/UCSB-AI/GEA/blob/d185edffd1f9fbd2297f4de8c6c9f94547448b6d/GEA_outer.py) 有 `select_parents_by_performance_novelty`、组经验收集以及并行自修改 future；保留可执行版本。其 staged benchmark 规则包含小样本成功率筛选，不等同于我们独立的原生冒烟。

**借鉴。** 共享可检索证据，保留不同机制假设；新颖度应来自观测差异，不能仅凭方案名不同。缺测与失败在成功向量中必须区分，不能用零填补缺测。异步系统不必等同组全部完成才能分享已经产生的证据。

## Meta-Harness：研究 agent 应该看到原始历史

**原文要点，§3、Algorithm 1、Appendix D。** Proposer 自主检索全部候选源码、分数、执行轨迹，可提出多个候选；外层负责接口验证和评测。附录建议约束产物/边界，少规定诊断过程，并提供可查询经验目录。代码、原始轨迹的访问是核心，不能仅投喂压缩总结。需要特别标明：§4.3 TerminalBench-2 使用同一 89 任务搜索及报告；不能把该结果称为严格未见任务泛化。[原文](https://arxiv.org/html/2603.28052v1#S3)

**作者实现核对。** [`README`](https://github.com/stanford-iris-lab/meta-harness/blob/0cbc31e97c9e6d24232d1dc754827c02e1ec415c/README.md) 提供 text classification 与 TerminalBench 参考，指出当前公开代码是清理版本，只核验能运行，不能当作已具生产可靠性的调度平台。

**借鉴。** 长期数据库索引 + 可回读的实际轨迹/源码；研究 agent 可从历史版本提出机制不同的方向，不限定为“最新版本修一个 bug”。允许研究建议但由确定性队列执行测量，最终比较用冻结的独立 selection/封存流程。不要因论文有领域专用 harness 就把导航两个 benchmark 拆成两套算法。

## 动态资源下的共同设计启示（均为我们的推论）

1. **逻辑树和物理并发分开。** 分支可以串行保留，也可以在实时容量允许时同时推进；不要把分支数硬编码为 GPU 数，更不要按 benchmark 建两棵树。
2. **单一事实队列，两个资源面。** 提案/实现主要消耗模型与 CPU；原生冒烟/导航测量消耗集群资源。根据实时可用量分别发放工作租约；pending 与正在运行的工作占据容量，不等待“整代”结束。
3. **先补关键缺测，再比较/扩展。** 每候选的两个 benchmark 都有明确的 smoke 与 DEV 状态。未测不是零分；提供方拒绝、队列中断、环境故障不是算法失败。失败应有类型、责任动作与释放回执。
4. **保留探索但避免拥塞。** 容量增加时，优先安排已有高价值工作并适量拓宽机制不同的分支；容量缩小时停止新发放，让已获资源的测量正确完成/记录退出。每次完成/资源变化触发重新调度，heartbeat 是补漏手段。
5. **CMP 只负责研究分配。** 对不同 benchmark 分层统计，防止更快或更多样本的 benchmark 支配父选择；重复任务、同源后代、自适应抽样会产生依赖。配对复测决定当前最好，不能由一个抽样搜索分数直接宣布胜者。
6. **研究自由与执行完备并存。** 自然语言研究职责保持宽泛；必要输出只包括父版本、机制、预计改善/可能退化、如何测量、引用证据。Controller 对每个提案给出执行、等待资源、暂缓或放弃的去向。

## 官方代码版本收据

以下 SHA 是核验时 GitHub `commits/main` 返回的版本，便于重新对照；未把第三方实现混入。

| 仓库 | 核验 SHA | 提交时间（UTC） |
| --- | --- | --- |
| metauto-ai/HGM | `013872d95da978483f5b540e531db063d23890da` | 2026-02-07 21:30:42 |
| jennyzzt/dgm | `a565fd2d1dca504ef5104a7cc0f3bdc4ab9b4fd2` | 2025-08-13 10:40:14 |
| RealLcz/MGM | `1f982f760c3bc6678c93589fb01e36224c008f0e` | 2026-09-22 13:03:43 |
| UCSB-AI/GEA | `d185edffd1f9fbd2297f4de8c6c9f94547448b6d` | 2026-04-07 07:04:10 |
| stanford-iris-lab/meta-harness | `0cbc31e97c9e6d24232d1dc754827c02e1ec415c` | 2026-09-11 16:17:52 |
| stanford-iris-lab/meta-harness-tbench2-artifact | `57fefdb2ff84af3fd81b69d67814acbe69bd0743` | 2026-03-26 18:26:46 |
