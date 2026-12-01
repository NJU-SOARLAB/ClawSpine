# 已验证起点与可修改经验（初版 2026-09-15）

这份记录只保存会改变下一轮决策的信息。完整原始结论见
[两卡报告](../../../docs/benchmarks/parallel-rsi-20260915-report.md)。不要把它改成
通用任务执行指令，也不要用新代码覆盖历史版本的结果。

## 这次确实走通了什么

外层在开发机准备代码/runtime/公开缓存 seed，经共享 NAS 提供给百度 RTX 集群。
job **49765** 做真实单卡 Isaac GPU 场景/传感器检查；job **49793** 在同一个
worker node 的**两张不同 RTX 4090**上跑两个独立 DSH/Isaac 试验。

- 主库 `3e961ddb9e7d913dd818f2611fe40c44f77afb78`，旧平台
  `3f05a7b7d75b1ddaf210ee1e1bf769709d5f20ad`，DSH alpha.1；当时是 sibling 布局。
- API 实际模型 `deepseek-official/deepseek-flash`，不是从产品名推断 weights ID。
- Galileo Lab、G1/Homie V2、上肢 joint position + 下身速度、无 VLA；
  robot sensors 与第三人称可见，privileged scene 信息不可见，同步仿真。
- 两次均只有同一句搬箱子目标，各 300 秒上限；不是两种任务，也不证明导航多样性。
- **2/2 模型与观测接通、1/2 物理闭环、0/2 搬运成功。** 两个实例均独立收尾。
- Scheduler 总时间约 13m56s，2 卡约 0.464 GPU-hour，包含准备/初始化；
  不据此推断多节点 scaling 或稳态吞吐。

结果位于旧共享 NAS 的
`releases/clawspine-galileo-flash-20260915-r3/results/`，汇总为同 release 的
`summary.json`。旧 release 不修改，不复用 trial ID 覆盖重跑。

| 实例 | 真实变化 | 下一轮有用的结论 |
| --- | --- | --- |
| rank 0 / `2492326fb7553516` | 写了 IK、感知和两个 Python LR；12 次身体 admission、437 控制步；300 秒 timeout；箱子未移动 | 能自编模块且真的执行，但模块调用≠任务完成。检查 IK/观测/物理反馈，不虚报“几毫米基座漂移”为导航 |
| rank 1 / `7823329c0bb0b063` | 写了插件；工具 schema 中 `required: true` 导致下次模型请求 HTTP 400；无身体 admission | `settled` 是 native turn 结束，不是成功或保守拒绝。先区分原生工具契约缺陷与算法能力 |

rank 1 读到的预置插件例子本身还缺 `output`。这是外层基础设施责任。
该例子及真实 native-registry 测试在试验结束后修复；**没有因此重算成绩**。
当前上下文已说明标准 JSON Schema 的 required 数组、output schema/render、
Code Mode 空参数 `{}`、检查实际返回结构。后续对新故障做最小修正，不堆全局门禁。

## 初始探索成本：下次怎样省掉

先查看已准备的 NAS 文件，而不是重新下载/搭建。以下路径均相对于
`/data/nas_ray/home/user/develop/ClawSpineCluster`，是本次记录的可复用线索；
后续先检查存在性/身份，不把路径名当作永久有效保证：

| 已准备内容 | 历史位置 / 身份 |
| --- | --- |
| Arena + 完整 Lab source/apps | `staging.JQHxjhLP/arena`；Arena `aad4f25f44cc439c363c2b60f1fd170dfd10d2a5`，Lab `5528d986d8909825a29f3c97656108abf054a261` |
| Node 24.15.0 | `staging.JQHxjhLP/node24/bin` |
| 验证过的辅助包 overlay | `staging.JQHxjhLP/python-overlay-v3`；包含 zmq/msgpack/tenacity/termcolor/lightwheel_sdk，原 runtime 的 Torch/USD 不替换 |
| 公开资产 seed | `asset-cache-seed-20260915`；193 文件、1,446,261,470 bytes；保留 producer/consumer SHA 验证记录 |
| 旧批次来源、task 和汇总 | `releases/clawspine-galileo-flash-20260915-r3/{release,batch,summary}.json` |

这些 runtime/资产可能仍适合复用；旧 alpha.1 的源码/构建输出则不能直接冒充
现在是 rc.2 + 统一仓库版本。版本化 overlay 的目标是避免每个 worker 临时补包，
不是禁止未来更换 runtime。不要复制整个 staging 树或历史 Git refs 当作候选。

