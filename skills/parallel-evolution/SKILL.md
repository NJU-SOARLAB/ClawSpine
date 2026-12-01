---
name: parallel-evolution
description: Prepare, run and improve independent ClawSpine embodied navigation and software experiments using native DSH sessions, private simulator workers and developer-to-cluster shared NAS handoffs. Use for parallel experiment rounds, module feedback and candidate comparison, not distributed model-weight training.
---

# ClawSpine 并行导航实验

本轮可复用文档入口：[导航实验操作与角色矩阵](../../docs/self-evolution/README.md)。最新用户范围优先；内层DSH不随外层角色变化。

这是项目内持续修订的操作记忆，不是一套新 harness。目标是复用已经跑通的
基础设施，让被测模型自由探索控制代码、工具、插件和可选 subagent，再依据
真实反馈选择下一代。**不依赖全局 distributed-training skill，也不需要先读它。**
模型、调度器、场景、并发数、控制器、预算均由当前实验决定。

## 先判断本轮要证明什么

- **基础设施检查**：证明启动、观测、执行/反馈、取消和独立释放；算法失败允许。
- **独立模块改进**：冻结初始 foundation、允许修改的范围和预算，模型在各自实例内
  写代码/调工具并试错；保留改进过程，不要求开发期间代码不变。
- **固定版本评测**：冻结候选版本和评价条件，不在计分途中由外部开发者修程序。

只读总结或编写文档不自动授权启动 GPU、查询模型、重启服务或提交/推送代码。
从用户本轮已授权的资源和时长开始；不擅自增加费用、Token或累计卡时预算，保留用户截止、并发容量与显式停止。
不需要为已验证且身份未变的基础设施重复完整排障。

## 人和模型分别做什么

外层编码助手负责环境、试验分发、基础设施修复和评价；**DSH + 实际配置模型**
才是被测机器人 agent。通过原生用户入口发送自然语言目标，不把外层的参考路径、
私有判据或操作答案塞进模型上下文。机器人看到哪些传感器/第三人称信息，按本轮
声明；全知 scene 数据不是默认输入。

让 agent 自己选择直接工具、Code Mode、Python Low Reflex、原生插件或 subagent。
不强制 HR 分层、固定 planner、VLA、特定模型或一种代码生成方式。若允许修改
主库/平台本体，先确认版本捕获和加载记录也覆盖这些位置；当前 collector 的
source manifest **只覆盖 agent workspace**，不是任意核心热替换的完整审计。

人工停止和控制权释放仍独立于模型。可恢复失败应留给允许的恢复/重试策略；
不能从任务失败直接推导永久 ESTOP，也不能把 reset 后成功隐去为一次无失败执行。
固定评测遵循其重试规则；开发实验内 reset 可按声明保留在预算内，记录所有尝试。

## 可复用路径，而非固定仪式

```mermaid
flowchart LR
  F[共享 NAS: 版本化 foundation + 公开任务输入] --> A[独立 DSH + 仿真实例 A]
  F --> B[独立 DSH + 仿真实例 B]
  A --> R[共享 NAS: trajectory + 模块变化 + 物理反馈]
  B --> R
  R --> S[外层比较: 可解释候选 + 下一轮假设]
  S --> N[新 generation / 可选候选复测]
  N --> F
```

1. **复用当前可用起点。** 核对主库及 `playground/` gitlink、实际 runtime、模型
   API ID、任务和观测。已有通过的同一配置可直接复用；变化集中在哪里就检查哪里。
   不把新相机/新模型结果归给旧版本。例子和已验证限制见
   [本 session 的经验](references/session-lessons.md)。
2. **先准备文件，再占 GPU。** 利用开发机和目标集群的共享 NAS：上传/构建一次，
   发布只读基础文件，各 worker 读取；产物直接写回 NAS。实际布置和命令见
   [NAS 交接路径](references/nas-workflow.md)，做部署或排队诊断前读这一份。
   用 md-ai-kit 查询所有集群，4090、PRO6000/RTX6000、H100等都可按实际兼容性
   作为候选；可调度不代表NAS互通。先区分普通池容量、实际卡型/渲染能力和
   数据可达性。长时间Pending先读普通用户可见的`.md-ak/workload.log`，
   不因管理员接口403停止诊断，也不因单集群缺卡让其他可行任务一起等待。
3. **每个实例独立。** 模型可写代码、DSH home/session、身体进程、端口、settings、
   writable cache 与输出独立。资产可共享，只读依赖可复用；不共享正在写的代码
   或 Kit/OmniClient cache。一个任务不必占满一台多卡节点。
4. **正常 agent 入口，事实反馈。** 外层提交一次本轮目标；agent 感知、规划、
   修改模块和执行。记录实际模型调用、原生工具轨迹、文件/模块版本、加载与执行、
   新观测和身体事件，不能只保留最终回答。运行中只观察，不替模型完成动作。
5. **收集所有计划实例。** 区分未启动、基础设施失败、已启动未完成、模型错误、
   timeout、闭环覆盖和任务成功。核对 native turn 的终止原因；`settled` 和
   scheduler `SUCCEEDED` 都不是成功判据。取消后确认各实例独立释放。
