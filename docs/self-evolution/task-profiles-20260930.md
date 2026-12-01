# Per-task 研究目标、数据集与优化指标

任务定义放在独立 TOML，平台角色、AI 路由和实验执行状态分别保留原有职责。
当前可编辑任务文件是 [`tasks/vln.toml`](../../tasks/vln.toml)。它描述统一 VLN 算法，
包括指定网络大模型与本地模块协同，目标是争取超过当前 SOTA。论文用于启发而非限定路线，
优先复用开源算法与预训练模型（YOLO、SAM 等仅为可选例子），避免默认自行训练。
前期允许 Thor / PRO6000 级硬件，不提前强加 Orin NX / AGX Orin 限额，同时保留嵌入式部署方向。
空间记忆、地图或特定模型架构均不预设为必选方案。

## 配置与真实输入的关系

- `meta_instruction`：任务研究使命；Controller、独立研究评审、方案实现均收到它。
- `benchmarks`：各 benchmark 测量什么，以及数据定义、版本、实际运行索引、
  输入清单、来源划分、DEV/selection 数量、文件与条件哈希。
- `objectives`：指标名称、方向、优先级和解释。当前 SR 为主目标，SPL、nDTW 为辅助，
  时延为质量/成本权衡；板端性能必须与开发机、集群测量区分。
- `execution_template`：新实验实际使用的输入与执行模板。它选择现有 benchmark adapter
  和已准备的输入，任务文件中的路径、哈希、样本数量必须与该模板匹配。

当前文件登记的是既有 72 条原始轨迹的本地 R2R/RxR 比较：各 24 DEV、12 selection，
并非完整官方测试集。载入时校验运行索引实际字节、配置哈希、样本 ID 覆盖、
条件与公开清单。校验不打开隐藏环境、参考路线或封存题目内容；不一致就明确报错，
不会悄悄继续读取另一份数据。

优化目标作为研究和方案选择的任务目标注入。评分仍由冻结 evaluator 计算，
既有 SR 树搜索统计不被这份说明偷偷改成新加权分数；新增不同指标的评分方法属于
相应 benchmark adapter/评估协议的显式开发。

## 新任务与当前运行

站点 `system.toml` 选择任务文件：

```toml
[fresh]
task_profile_file = "/absolute/path/to/ClawSpine/tasks/vln.toml"
```

继续使用原统一入口 `scripts/evolution start --fresh --name ... --deadline ...`。
准备阶段读取任务文件选择的 `execution_template`，校验实际数据绑定，再复制独立的
`task.toml` 到新运行目录。原文件后续编辑不会改变旧运行。

当前实验更换研究元指令使用现有 `native-tools deploy`，发布规格可添加
`task_profile_file`。新代码检查成功、本地工作收尾且云作业可接管之后，发布器同时
切换外层代码和按 SHA 保存的任务快照；失败保留旧配置，回退也保留原配置。
此操作不重建基线，不修改已有候选、数据、模型、GPU foundation 或截止时间。

Controller 复用会话时，任务哈希参与 instruction revision，新目标在下一轮实际
CLI prompt 中送达。研究和实现的目标在入队时冻结；`job.json` 保存实际文本与哈希，
已排入任务不会因为配置文件编辑而被事后改写。元指令不直接注入正在评测的机器人。

## 验证

`python3 -m tools.self_evolution.tests task` 覆盖配置/数据错配、独立快照、发布失败不激活，
以及真实本地假 CLI 的 stdin 与 `job.json`。同一 Controller 会话在目标变化后收到
新版指令；研究和实现已排入的任务保留旧快照。开发机与模拟 CLI 验证不代替板端实测。

本次核心及相关集成 168 项通过；只为日常核心增加一项“同会话目标变化送达”检查。
本轮发布与实际送达证据保存在 `ClawSpineEvolution/task-profile-20260930/`，激活后追加。

2026-09-30 16:09 UTC 已在同一 r2 运行激活最终任务快照
`b883195626412996ce2afa6d224af51f2dc7a0f63dd710c5b9416a775002c90d`，
外层版本为 `294a5edfd6475cda6b28-25b6c2bc`。先前尚未执行的 Orin 优先草案发布
因用户调整目标而取消，最终版采用 SOTA 研究目标、预训练模块与 Thor/PRO6000 前期条件。

16:10:41 UTC 实际 Controller 任务 `t-21c935c49cce46d0` 的 `job.json` 已核对：
完整元指令恰好注入一次，数据路径与优化指标齐全，SHA 与最终版一致，仍使用原
Controller session。运行 ID、截止、B0 全部 72 条测量 ID、模型/样本绑定及 GPU
foundation 均与更新前相同；统一入口 doctor 正常。研究与实现使用同一绑定机制，
已排入的旧研究保持其原始快照；后续新任务自动接收新定义。

对应证据：`deployment-sota-enqueued.json`、`continuation-verification.json`、
`actual-cli-injection.json`、`doctor-after.json`。

16:13:42 UTC Controller 自动派出新独立研究 `t-ec65c448aaf94036`。16:15:25 UTC 核验其
真实 CLI session `01a0f318-09ee-7893-a45c-ae37d083f474`：用户消息于 16:13:58 UTC 收到
完整新元指令，`job.json` 中同一 SHA 的目标仅出现一次，数据路径和优化指标同时送达；
任务使用 `gpt-6.1-sol / low` 并正在执行。检查复用了此任务，没有重复启动研究。
证据：`actual-research-cli-injection.json`。方案实现任务 `t-1f91ffc367104216` 的实际
job 也绑定相同任务快照。
