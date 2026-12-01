# 外层发布与云作业解耦

日期：2026-09-29，`tree_search` 分支。

两小时短测中，C2 子方案在 20:09 提出，却到 20:55 才真正开始实施。路径修复之外，发布必须等待所有已领取任务排空，连平台上尚未分配 GPU 的作业也阻挡了外层升级。本次修改移除这项等待依赖，保留已开始试验的代码和任务身份。

## 实际机制

每个新的 `mdak` attempt 有一个独立本地执行进程，运行原有 `MdAkExecution`；冒烟则运行原有 `SmokeExecution`，完整覆盖身体及随后检查阶段。它没有研究决策或派工权限，不增加常驻模型 agent。Controller 仍独占原 SQLite 任务队列，负责准入、结果入库及树搜索。

```mermaid
flowchart LR
  A[旧 Controller] -->|已冻结 attempt| W[独立执行进程：原版本]
  W -->|提交 / 查询 / 收集 / 停止| J[原 md_ai_kit 作业]
  A -->|本地任务收尾后发布| B[新 Controller]
  B -->|接管同一记录与进程| W
  B --> C[使用新代码的 CPU 任务与未来作业]
```

- **准备一次、执行版本固定。** 运行目录内 `executor-revisions/<hash>` 保存小型执行代码包；原 spec、截止和代码路径写入 attempt 的 `attempt-service/request.json`。受管理的发布/进度/收集脚本也固定到内容版本。远端 foundation、candidate、job/run ID、task/attempt ID 不变。外部 CLI、解释器、凭据及 NAS 数据仍是显式依赖，不声称把整台机器冻结了。
- **发布允许已独立的云作业继续。** 排队、提交中、运行中以及冒烟身体阶段都不再要求云作业完成。新版本先通过原有检查及执行协议兼容检查；短暂移交 Controller 所有权，重新观察原执行进程。
- **资源占用不清零。** 原 task/attempt 继续处于 running，GPU 预留仍计入用户上限；结果与用量仍由 Controller 幂等入库，不能因换进程再算一遍。
- **停止独立生效。** 执行进程同时观察原截止、任务取消和本轮停止状态。Controller 不在时截止仍可停止原作业。停止与发布移交是两条明确路径，不把 cancel 变成 detach。
- **失败保留原身份。** 新 Controller 启动失败可回退，原云执行进程继续。执行进程意外退出可从原 journal 有界接续；若提交是否成功不确定，进入原有对账路径，不再次提交。
- **辅助服务绑定。** 成功发布后，统一站点入口只对本轮已运行且版本陈旧的 monitor/accounting 发起异步刷新；不重启 Controller、GPU 作业、Dashboard 或共享基础服务。实际绑定仍由 `doctor` 核验。

已经在跑的本地 Codex/命令任务，以及旧版尚未独立的远程执行器，仍需收尾后才能升级。第一次从旧执行模型迁移时不会强行夺取其进程。发布耗时仍包含代码捕获、检查、这些本地任务的收尾和启动确认；本次不承诺所有发布都瞬间完成。

## 验证

使用真实 Python Controller、发布器、supervisor、独立执行进程和本地假 `md_ai_kit` CLI。假云作业始终保持 PENDING，直到新版本 CPU 任务完成后才主动改变其终态，故旧全局排空机制无法通过这一用例。

该复现测得，从排入发布到新 CPU 任务完成约 **4.3 秒**；期间假云作业仍在排队，执行 PID 未变，只有一次提交和一个 attempt，最终用量只登记一次。这是本地流程验证，不是实际集群吞吐或 GPU 加速倍数。收据：

`/home/user/develop/ClawSpineEvolution/publication-handoff-20260929/fixture-timing.json`

还覆盖提交命令尚未返回 job ID 时升级、Controller 缺席时到期停止、冒烟身体移交、启动失败回退、不兼容版本拒绝、提交者崩溃不盲重提、旧路径排空、启动前停止及传输脚本版本隔离。辅助服务检查覆盖只刷新属于本轮且仍在运行的辅助进程。

Node 24 全量 `pnpm check` 通过，含 548 项编排测试、37 项 Infra 测试和全部 package 检查；最后补充的旧版传输脚本兼容也通过定向验证。完整日志 `/tmp/publication-handoff-final-check.log`；定向日志 `/tmp/publication-final-targeted.log`。

没有为本次修复启动云 GPU、调用模型、续跑已结束的两小时实验或开启三天长测。已冻结的 GPU foundation 保持不变；后续通过统一 `start --fresh` 捕获当前源码时，新外层会使用此执行方式。