| 当时卡点 | 留下的可复用路线 | 不应该推导成什么 |
| --- | --- | --- |
| 私有 GitHub / Central checkout 未就绪 | 开发机先准备精确 NAS mirror/foundation，LFS bytes 到位；版本化路径 | 不要求所有站点都离线镜像；不声称找到了未公开的 Central 内部根因 |
| 开发机默认 Isaac 5.0，目标是 5.1 | 检查实际解释器和少量必需 import；复用已测 510 env/overlay | 不能从环境名或目录存在推断正确 runtime |
| 缺 `pyzmq`、`lightwheel_sdk` | 轮前准备版本化辅助包；不要在宝贵 task budget 里临时 pip 整套训练栈 | 不为一个缺包升级 CUDA/Torch/驱动 |
| 冷资源初始化超时 | 公开只读 asset seed 经 NAS 一次准备，每 worker 私有可写 cache | 不共享正在写的 Omni/Kit cache，不连续重复冷启动排障 |
| Vulkan 忽略 CUDA 可见性 | 把 renderer GPU index 和 NVML UUID 都记下来 | 不把两个 Python 进程当作已证明双 GPU 并行 |
| 固定工具 schema 错误 | 预置例子进 native registry 测试；保留 agent 自编接口的自由度 | 不恢复繁重 HR Supervisor，或固定模型只能用某条代码路线 |
| GPU 上出现别人的 workload | 仅停止自有试验并记录中断 | 不终止外部任务来制造“通过” |

## 本 session 后续变更：不是旧双卡实测版本

现在基础是 DSH **0.1.5-rc.2** 与 GitHub 私有 `playground/` 子模块。
迁移主库提交 `ecf8ba6`、Playground 干净快照 `8d0b2cf`；旧平台历史仍保留在
原 GitLab/本地，因含历史密钥没有 mirror 到新 GitHub。
这只是本 skill 初版的已知基线，后续用实际 SHA，不固定这些版本。

相机已简化为原生 1920×1080、横向 120°、纵向约 88.5°、fx=fy，默认半尺寸
RGB/深度。先前追求精确 90° 的 ISP 是不必要约束，已移除。新版本有真实 GPU
相机/深度/点云与本地双工作区/全新递归克隆验证，**没有新一轮双卡任务成绩**。
相机详细证据在平台 `tools/vla_isaac/STEREO_CAMERA.md`。

## 下次优先检验的假设（不是已完成功能）

- 更好的预置接口说明是否减少 native 工具契约失败，而不限制 agent 生成模块？
- 相同 task budget 下，agent 是否从“写了代码”进入“加载、执行、反馈后修正”？
- NAS 上保留下来的模块/失败笔记，作为下一代候选是否真的提高结果或减少成本？
- 若允许核心本体编辑，如何记录其代码与真实加载版本，而非只看 agent workspace？
- 当前单目标 runner 如何泛化公开任务和私有判据，并仍复用同一机器人接口？

自动候选 promotion、跨 worker 知识合并、原子热更新/沙盒、VLA 蒸馏与 online
learning 是可探索方向，不是本次已经验证的结论。更换问题、预算或任务无需遵守
“两 worker × 300 秒 × 搬箱子”的旧例子；只需把变化和可比较的条件说明白。

## 经验更新的简短格式

每次只留下能让下轮少走弯路的条目，例如：

```text
日期 / generation / 来源证据：
观察到的失败或改善：
采用的最小变化：
验证范围与结果：
适用前提 / 何时不再适用：
下一轮尚未验证的假设：
```

改正旧建议时标明替代关系，历史分数仍保留在原报告；不在 SKILL.md 累积每轮日志。

## 本 skill 初版验证范围

2026-09-15：frontmatter/UI metadata 与链接检查通过；NAS 交接 10 项测试及
现有并行/生命周期/cache 40 项回归通过。当前汇总器回放真实 job49793 保存的
batch/results 后仍为 2 实例、1 物理闭环、0 任务成功。独立只读演练采用“新厨房
目标、4 实例、双候选、允许改核心、网络受限”的假设请求，能识别需要扩展 task
dispatch/evaluator、核心加载记录和 relay 的边界；据此补充 reset/no-VLA 限制。
这是操作路径和工具验证，**没有新分配 GPU、实际跨节点 NAS canary 或新任务成绩**。
