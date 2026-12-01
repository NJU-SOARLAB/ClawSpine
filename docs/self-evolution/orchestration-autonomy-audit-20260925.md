# 编排自主性审计（2026-09-25 22:40）

用户问题：为什么后台controller看起来比对话线程迟钝，是否授予修改编排的能力？

结论：没有完整赋予。Python controller是确定性任务调度器；后台Codex CLI承担proposal、repair、development等有限工作项。部署读取的启动记录为krill/gpt-6-astra/high；这些记录不能独立证明provider内部模型完整性。本次有直接证据的是角色/权限/产物采纳缺口，不能将故障解释为模型降智或推理强度不足。

## 已核对的实现与真实断点

| 层面 | 实际实现 | 结果 |
|---|---|---|
| 发现异常 | observer.py固定条件识别，普通巡检不调用模型 | 只能发现编码过的异常；误把本地waiting_external归为远端资源故障时，无模型会自然纠正该规则 |
| 工程执行权限 | worker.py默认workspace-write，只额外放行workdir/attempt；本轮development的cwd为主仓 | campaign状态、候选注册、systemd、部分/proc/用户总线不在工作项可用边界内；CLI虽写好修复，却无法执行发布 |
| 提示词 | controller._spec对proposal和repair统一追加“Only modify this copied candidate source”和“Do not edit ... outer controller” | 正确限制导航候选的规则被套到运行时工程任务，和“修复编排”目标矛盾 |
| 监控工程提示词 | observer生成的工作项明令禁止编辑observer.py | CLI能找到监控误判，却被禁止修复根因；这条是桌面线程写的范围限制，不是用户要求 |
| 产物采纳 | Store.finish仅对带candidate_id的proposal/repair自动登记；development只有completed/external_blocked状态 | 输出修复子件不等于登记、发布、恢复运行；缺少交付后执行的接线 |
| 上下文连续性 | 普通工作项用新session；传入一个故障和指定目录 | 没有自动携带当前部署、历史修复是否发布、相关incident及完成标准；频繁丢失工程上下文 |
| 完成定义 | 工程源码+测试通过可以标completed | 实际服务仍可能加载旧源码；工程完成和恢复闭环被混用 |

真实证据：t-9ad9556c721040a9在20:25交付controller-contract-v2与handoff，但线上到22:27仍是publication-v1；t-450489c81320408a、t-bb8063ca90454d10返回新插件artifact却因run-root写权限/采纳入口缺失等待外部；t-47a0ac6bd7de4943指出observer误判，但提示词禁止改其源码。对话线程随后能解决，是因为有整个会话上下文和主机操作入口，不能据此单独归因于模型更聪明。

## 本轮已完成与仍未具备

22:30有限发布程序已完成：controller进程1435990 cwd为t-9ad9556c721040a9-1/deployment/controller-contract-v2；runtime任务t-632225f0ef194ff0、t-4c8db2726a1e48a0已应用，兼容子件已入表。新任务前真实DSH注册检查能够将旧无效Schema在CPU阶段拦截；已有自动候选修复发生。observer区分本地交接与实际远端释放，不再递归派工处理自己的等待项。

这仅证明这次特定交接路径和候选修复上线。通用controller/observer自修复和自动发布权限仍不完整。22:37后新native任务又出现PROCESS_EXIT，现有runtime repair在运行；不能把发布成功写成整条pipeline恢复或导航效果改善。

## 最小纠正方向（待实现部分，不能当已上线能力）

继续一个controller、一个任务表、同一个worker、事实投影，不增加监督agent层级。在普通工作项里区分两种职责：

- 导航候选开发：保持候选checkout和公开DEV证据范围，不能碰隐藏评分/运行中计分代码；成果是新候选，原有smoke和评测检查继续。
- 编排工程修复：明确可以修改controller、observer、scheduler、adapter、Dashboard和发布工具；提供当前部署根、任务/版本事实、同一事件此前修复与未完成动作。权限应足以完成授权的工程操作，或有可执行的同任务表发布入口。不能一边要求发布一边无条件禁止写运行目录，也不能通过开放候选权限解决编排权限。

工程工作项完成标准：根因→修改→定向验证→新版本发布→检查实际服务加载版本→观察新工作项恢复。若必须更换运行controller，由工作项返回机器可执行发布请求，在任务结束后排空必要工作并执行；接线应通用、可测试、无新增人工批准，不依赖桌面线程临时写handoff。发布失败延续同一incident，避免改名生成新的付费修复链。正常巡检保持确定性低频，异常和完成恢复才唤醒Codex。

同一工程事件可延续CLI session或携带短结构化交接，既保留原因/已尝试/实际部署版本，也不塞入整段历史日志。所有基础设施变更只影响未来attempt，历史成绩、已冻结模型/任务/evaluator和本轮截止保持。代码修复仍按用户已有策略使用Astra high；当前证据不支持先靠ultra或增加agent数量解决权限与接线问题。