6. **选择有证据的下一步。** 对照模块差异、真实使用、物理变化和成本，选一个
   候选或保留多个分支；改变哪些输入以及为什么，写入下一 generation 的短说明。
   不自动把胜者工作目录整份覆盖其他 worker。候选携带源码及依赖，不能只有 hash。

每轮收尾至少给出：初始条件/允许修改范围、各实例路径与实际模型、终态和成本、
代码变化及执行证据、候选是否真的改善、下一轮最小假设。没有改善也保留结果。
成功率、token/时间成本和恢复次数可一起比较，不必只优化一个总分。

## 当前可用工具与可替换部分

[现有 runner 的完整参数](../../docs/benchmarks/parallel-rsi.md) 是详细实现参考：

- `scripts/cluster/materialize.mjs`：冻结输入/生成 job，不准备文件或提交作业。
- `benchmark_worker.py` / `worker.mjs`：调度分片、独立 native DSH 与仿真生命周期。
- `native-trial.mjs`：原生任务分发、轨迹/模块/物理证据；`collect.mjs`：固定分母汇总。
- `nas_handoff.py`：可选 NAS payload 清单和消费者验证；不调度、不复制、不判任务。

**当前 runner 只实现 Galileo 搬箱子单任务重复**，不是通用多任务实验编排器。
场景/任务/评价变化时可改外层 batch、scene dispatch 和 evaluator，或换驱动；
只改 prompt 不会改变默认场景和搬箱子判据，也不构成任务多样性。
不要硬塞进这个固定任务假装已支持，也不要在机器人接口内增加场景专用判断。
多卡只是独立 trial 并发，不是 DDP 或参数同步。当前示例是 `parallel_map`，
换队列/服务器只需保持输入与反馈语义，不必重新发明 agent 主循环。

当前 process 路径是 no-VLA；trial 依赖同一实例/时钟身份，**没有实现 reset 后
继续累计同一开发实验的完整闭环**。若本轮允许 reset/VLA/核心重载，先补对应
driver、连续预算及真实加载/执行记录，不能把上面的自由度原则当作现成功能。
比较两个候选可以帮助选分支；没有旧基线对照时，不声称它们一定改善了旧基础。

目前已验证同机两张独立 GPU；跨节点、任意核心热替换、自动候选合并、对抗沙盒、
VLA 蒸馏/持续学习尚未验证。可以往这些方向扩展，但不把未来设计写成已经实现。

## 如何根据实测维护本文件

每轮只加入有证据、可复用的新经验：**观察 → 最小修正 → 哪种验证支持它 → 适用边界**。
核心决策留在本文件；站点路径/命令留在 NAS reference；具体失败和结果留在
session-lessons 或新的实验报告。替换过时路线，不只累加禁令。

记录 revision 日期及证据；清楚区分“实测通过”“推荐下一步”“已废弃”。不要把
一次预算、某个模型失败、某场景操作顺序或部署故障升格为永久策略。
允许在轮间更新 skill；计分阶段的规范变化属于新版本，不回写旧结果。

初版：2026-09-15；来源为真实两 GPU 试验、后续 rc.2/统一仓库迁移与相机烟测。


## 2026-09-21 VLN 72h 实测教训

完整复盘见 [navigation 72h](../../docs/retrospectives/navigation-72h-20260921/README.md)。
先用同一实际 worker 入口验证启动、观测、模型工具、结束校验和释放，再扩展
DEV/selection；只改变任务清单，避免分别拼装部署路径。A60 输入修复不能证明
所有正式套件已接通。记录首错、退出码和耗时比反复补来源回执更有诊断价值。
无变化不调用模型；工程失败留作同一任务的新 attempt，局部不可用不阻塞其他
套件。历史失败保留，但不将历史长交接全文反复注入模型。用有效对照数量与
每项成本判断进展，不用审阅次数、软件测试数或谱系节点数代替导航改进。


## 2026-09-21 新外层实现

后续自主实验用 [实验编排 v2](../../tools/self_evolution/README.md)：单任务表、
controller、worker与事实投影，取代本轮多重continuation/research/oversight入口。
HGM候选选择仅为DEV纯函数；固定selection正常自动排入相同worker，不等收尾再补。
原生adapter可一次启动服务、多个独立episode共享只读运行时，短私有socket和各自
session/memory保持隔离。接口已用真实CPU服务和fake调度器测试；不能把这些测试
称为真实Habitat/G1新版本已验收。停止时必须确认实际远端作业释放，submit未知
副作用先接管同job，不盲重提；这属于资源事实，不新增审核agent。

## 2026-09-24 模块改进与错误分类

外层Codex应主动检索相关论文、作者实现与官方接口，以实际DEV失败提出机制，
编写普通DSH插件和测试；prompt-only可作为消融，不把文字增长当作模块积累。
用candidate.json声明模块入口、来源、预测和反证。源码、加载回执与工具调用
分别记录。示例tools/self_evolution/examples/module-seed不代表导航已改善。

流错误、正常文本结束、任务超时、取消和真实STOP分型；只有接入异常从有效
模型失败中分离，不剔除正常的零动作失败。排程检查整个提案→DEV→selection
链路，截止末段排空已有任务；CPU提案不占GPU并发槽。公开DEV证据与selection
目录隔离，采样seed只依赖搜索决策序号，不受聊天或检测事件干扰。
