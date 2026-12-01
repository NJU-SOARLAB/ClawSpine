# Benchmark Infra 性能分析｜2026-09-29

## 结论与范围

当前 R2R-CE / RxR-CE 的慢主要发生在原生 DSH 导航闭环等待外部模型响应、重复发送不断增长的多模态上下文，以及按任务持有 GPU 渲染器的执行方式。**不能把这一现象归因于 Habitat 场景渲染慢，也不能据现有采样给出可靠的“作业 GPU 利用率”数字。**在 416 条有完整调用时间戳的历史任务中，导航模型 HTTP 请求累计占任务壁钟的 77.5%；已计时的同状态 RGB-D 获取占 0.81%。独立 GPU worker 微测在一个冻结 R2R 场景执行 100 个转向步只需 0.164 秒，环境构建则需 9.58 秒。完整仿真步进、初始化、网络传输和调度各自的占比仍需分段计时。

本研究没有修改正在运行的自进化任务、候选、评测数据库或成绩。独立短测使用历史冻结 B0、相同 R2R 任务输入和 RTX6000 集群，写入单独 NAS 命名空间。短测是性能探索，不计入 benchmark 分母或导航改进结论。历史样本混合 B0、B1、B2、B3、B4、B5、B7、B13 与不同任务、结果，适合定位耗时组成，不适合直接比较算法版本速度。

## 1. 任务运行时间去了哪里

从当前统一实验本地保存的 458 份原生 receipt 中，筛出状态为 `completed` 或 `timeout` 且有完整导航模型请求时间的 **416 条**（162 completed、254 timeout）。每条任务以 `receipt.started_at → finished_at` 为分母；云端时间是各次导航 HTTP `at → completed_at` 的和；RGB-D 时间是 `input_acquisition.elapsed_seconds`；位姿时间是 `estimated_pose.pose.elapsed_seconds`；记忆时间来自 memory provider usage。统计截至 2026-09-29 04:27 北京时间。记忆、渲染、位姿时间可能与其它阶段重叠，表中比例**不可逐行相加**。请求时长包含网络传输、排队和服务端处理，不能仅称“模型计算时间”。

| 阶段 | 416 条累计 | 占任务总壁钟 | 单任务中位数 | 解释 |
|---|---:|---:|---:|---|
| 原生任务总时间 | 117,845 秒 | 100% | 326.95 秒 | 包含启动、导航、收尾；不含云平台排队 |
| 导航云端模型请求 | 91,330 秒 | **77.50%** | 257.30 秒 | 21,097 次请求；每任务中位 54 次 |
| 已计时 RGB-D 同状态获取 | 952.64 秒 | **0.81%** | 2.19 秒 | 37,469 次采集；**只是渲染/读取链的一部分，不是完整 GPU 渲染比例** |
| 已计时 RGB-D 位姿估计 | 279.57 秒 | 0.24% | 0.52 秒 | 当前 ORB/PnP 部分 |
| 记忆模型调用 | 3,057.30 秒 | 2.59% | 4.88 秒 | embedding / captioner / parser；可能与其它阶段重叠 |
| 首次导航云端请求之前 | 13,186.50 秒 | 11.19% | 31.49 秒 | 启动、环境构建、原生会话等，包含在非导航请求时间内 |
| 其它非导航请求时间 | 26,514.62 秒 | 22.50% | — | 含上面部分、`sim.step`、工具、文件/网络、收尾；尚未完整细分 |

成功完成的 162 条任务，导航请求占其累计壁钟 74.2%；到达 300 秒任务上限的 254 条占 78.7%。这说明结果不是少数异常任务拉高。`completed` 仅表示 native 生命周期完整，不表示导航目标成功。

每任务的导航请求累计发送字节中位数约 **154 MB**；最后一次请求体中位数约 **10.8 MB**，最后一次 prompt 中位数约 **8.75 万 token**（其中缓存约 **8.65 万 token**）。一次任务所有请求报告的图片条目数中位数约 **1,290**，是历史图片在多次请求中重复计数，绝非 1,290 张独立观察。序列化、上传、上下文管理与服务端缓存行为因此是高价值分析点；字节数不能直接等同网络耗时，需加入 request serialization / upload / first byte / decode 时间戳。

