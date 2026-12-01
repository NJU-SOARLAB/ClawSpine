# 执行容量：8 卡起点与按证据调整

用户指定的参考起点是每份作业 8 GPU、每卡 32 个任务，总活动窗口 256。
资源查询确认不足时，Controller 按 4 GPU / 128、2 GPU / 64 降档。
站点同时使用的总 GPU 上限仍为 64，与单份作业容量分别控制。

配置源为 `~/.config/clawspine/system.toml`：

```toml
[evolution.scheduling]
gpus_per_job = 8
episodes_per_gpu = 32
fallback_gpus_per_job = [4, 2]
batch_size = 256
provider_limit = 256
review_after_jobs = 2
```

这表示调度目标，不是显存容量认证。当前原生执行器仍为独立驻留进程，不是
原型的静态状态复用。每批实际任务少于窗口时只运行已有任务，不复制 benchmark
题目补足窗口。比如本轮每个 benchmark 完整 DEV 只有 24 题。

测量覆盖也使用这份容量计划。`tree-plan` 和省略 `--target` 的 `enqueue-stage`
取 `active_episodes`、`batch_size`、`provider_limit` 的较小值，推进下一波尚未派出的
固定 DEV。窗口能容纳剩余全集时直接补齐，不再另用旧的 6 题起点。本轮 8 卡／256
参考窗口下每域目标为完整 24 题；已测 6 题的版本只追加未测的 18 题。

Controller 在派工前结合普通池、其他分支、模块开销和提供方压力选择容量。
小窗口可以分阶段筛选，也可以显式指定更大 `--target`，在同一作业内分波执行，
减少重复部署。新重模块的开销验证、资源竞争或研究价值可支持较小测量范围，
但应留下原因和复查时机；资源充足时不机械沿用小样本。参考窗口不是实际并发认证。
基线完整义务与 selection 封存不受此策略影响，已失败或取消的题目仍由原恢复入口处理。

## 执行与复查

`capacity_policy.py` 读取统一 TOML；`tree-plan` 和 `enqueue-stage` 使用同一选择。
实际派工同时记录 GPU 数、总窗口、每卡容量、provider 上限和 batch size，避免
只把总窗口写成 256，却被旧 `episodes_per_gpu=4` 静默截断。冻结科学条件仍使用
已有 `tree_scientific_v1` 的调度字段分离，不改 GPU foundation、模型或已开跑 trial。

Controller 的容量操作：

```sh
python -m tools.self_evolution --root RUN native-tools capacity-status
python -m tools.self_evolution --root RUN native-tools capacity-plan \
  --candidate CANDIDATE --gpus-per-job 4 \
  --reason '普通资源池不足8卡' \
  --resource-observation '查询时间、集群、实际可分配卡数与证据来源' \
  --module-overhead '当前本地模块的实际驻留/推理开销及仍未知的部分'
```

省略活动窗口时按参考每卡 32 计算，批量和 provider 并发随窗口缩放。已有模块
开销或 provider 压力可以通过 `--active-episodes`、`--batch-size`、`--provider-limit`
分别调整；`--evidence-task` 可以重复引用实际执行证据。降低参考卡数必须记录
新的资源观测。每个候选单独保存计划，不盲目继承父版工作点。

默认两个已执行作业结束后标记 `review_due`；增加 SAM、检测、分割、空间记忆
等模块或更换硬件时也应复查。Controller 判断吞吐、有效率、慢尾、初始化/收尾、
显存余量和云端等待。无法确认新模块驻留成本时先做独立的资源探针；不把未知当零。
模块更耗算力不代表算法更差，应结合导航质量和时间成本评价。

一次 RPC 超时只能支持临时降档假设，不应形成永久 2 路上限。到期复查保留上次
容量，不自动冒险扩容，也不强迫派出无价值任务。资源恢复且证据允许时，Controller
安排恢复探测并记录下一计划。所有变化只作用于后续派工，已有测量和失败保持原样。

## 事实与验证边界

每次 Controller CLI 输入和 Dashboard 同源 API 都含 `execution_capacity`，包括
参考目标、候选计划、复查状态及最近执行耗时/有效样本/实际峰值并发/provider事实。
当前冻结 worker 没有自动收集 GPU 显存峰值，所以该字段明确为未知；这套软机制
要求 Controller 实测，而不根据目标并发伪造硬件余量。没有新增独立常驻 agent。

CPU 回归覆盖真实 Store 派工到 NativeBridge 参数、8 卡/256 不被旧每卡上限截断、
4/2 卡按比例回退、配置与容量决策变化使旧 tree-plan 过期、到期复查不强制扩容、
既有任务不可改写和用户总 GPU 上限。这些不是 256 个真实导航实例的性能验收。
覆盖策略另验证树计划与直接派工的一致性、资源收缩后的部分测量、容量恢复后的
未测项补齐、旧记录与失败不重跑以及基线不会随窗口缩小。

本次发布与送达证据保存于 `ClawSpineEvolution/capacity-policy-20261001/`。

实际发布已完成。北京时间 2026-10-01 01:29:55，原 Controller session 的 CLI
用户输入已收到新规则与 `execution_capacity.reference`（8卡、每卡32、总256）；
源码、原deadline、GPU foundation和历史测量身份核验通过。详见上述证据目录的
`activation-verification.json`。本地模块内存仍需实测，不据此次配置发布宣称256实例并发验收。

2026-10-01 04:57:34 北京时间，资源自适应 DEV 覆盖已实际送达原 Controller 会话；
运行版本为 `a4f53e7cfe95a16fb9b1-25b6c2bc`，加载文件哈希、历史、任务定义、固定
GPU foundation 及追加后的 19:15:23 截止均通过核对，统一 `doctor` 正常。
这次合并了 Controller 独立准备的普通工程模型路由和 SIGTERM 投影锁修复，避免
并行发布旧源码回退新策略；合并后的 181 项相关检查通过，日常核心集合没有扩大。

真实派工验证：新历史视觉候选不指定 `--target` 即得到两份各 24 题、8 GPU 的 DEV
计划，前置冒烟正常保留。该原版本随后在冒烟出现 Cordis `Invalid effect`，没有模型
执行或计分，失败与释放记录保留。Controller 修复到独立 RGB/metadata r10 版本，
两版共四份 DEV 均为各域 24 题、8 GPU；04:58 时四个新冒烟正在运行，尚不声称
新完整分数或实际加速已经测得。

发布期间为保留现有长 CPU 工程，保存其完整工作目录和会话记录，确认本地进程释放，
在新发布后启动依赖该发布的接续工作项；没有改写已计分试验。完整证据位于
`/home/user/develop/ClawSpineEvolution/adaptive-coverage-20261001/`，包括
`activation-verification.json`、`first-full-dev-dispatch.json`、
`first-full-dev-smoke-result.json` 和 `engineering-continuation.json`。
