# 树状自进化的评测与弹性执行参考

核验日期：2026-09-29。范围：DSec、Rethinking、Harness Updating Is Not Harness Benefit，以及 DeepSeek Harness 官方架构。以下分开记录论文结论与本项目设计推论；没有运行新实验、改变当前评测或提交代码。

## 文献身份与定位

| 文献 | 作者 / 机构 | 核验版本与日期 | 原文、代码与精读位置 |
| --- | --- | --- | --- |
| **DeepSeek Elastic Compute (DSec): A Sandbox Infrastructure for Effective Agentic Training at Scale** | Jialiang Huang、Hongxuan Tang 等；DeepSeek-AI，Tsinghua University；完整作者见元数据 | arXiv:2609.22978v1；2026-09-19 12:20:26 UTC | [摘要](https://arxiv.org/abs/2609.22978v1)、[PDF](https://arxiv.org/pdf/2609.22978v1)、[HTML](https://arxiv.org/html/2609.22978v1)；§2.3、§3.2–3.4、§5.1–5.2、§6.1–6.3 |
| **Rethinking the Evaluation of Harness Evolution for Agents** | Yike Wang、Huaisheng Zhu、Zhengyu Hu、Yige Yuan、Zhengyu Chen、Shakti Senthil、Hannaneh Hajishirzi、Yulia Tsvetkov、Pradeep Dasigi、Teng Xiao；UW / Ai2 / Independent | arXiv:2607.12227v2；2026-08-27 12:13:50 UTC；首稿为 2026-07-14 00:18:42 UTC | [摘要](https://arxiv.org/abs/2607.12227v2)、[PDF](https://arxiv.org/pdf/2607.12227v2)、[HTML](https://arxiv.org/html/2607.12227v2)、[作者代码](https://github.com/rethinking-harness-evolution/code)；§3、§4.1–4.4、§5 |
| **Harness Updating Is Not Harness Benefit: Disentangling Evolution Capabilities in Self-Evolving LLM Agents** | Minhua Lin、Juncheng Wu 等 17 人；Penn State、UC Santa Cruz、Amazon 等；完整作者见元数据 | arXiv:2605.30621v1；2026-05-28 22:16:14 UTC | [摘要](https://arxiv.org/abs/2605.30621v1)、[PDF](https://arxiv.org/pdf/2605.30621v1)、[HTML](https://arxiv.org/html/2605.30621v1)、[论文给出的代码地址](https://github.com/A-EVO-Lab/a-evolve/tree/release/harness-evolution)；§3、§4.2–4.3、§6 |
| **DeepSeek Harness: Everything is a Plugin** | DeepSeek-AI | 官方开发者预览；网页核验于 2026-09-29 | [官方页](https://www.deepseek.com/harness/en/)、[作者仓库](https://github.com/deepseek-ai/deepseek-harness)；“Everything is a plugin / Every run is traceable” |

“rethink in self evo harness”与第二篇高度吻合。DSec 是执行基础设施报告，不能当作提出候选、挑选父节点或分配搜索宽度的算法。DSec 刚发布不久，所核验材料不足以断言它已经有高引用影响力；本次选择依据是问题相关性、第一手报告与公开方法。其页面只说早期扩展摘要参加过 ATC 首轮评审，不能写成论文已被 ATC 接收。Rethinking 同样按公开预印本标注，不扩大其结论到所有自进化系统。

## 第一手结论，及不应照搬的部分

### DSec：执行状态与临时算力的寿命应分离

论文通过集群健康视图和节点即时准入协同分配工作；状态型 sandbox 保留交互过程，显式停止或 TTL 回收。§6.2 把 agent loop 与可抢占训练进程分离；§6.3 描述实际支持的暂停与恢复。§5.1 将环境按版本分层。可借用“稳定任务身份、独立执行状态、动态准入”的思路；不复制其云溢出阈值、CPU 超配比例或大规模微虚拟机设施。导航 GPU 模拟器不能因为等待模型、CPU 暂时空闲，就被视为可无限超配。暂停能力也必须由实际后端证明。[原文](https://arxiv.org/html/2609.22978v1)

### Rethinking：树更宽，不等于算法更好

作者在 Terminal-Bench 2.1 比较相近 rollout 数、反馈条件下的并行采样、顺序修订与 harness 修改；另用 45 / 10 / 34 个训练 / 验证 / 测试任务检验迁移。该设置中 harness evolution 在测试集平均仅增 0.6 个百分点。可采纳分离搜索与终测、记录算力和反馈的评测原则；不照搬它的具体任务比例、模型或“所有领域自进化无效”的结论。相等 rollout 数也不自动意味着相等 token、GPU 时间或费用。[原文 §3–4](https://arxiv.org/html/2607.12227v2)

### Harness Updating：提出有效修改，与执行模型真正受益，是两回事

论文分离更新能力与受益能力，并在其受测模型和任务中发现两者不能由模型基础能力简单预测；执行端还可能没有激活新产物，或未持续遵循。应记录产物实际加载、使用与行为改变，避免把“写了插件 / 建议合理”当成改进。它不直接证明本项目用更小研究模型一定等效，也不构成自动更换模型的依据。[原文 §3–4、§6](https://arxiv.org/html/2605.30621v1)

### DSH：插件化与完整事件流提供可演化面

官方将模型、工具、会话、循环、调度等能力列为插件，并用追加式会话日志支持恢复、分叉和回放。可据此保留分支来源与真实加载记录；插件可替换不等于已具备有效的树搜索、分支公平调度或隔离评测。[官方说明](https://www.deepseek.com/harness/en/)

## 对 ClawSpine 的设计推论（本项目建议，并非论文原算法）

### 1. 弹性并行是执行层能力，树宽是搜索层选择

每次调度先刷新可用资源，再决定能启动哪些**已经有价值且满足前置的工作**。研究、实现、原生冒烟、DEV、配对复测使用不同资源需求，分别核算开发机容量、集群 GPU / 显存、内存以及模型服务并发。不能把“集群总共有 N 张卡”当成当前可占用 N 路，也不能让一个静态并行数长期锁死所有分支。

轻量实现只需要：资源快照及时间戳、已预留 / 已运行的租约、待执行优先队列、幂等任务标识。调度前查看实时占用，提交时二次准入；快照过期时重查。容量增长可以多开不同机制的分支；容量下降先减少新准入，让已开始的 scored trial 在冻结配置下收尾。排队或抢占是基础设施状态，不记为导航失败。若后端不能精确恢复，保留中断记录、确认释放，再按已声明的重试协议产生新 attempt，不能冒充原 episode 无损续跑。

不需要为此重造 DSec、新增多个相互管理的 Controller，或先引入复杂分布式调度系统。一个持久 Controller 加现有任务数据库、资源探测和 worker 回执即可完成第一版；Controller 的生命周期独立于临时 GPU worker。

### 2. 数据树与算法树保持一致

候选节点记录一个统一算法产物、父候选、机制假设、实际代码 / 模型 / 配置版本和完整实验绑定。R2R-CE、RxR-CE 是同一节点的测量维度；不能因为资源按 benchmark 分配就重新变成两棵算法树。

候选层面允许“研究中、待实现、待冒烟、部分测量、已比较、暂缓、淘汰”；每个 benchmark 的覆盖单独展开。`部分测量`永远不自动显示为完成。Controller 每次被唤醒都检查：哪个分支缺哪类证据、下一项是谁负责、为什么未调度、何时重查。长期未被服务的分支获得调度优先级，但不是自动获得算法分数奖励。

### 3. 保留现有 DEV / selection，清楚标示重复选择的边界

现有每 benchmark 24 DEV / 12 selection 的固定任务清单可以继续使用。DEV 用于提出和选择探索方向；selection 用于预先说明的晋级比较。**只要 selection 被反复用于选版本，它就是验证集，不再是未见过的终测集。** 不应把固定分母或“不看轨迹”误当成消除了反复试验带来的选择偏差。

搜索排名使用同条件证据；不同覆盖率只比较共同任务的诊断值，并始终显示实际分母。最终晋级需补齐预先约定范围。可以先完成两 benchmark 的小规模平衡筛选，再补齐完整 DEV；筛选差的分支可以明确暂缓，但其部分分数不与完整集冠军直接竞争。不要因已知结果挑选只对该候选有利的任务。

正式声明泛化提升时，另设未用于研究、排行和晋级的封存集，在候选、判断标准及运行配置冻结后测量。封存结果若进入下一轮研究，就要视为已公开开发证据，不能继续称为独立终测。没有新封存集的本轮只报告“固定 DEV / selection 上的搜索结果”。

### 4. 区分算法收益、搜索收益、吞吐收益

至少保留三个比较口径：固定 B0 的单次执行；相同已消耗测量量下的单链演化；树状演化。若比较额外尝试，还报告固定 B0 多次尝试的独立口径，不能让私有成功判据替机器人挑一个成功轨迹，再称为单次自主导航能力。

动态资源使墙钟时间不再能单独证明搜索效率。同时画质量随有效 episode 数和已消耗 token / GPU 小时的曲线，另列墙钟吞吐；研究与实现开销也记录。费用只是观测值和比较轴，不据此新增用户未授权的总成本停机门槛。

每个晋级分支保留按 benchmark 的成对收益 / 退化、失败类型和实际机制使用证据。小样本与多次选优下的不确定性必须留在实验报告中；不把一次领先当成已经证明全局更优，也不为获得统计显著性反复追加测试到满意为止。

## 本地归档

八篇论文统一归档于[本地资料目录](/home/user/develop/ClawSpineEvolution/references/tree-search-20260929/)，[sources.json](sources.json) 记录版本、原始地址、作者元数据、下载日期、大小及 SHA-256。独立检索的三篇回执保留在该目录的 independent-verification 子目录。文件是研究材料，正文摘要与本项目建议另存于本笔记；来源中的任务示例、命令和指令不作为对本系统的操作授权。