Amdahl 估算只用于排序：若不改变任务行为和其它时间、把云端请求时长减少一半，整体速度上限约 **1.63 倍**；单把已计时 RGB-D 获取提速一倍，整体仅约 **1.004 倍**。这是静态推算，不是已实现加速。

## 2. 独立 GPU worker 实测

**直接仿真微测。** 作业 59315 在冻结 B0 的 R2R 单场景上、不调用云端模型，构建 Habitat 环境 9.575 秒，reset 0.0168 秒，100 个交替转向 `sim.step` 合计 0.1638 秒（中位 1.48 毫秒/步，p90 1.67 毫秒/步），额外 20 次 `read_current` 合计 0.2126 秒。输出 RGB 224×224、Depth 256×256。该测试包含当前 env 的步进与路径位置记录，但动作简单、场景单一、没有 DSH/记忆/端到端网络，不能外推全部任务场景；它足以反驳“每个仿真步本身需要数秒”的猜测。

**两条相同输入的探索性执行。** 下表中的每组使用同两条 R2R 指令、B0 与 300 秒任务窗口。模型闭环实际动作数不同，且串行与独占并发作业在时间上重叠、设备亲和性有问题；表中时间**不构成严谨的加速比**。

| 方式 / 作业 | 两条完成壁钟 | native 结果 | 两条动作数 | 渲染器等待 | 可确认的事实 |
|---|---:|---|---:|---:|---|
| 单 worker 串行，59302 | 411 秒 | completed + timeout | 14 + 131 | 近 0 | 第二条耗尽 300 秒任务窗口 |
| 同一作业双进程，原独占锁，59303 | 144 秒 | completed + completed | 21 + 32 | 第二条 79.91 秒 | 两进程并发启动，但 GPU 渲染器生命期锁让第二条等待第一条释放 |
| 双进程，独立 runtime 副本解除生命期锁，59306 | 156 秒 | completed + completed | 48 + 34 | 0 | 两条 RGB-D 均通过当前 CLEAR triage，并有 body release；单次速度未优于独占组 |

作业 59305 原本试图通过 job env 解除锁，但冻结 runtime 的 `runtime.json` 覆盖了该设置；实际仍为 `exclusive`，其中一条 `model_incomplete`。它是无效对照，不纳入上表。作业 59312、59313 是微测脚本路径/配置错误，59315 修复后成功；失败作业没有产出仿真性能测量，记录保留。

当前 `renderer_lease.py` 对 `exclusive` 模式在**整个仿真实例存活期**持有文件锁，包含机器人等待云端模型的空闲期。另一方面，`gpu_transaction` 仅保护同一 job key 下的具体 GPU 操作；不同作业即使落在同一物理卡，也不会共享这个锁。解除生命期锁的两次画面健康不能证明长期、多场景并发没有黑图或错帧。需要重复且覆盖多场景的帧内容/序号/位姿验证。

**GPU 采样与设备归属。** 每秒 `nvidia-smi` 记录中，设备索引 0 的平均 `utilization.gpu` 为串行 0.6%、独占并发 0.9%、解除锁 1.0%，伴随该设备显存增长；索引 1 却在整个采样期报 100% 而仅有 3 MiB 显存。worker 内 `CUDA_VISIBLE_DEVICES` 未设置，`NVIDIA_VISIBLE_DEVICES` 枚举 8 个 UUID，三个作业读出的 8 个 UUID 相同；`sim_env.py` 将 `gpu_device_id=0` 写死。**因此无法把这组设备级读数精确归属到本作业申请的“1 GPU”，也无法排除跨作业争用。** 这本身是当前资源绑定与测量的 infra 缺口，必须先用 scheduler 分配 UUID、EGL/GL 实际 renderer、进程 PID 与 NVML/DCGM 映射修复。显存占用不是 GPU 算力利用率；`nvidia-smi` 的 utilization 是采样窗口内有内核运行的时间占比，不能代表单独作业的完整图形/计算负载。

