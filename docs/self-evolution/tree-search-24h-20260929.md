# 24 小时统一导航树实验｜2026-09-29

**2026-09-30 更新：本轮已按用户要求停止。** 全部59个云作业终态已核对，保留123条有效DEV、B0仅12/72的缺口。此次暴露冒烟语义越界和基线义务缺失，详见[停机审计与新管线设计](pipeline-review-20260930.md)。下文启动记录保持原时点，不表示仍在运行。

本轮由用户明确授权启动，并在启动后追加允许 PRO 6000 类渲染卡、将总 GPU 上限提高至 64。旧两小时实验保持封存。

| 项目 | 本轮绑定 |
| --- | --- |
| 运行 | `tree-search-deepseek-24h-20260929` |
| 开始 | 2026-09-29 23:19:50 Asia/Shanghai |
| 截止 | **2026-09-30 23:19:49 Asia/Shanghai**，未因排障延长 |
| 被优化算法主模型 | `deepseek-direct / deepseek-flash`，官方 `https://api.deepseek.com/v1` |
| 实际模型确认 | 官方 `/models` 返回 `DeepSeek-V4.1-Flash` |
| 外层 | Controller / 实施 Sol high，研究 Sol low，恢复沿用站点 Qwen 配置 |
| 用户总 GPU 上限 | **64**，统一 TOML `evolution.resources.max_gpus`；两个 Dashboard 及准入均已应用 |
| 起始源码 | `d1b814c`，包含独立云执行进程与发布接管 |
| 冻结 GPU foundation | `foundation-613934334e1ef4855f64`，归档 SHA `994f762e507009e439574556e6e3fbf3c39ae21677871a126b35f4470114b42e` |

新数据库、会话、记忆库与账单；未继承旧冒烟或分数。研究允许网络论文检索，原半小时心跳负责进展和异常检查。所有候选保持同一算法源码跨配置的导航任务验证。

## 观察重点

并发记录真实分配设备、活跃 episode/provider 峰值、有效结果产出，以及排队、准备、执行、回收的时序。没有 allocation 时点的数据保持未知；不能把 CI 专用卡算普通池容量，也不从并发数量推断加速倍数。

树记录已提出、已实现和已测分支、父节点选择、多代深度、休眠/恢复及完整比较结果。资源允许时并行尝试不同机制，保留原失败和未测项；不为了树形图凑节点。

实时观察与后续阶段结论由本轮 Controller 写入：

`/home/user/develop/ClawSpineEvolution/runs/tree-search-deepseek-24h-20260929/navigation/reports/concurrency-tree-observation.md`

## 启动阶段事实（截至 2026-09-30 00:18）

- 两域资源/数据预检通过，实际启动 4090 原生冒烟 59714 / 59715，官方 DeepSeek 路由有真实回执。RxR 初始冒烟通过；R2R 因取回了错误的记忆帧而失败，未改判。
- 研究产生两条不同机制，已并行实施并登记为 B0 的两个子候选。其后冒烟仍有未描述观察变化或未实际 STOP 的行为失败，正式 DEV 尚未产生有效结果；后续研究继续。这里没有宣称树搜索已经带来算法提升。
- Controller 自行发现并修复冒烟签名误包含 `preflight_task_id` 的问题。误派的重复冒烟 59716 / 59717 停止，原任务、取消和释放记录保留。
- 被取消但从未执行的测量意图有了受控恢复入口：保持原 task ID、样本预留和规格，仅在等价冒烟已通过时修复取消的重复依赖。已有真实失败或有效结果不能走此路径。
- 生产环境暴露接管请求哈希错误：`render_job` 注入环境变量时浅拷贝修改了子进程内请求对象，导致发布误等待。修复通过生产环境变量场景回归；新执行器深拷贝规格并固定原始请求哈希，旧执行器仅接受可由原 journal 精确重建的两个环境变量变化。
- 为移交旧 Controller，短暂暂停新任务准入，完成版本检查后仅替换旧 Controller 进程。已加载 `3f2aca6a…`；原云作业 59721、原执行进程 427644、原 attempt 1 均保持不变，准入已恢复。未改已运行云作业或冻结 GPU 代码。

接管修复证据位于 `reports/handoff-environment-repair/`，其中保存原配置、检查结果、替换原因以及加载/恢复回执。

## PRO 6000 候选池

集群 API 标签为 `baidu_bj_rtx6000`。单卡探针 59718 的驱动报告卡名 `NVIDIA RPBZZZ6`、显存 97887 MiB；没有把该内部名称直接冒充已确认的商业 SKU。

该任务只申请 1 卡，容器却暴露 8 个 UUID，因此在渲染前停止资格检查并正常释放。之后通过同一任务队列提交明确申请 8 卡的非计分探针 59721，计划核对全部设备的 EGL→CUDA UUID 和两种冻结环境的 RGB-D/释放；没有模型调用，也不产出导航分数。

截至本记录，59721 尚在平台排队，普通 workload 日志报告 `Insufficient cpu` 等调度约束。SDK RTX6000 满 8 卡资源模板请求 80 CPU / 900 GiB 内存；GPU 空闲数并不能保证这个请求能够放置。渲染兼容性尚未确认，不把排队当实际 GPU 使用或验证通过。该检查的后续结果由 Controller 接续处理。

后续收尾：59721 已终态并确认 scheduler release；仍未获得渲染证据，回收因无产物返回 `RESULT_COLLECTION_FAILED`。原排队/失败记录保留，PRO 资格仍未确认，不将它当导航算法失败或实际 GPU 用时。4090 正式测量已开始产出，本轮继续。

## 证据入口

- 运行根：`/home/user/develop/ClawSpineEvolution/runs/tree-search-deepseek-24h-20260929/navigation`
- 启动、模板与模型确认：`/home/user/develop/ClawSpineEvolution/tree-search-24h-20260929/`
- 用户 64 卡变更：运行根下 `reports/resource-policy-changes.jsonl`、`resource-policy-applied.json`
- 原始任务/测量：`state.sqlite` 和各 `attempts/`；Dashboard 从同一运行投影读取。

这是运行中的阶段记录。24 小时结束前不能把局部并发、分支数量或预检结果写成完整实验结论。