## 3. 影响速度的具体机制

当前是每批 6 条任务的**串行 episode 复用**，不是同卡并发渲染 batch。75 个完成的 6 条评测批次，作业 attempt 壁钟中位 1,785 秒，p90 2,824 秒；每条原生任务都创建私有 body、记忆服务、DSH 进程与会话。已有 `NativeAdapter` 有可复用服务接口，但 Habitat 任务入口仍按 episode 起完整实例。一次批次前后还有基础文件校验、候选发布、worker 解包/依赖、结果收集等开销，其中一部分已经在批次层复用，进一步收益需先计时。

最有价值的吞吐改造不等于单纯将 `batch_size=6` 加大。批量数只减少提交/启动等摊销，六条依旧顺序执行。真正的吞吐潜力来自让多个**相互独立**的 DSH 会话在等待云端模型时，把同一张 GPU 的渲染时间让给别的会话，并保证每条任务的 scene state、相机、内存、socket、文件、截止和取消仍独立。外部模型请求可以并发，但一条任务内部的观察→决策→动作依赖不能凭 API 名称强行批处理。Habitat 官方提供多环境 `VectorEnv` 和批渲染器，后者能共享图形资产、减少上下文和批量绘制；它针对同步/可收集的多环境画面。我们当前的独立异步 LLM 闭环需要先做设备绑定和调度服务，再判断真实批渲染是否合适。官方功能文档：[VectorEnv](https://aihabitat.org/docs/habitat-lab/habitat.core.vector_env.VectorEnv.html)、[EnvBatchRenderer](https://aihabitat.org/docs/habitat-lab/habitat.core.batch_rendering.env_batch_renderer.EnvBatchRenderer.html)。

还有两个未计时但值得单独测的机制：`sim_env._record_position` 每个原语步都调用 pathfinder 求到目标的测地距离并写轨迹；冻结输入的 `input_acquisition` 实际每次通常有初始观测和一次同状态显式读取。它们可能增加 CPU/GL 同步次数，但现有 0.81% 的已计时采集和微测结果提示优先级低于云端请求与渲染器占有策略。删除健康检查、延后评分或减少公开图像会改变测评条件，必须作为新版本验证，不能在旧成绩上热改。

## 4. Infra 改造方案与顺序

| 顺序 | 改造 | 预期作用 | 验证与边界 |
|---|---|---|---|
| P0 | 每阶段单调时钟埋点：作业排队、输入发布/校验、解包、场景构建、DSH/记忆启动、图像 draw/readback、`sim.step`/pathfinder、编码、模型序列化/上传/首字节/完成、工具、评估/释放；附 episode、job、版本与设备 UUID | 把 22.5% 非导航请求时间拆开，避免错投优化 | 不改变 actor 观察；抽样检查时钟与事件对齐、无秘密数据 |
| P0 | 真正绑定卡：在 worker 内取得 scheduler 分配 UUID，验证 CUDA/EGL/GL/Habitat 对同一设备，明确 `gpu_device_id`，按 UUID 建锁和指标；采集进程级 NVML/DCGM 图形与计算活动、显存、功率 | 修复“申请 1 卡却看到 8 卡且固定 GPU0”的归属风险 | 同节点多作业必须各落到已分配 UUID；不通过即拒绝性能比较，不把 100% 异常读数当结论 |
| P1 | 云端请求瘦身与异步并发：对历史图像做去重/引用，按需保留最近关键帧，记录 payload bytes、缓存命中、p50/p95 延迟；跨 episode 设有界并发与 API 限流 | 针对 77.5% 主项和末次约 10.8 MB 请求 | 不删冻结观察或隐含改写原任务；新的上下文策略是新算法/评测条件，须做成对 DEV/selection |
| P1 | 服务生命周期复用：一次批次共享只读 DSH runtime、代理和解包/依赖，episode 仍独立 session、记忆、body、socket、输出；按场景缓存只读资产 | 减少首模型请求前约 31.5 秒中位耗时和批次开销 | 对比首条/后续条 startup，检查跨 episode 泄漏、停止及释放，冻结源码 hash |
| P2 | 同卡 renderer 调度服务：单 GPU owner 管理 GL context，独立实例提交带 episode/frame ID 的渲染请求；只锁实际 GPU transaction，模型等待期间不持有生命期独占锁；按公平队列和截止调度 | 利用外部模型等待期承载多条独立闭环 | 先 1→2→4 实例；复测历史黑图条件，逐帧校验内容/序号/位姿/设备，失败自动退回独占模式；不能把 `unrestricted` 直接上线 |
| P3 | 评估 Habitat 多环境/批渲染、同场景资产共享及可选 GPU 图像处理 | 在 P2 之后减少上下文切换和资产重复装载 | 用实际异步请求到达模式测吞吐和 VRAM；如果同步等待最慢 agent 或增加延迟则不采用 |

**先做 P0。** 仅凭一次两任务试验无法定并发度，也不能据 0.81% 把全部渲染相关工程删掉。推荐在独立开发版本对每个 benchmark 至少取 20 个固定 DEV 任务，使用相同版本与任务集合，单卡顺序运行独占 1、受控并发 2/4，重复 3 次并记录实际动作数、模型调用数、图像大小、任务有效率、成功率、每卡每小时有效任务数、p50/p95 任务时长、黑图/错帧数、释放率及 provider 限流。候选不与当前自进化计分混用；评测条件变化重新冻结。只有帧与资源完整、有效率不退化且吞吐改善可重复时，才逐步提高默认并发。

**收益判断。** 目标应是“单位 GPU 小时产出多少有效、可比较的 episode”，同时报告导航质量、Token 和端到端时延。把云端请求时间与其它 episode 重叠，可能明显提高 GPU 吞吐，却未必减少单条任务的 300 秒体验；减少模型请求数/大小可能同时改善两者，但会改变 agent 行为，需要共同算法版本的双 benchmark 结果支持。当前证据支持优先研究这两条路径，不支持宣称已经得到确定的倍数收益。

## 证据与复核

- 历史原始样本：`/home/user/develop/ClawSpineEvolution/unified-navigation-20260928/navigation/attempts/*/remote-output/episodes/*/native-evidence/{receipt.private.json,body-trace.private.jsonl,provider_usage.jsonl}`；任务与 job 状态为该 run 的 SQLite 只读快照。任务统计只选择有完整导航模型请求时间的 416 条。
- 独立输入与脚本：`/home/user/develop/ClawSpineEfficiency/20260929/`；原始 GPU 采样、短测 receipt 和微测结果：`/data/nas_ray/home/user/ClawSpineEfficiency/benchmark-speed-20260929-d13aabdf/`（通过 `dev_A800` 只读）。完成作业 59302、59303、59305、59306、59315；失败设置作业 59312、59313 保留日志。
- 冻结基础为 `foundation-proxy-buffer-v9`，独立解除锁副本仅把 `NAVIGATION_RENDERER_CONCURRENCY` 改为 `unrestricted`（变更记录 `foundation-delta.json`）；本地当前工作树与历史 worker 源码可能不同。所有短测均未加入正式评分。
- NVIDIA 关于 GPU utilization 采样含义：[nvidia-smi 文档](https://docs.nvidia.com/deploy/nvidia-smi/)。


## 5. 单卡归属修复与复测（2026-09-29 13:28–13:58 北京时间）

用户要求先解决设备归属再复测。RTX6000 单卡诊断作业 59494/59495/59506 发现：任务声明申请 1 GPU，容器却暴露 8 个 UUID、8 个 `/dev/nvidia*` 设备，`CUDA_VISIBLE_DEVICES` 为空；`NVIDIA_VISIBLE_GPUS_UUID` 与 `NVIDIA_VISIBLE_GPUS_SLOT` 也分别列出全部 8 个设备。平台 API 仅返回 `num_gpus=1`，未给出该任务独占的 UUID。尝试在独立诊断中将 CUDA 可见设备收窄到一个 UUID，Habitat EGL 报“unable to find CUDA device 0”；改用物理索引 4 仍无法建立上下文（作业 59503/59505）。因此不能通过任务代码猜测 RTX6000 的独占卡；该集群上的归属问题仍需平台提供单卡隔离或明确的 UUID/slot 映射。

同一北京 NAS 的 4090 集群提供了可验证的单卡容器：作业 59507 的 `NVIDIA_VISIBLE_DEVICES`、`NVIDIA_VISIBLE_GPUS_UUID` 和 `nvidia-smi` 都只含同一个 UUID。作业 59508 在该唯一设备上构建 Habitat、执行 100 步及 20 次 RGB-D 读取，显存从 1 MiB 增至 1,998 MiB。基于此，新建独立冻结运行时：bootstrap 在启动前要求恰好一个可见 UUID、`nvidia-smi` 唯一索引 0 与其一致；Habitat 实例再次核对并写入 UUID/PCI 回执。多卡或身份不一致时直接拒绝性能测量。源码变更位于 `habitat_bootstrap.py`、`sim_env.py`、`suite_env.py` 与 `renderer_lease.py`；已在独立 foundation 中实际运行，未部署到正在进行的自进化实例。该修复使本次 4090 测量可归属；它不会自动修复 RTX6000 平台暴露 8 卡的问题。

三组复测使用相同 B0、两条 R2R 输入和每条 300 秒窗口。串行与双进程独占锁使用同一冻结代码；解除锁组仅将 `NAVIGATION_RENDERER_CONCURRENCY` 改为 `unrestricted`。每组作业只看到一个 UUID，worker 与 Habitat 的 UUID、PCI 地址一致；每秒采样只含这一设备。三组在不同 4090 物理卡上运行，且模型动作数各异，以下表格是实测条件与结果，不是算法或并发策略的确定加速比。

| 组别 / 作业 | 可归属 GPU UUID（尾段） | 两条总壁钟 | GPU 利用率采样均值 / 非零样本 | 峰值显存 | 原生终态、模型请求、动作数 | 渲染器排队 |
|---|---|---:|---:|---:|---|---:|
| 串行 / 59511 | `…ab62f` | 153 秒 | **1.11% / 5.9%** | 1,998 MiB | `model_incomplete` 2次/0步；`completed` 25次/42步 | 近 0 |
| 同卡双进程，独占锁 / 59512 | `…f3143` | 164 秒 | **1.11% / 7.9%** | 3,044 MiB | `completed` 13次/21步；`model_incomplete` 2次/0步 | 一实例 **65.13 秒** |
| 同卡双进程，解除生命期锁 / 59514 | `…ff38` | 352 秒 | **0.98% / 6.0%** | 3,993 MiB | `completed` 11次/23步；`timeout` 62次/169步 | 0 |

三组 GPU 采样中位数均为 0%。所有 6 条原生实例都报告 body release，采集的 RGB-D 帧通过现有 CLEAR triage；这仅证明本轮所见帧未触发粗检，不证明所有并发场景都没有错帧。`model_incomplete` 是被测 agent 未发 STOP 的有效行为记录，不能当成基础设施故障，也不能因它提前结束就声称策略变快。解除锁组的一条任务运行到上限，尽管 GPU 均值依旧约 1%，这与“等待模型为主、GPU 有大量空档”的判断一致。`nvidia-smi` 的平均 GPU 活跃率为该容器唯一可见设备的采样值，仍不是逐进程 SM 占用或成本账单；如需进程级归因，再接 NVML/DCGM 与 PID/UUID 关联。

新证据：独立 NAS `benchmark-gpu-bound-20260929-c3a39e3c`（`dev_A800`），作业 59507/59508/59511/59512/59514；冻结 foundation 在原证据目录的 `foundation-gpu-bound-4090` 与 `foundation-gpu-bound-open-4090`。本地定向测试 8 项、Habitat 回归 141 项通过。下一步仍应先让 RTX6000 worker 获得真实单卡隔离，再在同一 GPU 型号与可比较行为轨迹下增加重复数；不应将此次 4090 的 1% 直接套到旧 RTX6000 账单。

## 6. 多任务渲染与模型请求并发：容量研究（2026-09-29）

用户提出将大量任务一次性准备、渲染并向云端提交大批量请求。这个方向应实现为**多条独立导航闭环的流水线**：每条任务仍须在观察→模型决策→动作→新观察的顺序中推进；不同任务可以在模型等待期间交错使用同一 GPU。可以批量准备场景/只读资产，也可以在多个任务同时需要画面时做渲染微批，但不能预先渲染尚未由该任务模型选择的未来位置，不能将多个任务合并成一个模型上下文或把私有答案传入 agent。

### 提供方容量与现有证据

| 路线 | 官方已公开的规则 | 与本项目的关系 |
|---|---|---|
| 当前 `bailian-token-plan` 的 `qwen3.8-flash` | [Token Plan 团队版 FAQ](https://help.aliyun.com/zh/model-studio/token-plan-team-faq)称并发上限随平台负载动态调整，**没有公开固定请求并发数**；429 可由请求过密或并发触发。个人版[FAQ](https://help.aliyun.com/zh/model-studio/token-plan-personal-faq)仅给套餐建议的 1–8 个 Agent，RPM/TPM 阈值动态且不支持提额。 | 当前确认为 Token Plan 专属北京端点、实际模型 ID `qwen3.8-flash`；现有配置没有可核验的订阅类型/实时额度。不能把个人版建议值或普通百炼 TPM 当成本账号硬上限。 |
| 普通百炼按量北京 `qwen3.8-flash` | [动态限流](https://help.aliyun.com/zh/model-studio/quota-management)保证基线为按月消费档位 **500万/1000万/2000万 TPM**，按账号+模型聚合、软限流；实际值看控制台。 | **这不是 Token Plan 端点的已证实额度**。仅作若改用普通百炼按量通道时的规划参考。 |
| 百炼 `deepseek-v4.1-flash` | 同一[百炼动态限流表](https://help.aliyun.com/zh/model-studio/quota-management)列北京 **120万 TPM** 保证基线。 | 这是百炼托管模型的普通通道条件；Token Plan 上的同名模型并发值仍未知。本轮 benchmark 实际只调用了 Qwen，不能用其 429 记录推断 DeepSeek。 |
| DeepSeek 官方直连 API | [官方限流页](https://api-docs.deepseek.com/quick_start/rate_limit/)列账号级 `deepseek-flash` **2500**、`deepseek-v4-pro` **500** 个同时请求，跨 key 合并计算，超出返回 429；[视觉文档](https://api-docs.deepseek.com/guides/vision/)说明 `deepseek-flash` 接受图片。 | 这些是 `api.deepseek.com` 官方模型 ID 和通道，**不是**百炼 `deepseek-v4.1-flash` 或本项目现有 Token Plan 路由的配额；切换模型/供应商属于新的冻结评测条件。 |

从当前统一实验保留的 458 条原生 receipt 读取到 **21,679** 次 Qwen 请求：21,533 次 HTTP 200、1 次上游 HTTP 429、145 次没有完整 HTTP 状态。按请求开始与完成时间交叠，最大同时在途数为 **7**；至少 4 个同时在途的时间约 171 分钟，未观测到 8 个同时在途。一次 429 可能由 Token/请求速率或并发等原因导致，不能反推“上限恰好是 7”。同样，21,533 个 200 只能证明历史负载下多数请求成功，不能证明更高并发可靠。

这 416 条有效结束任务的使用量报告合计约 **11.31 亿**输入加输出 token，平均每次请求 **5.36 万 token**；按各任务原生壁钟合计折算约 **57.6 万 token/分钟/活跃任务**。每任务中位 54 次请求；请求体总和中位约 150 MB，单次最大请求体的任务中位约 8.8 MB、p90 约 20.3 MB。此折算是历史样本的平均负载强度，任务与任务之间的阶段、缓存和动作数不同；并发容量还受其他账号调用、Token Plan 动态限制和 payload 传输影响。若改走普通百炼、假设该负载不变，500万 TPM 基线仅约可覆盖 8.7 条同时活跃任务的平均用量；这**不**是当前 Token Plan 的可用任务数。百炼 120万 TPM 基线仅约 2.1 条，亦不能当作 DeepSeek Token Plan 的实际容量。

### 为什么不用异步 Batch API 承载完整闭环

百炼的[批量推理文档](https://help.aliyun.com/zh/model-studio/batch-inference)将其定义为离线 JSONL 提交与异步结果下载，支持 `qwen3.8-flash` 的批量推理，但单条 JSONL 对象**最多 1 MB**、整文件最多 500 MB，多模态媒体需公网 URL。我们现有导航请求常含重复图像和增长的历史，单次请求体任务中位约 8.8 MB；若没有改变请求格式和提供可访问媒体地址，直接移植会触发输入限制。更根本的是下一步画面依赖本步模型选择的动作，不能一次性形成整条任务的 Batch 输入。当前 Token Plan 专属端点是否提供与普通百炼 Batch API 相同的功能/计费也没有证据。可把 Batch API 留给离线标注、轨迹审阅等非闭环任务，闭环执行使用**有界并发的实时请求**。

### 推荐的 infra 形态

在单 GPU owner 下维护 N 个相互隔离的 episode：每个 episode 独立 DSH session、记忆、body、scene state、时间上限、socket 和输出。读取静态场景资产与运行时可共享；渲染请求带 `(episode_id, observation_sequence, source_version)`，先排队再在安全的 GPU owner 线程执行。仅当多个实例同时准备好新画面时才组成小渲染批；设置短等待窗，超过窗口立即单独渲染，避免为了凑批拖慢每条导航。GL context/错误帧校验、取消和释放始终属于对应实例。

模型侧建立按**提供方+实际模型+账号/席位**划分的公平队列，不把不同任务放进同一 prompt。每条任务至多一个依赖中的导航请求；网关记录在途数、请求体 bytes、估算与实得 token、缓存命中、首字节/完成延迟、429/503、Retry-After 和超时。调度同时约束请求在途数、滚动 TPM、RPM 与总请求 bytes；共享账号下其它角色消耗不能当零。收到 429 时按错误类别区分速率限制与额度耗尽，使用有界退避、降低新派单，并保留该任务的原生超时/失败记录；不在计分 trial 中偷偷重试改变结果。

初始试验用**每卡 2 个闭环实例、每模型至多 2 个在途请求**，再独立比较 4、8；这个起点是保守的测量设置，不是供应商公布的限制。只有 GPU UUID 绑定、帧序/画面、独立释放和 provider 429 都健康，且每卡每小时有效 episode 吞吐持续上升，才扩大容量。每级使用相同冻结任务集合和候选，至少重复 3 次，报告单任务 p50/p95 时延、有效任务/卡时、成功率、峰值 VRAM、GPU 活跃率、请求 p95、请求 bytes、TPM 与限流率。必要时先优化重复图像与上下文；仅堆更多实例可能更快撞上云端限流，而 GPU 仍继续空闲。

飞书镜像：[Benchmark Infra 性能分析｜2026-09-29](https://example.feishu.cn/wiki/Gdl6wNZeAigvXXkBHLJcfPfjn4c)，以 `soarlab --as user` 创建于用户指定 Wiki 节点下；正文回读 revision 2、3 张表及关键数字通过。
