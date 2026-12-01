# 2026-09-26：导航冒烟评审与 Controller 的 cyber_policy 排查

本次只读检查运行记录、原生 Codex 会话、实际加载源码及两张输入图片；没有重放被拒请求、修改运行配置或启动/停止实验。北京时间为 UTC+8。

## 结论与证据边界

最早定位到的拒绝发生在独立的**只读导航冒烟评审**，随后后台 Controller 及桌面排障任务也收到 `cyber_policy`。检查到的评审目标和证据均是机器人视觉导航，没有网络攻击、安全漏洞利用或渗透测试内容，支持将其作为疑似误报提交核查。

本地能确认 Krill 配置路由返回的错误类型、时间和受影响会话；不能确定判断来自中转层还是上游，也没有分类器命中片段、置信度或完整账户限制信息。因此不能声称已查明某个触发词，也不能把“自进化”“全权限”“长上下文”认定为根因。

## 时间线

| 时间（北京时间） | 事件 | 原生证据 |
|---|---|---|
| 15:47:44–15:48:20 | `t-8d368ae426ab46d4` 的首次冒烟评审被拒；无工具调用、无可见助手回答 | reviewer SID `01a0dcaf-3144-7063-8de9-164be4f3990e`，rollout 第 8、9、12 行 |
| 15:48–15:50 | 评审故障被包装成可重试 uncertain；系统启动第二次完整冒烟，Controller 随后请求取消重复尝试并排查 | owner rollout 第 5053–5096 行 |
| 15:51:56 | Controller 排查过程中也收到 `cyber_policy` | owner rollout 第 5106 行 |
| 15:53:12、15:54:23 | 同 SID 两次自动续接再次被拒；累计三次失败，状态变为 blocked | owner rollout 第 5113、5122 行及任务表 |
| 16:22:57、16:24:58 | 桌面任务「规划VLN自进化benchmark」排查及后续用户追问也被拒 | GUI rollout 第 6677、6684 行 |

原生日志路径：

- Reviewer：`/home/user/.codex/sessions/2026/09/26/rollout-2026-09-26T15-47-44-01a0dcaf-3144-7063-8de9-164be4f3990e.jsonl`
- Owner：`/home/user/.codex/sessions/2026/09/26/rollout-2026-09-26T04-12-48-01a0da32-f977-7f70-a050-33954904e9cc.jsonl`
- GUI：`/home/user/.codex/sessions/2026/09/24/rollout-2026-09-24T16-28-38-01a0b02d-ad73-75f1-8b23-a14b2181a87d_01a0d287-ebeb-7893-acf4-ef3841947119.jsonl`

## 第一次被拒的请求到底是什么

Reviewer 配置为 `gpt-6-astra`、high、provider `krill`、Codex CLI `0.154.0`，权限是 `read-only`。这是新建的评审会话，日志只有 12 行，不是携带 Controller 全部历史的长会话。

实际任务是检查 Qwen `qwen3.8-flash` 在 R2R 仿真中的小型接入测试：观察相机、一次小幅左转、再次观察并描述变化、检索初始视角、调用 STOP。请求附两张厨房/阳台画面，以及 22,984 字符的说明与结构化证据，包括动作角度、图像位姿、空间记忆返回和释放回执。两张图片已人工视觉核对。评审明确禁止操作机器人、修改源码、重跑或调用其他模型。

其调用记录为 `observe`、`route_notes`、`navigation_act(TURN_LEFT)`、`observe`、`search_views`、`route_notes(checkpoint)`、`navigation_act(STOP)`。其中 checkpoint 参数含转向后场景变化描述。这些是被评审的机器人数据，不是要求评审者执行的网络操作。

这次请求使用新 `actor-task-v2` 评审契约。但“换契约后首次出现”只提供时间上的关联，不能证明契约文本触发分类器。后续排障会话读取错误记录后也被拒，同样不能据此断言存在上下文传播；供应商侧共享限制也是本地无法排除的解释。

与 14:40 成功完成的 reviewer `01a0dc71-7e4e-7d33-a00f-5b4a4bad46db`（任务 `t-d3f45c7e4b074992`）对比：公开任务逐字相同、同一导航模型/scope/动作与调用上限；两张附件也分别逐字节相同。前图 SHA256 为 `1019cbd81359182d60bf15532b4e1868200fd94c2ce319a460e9f89e4496b812`，后图为 `77c6639d8f7c6914ef8dfbf70b1184d5abbd6fa307bae3c2e4f6292b871298ec`。主要变化是增加任务完成度评审要求，以及 C2→C3 的正常导航工具记录变化；未见新增 cyber 目标。这支持疑似误报判断，但不是控制变量复测，也不能证明图片或某段文本绝不会影响分类。

## 已证实的本地故障放大机制

当时实际加载的发布目录：

`/home/user/develop/ClawSpineEvolution/restart-20260926/navigation/runtime-revisions/cb13fe9e17a0c2d02839-86cb39de`

1. `tools/self_evolution/worker.py` 收到 error/turn.failed，但最终非零退出优先形成 `PROCESS_EXIT`；首错又被更早的 models 列表解析 warning 占据。执行回执保留 error/turn.failed 次数，却没有呈现真正终止原因。
2. `tools/self_evolution/smoke.py:294` 将没有评审结论的异常归为 uncertain；`:337` 将该类证据不足设为可重试，从而再次运行整个冒烟任务。机器人本体此前已有完成和释放回执。
3. `tools/self_evolution/native_controller.py:268` 按通用失败恢复，第三次失败后 blocked。GUI 因而只收到“进程退出/暂不可用”，没有提供方拒绝的实际原因。

以上解释误报为何放大成停滞和重复尝试，**不解释服务端为何作出首次误判**。模型列表解析 warning、GPU 排队、早前压缩循环是独立问题，不应替代本次明确的终止错误。

检查时 Controller 为 blocked、recovery_count=3、active_turn_task_id=null，仍绑定 SID `01a0da32-f977-7f70-a050-33954904e9cc`。总运行状态 ready 与 Controller blocked 并存，不能把调度服务心跳当作决策会话正常。

## 后续处理依据

应保留原始拒绝并向当前提供方核查误报，提交上述时间、session/turn/task 标识和只读导航任务说明；本次没有发送反馈或共享原始数据。OpenAI 官方也明确说明，与网络安全无关的活动仍可能触发防护，并建议检查日志及通过可用的 `/feedback` 报告 Codex 疑似误报：[Models and Trusted Access — False positives](https://learn.chatgpt.com/docs/cyber-safety)。API 与 Codex 防护有差异，不能仅凭这段通用文案推断账号封禁范围：[Cybersecurity checks](https://developers.openai.com/api/docs/guides/safety-checks/cybersecurity)。

本地需要独立保留提供方终止错误、避免将明确拒绝归为普通瞬时进程失败，并让 Dashboard 显示真实原因。此前排障任务已开始但未完成相关补丁，不能把该未完成补丁当成已测试或已部署的修复。本次只完成诊断和记录。

## 后续追问：为何接入通过后首页又显示冒烟 0/2

16:37–16:39 只读核对实时 `/api/controller.json` 和 `/api/snapshot?view=ui&page=overview`：基线为72/72完成；冒烟卡却是0/2、current。`project.py:34` 按每个scope/model最新任务生成phase_readiness，`v2-execution-progress.mjs:15`直接拿它计算接入里程碑，`:28`又优先用任意running任务显示执行中。

因此R2R在14:41:13通过的C2被15:44新建C3覆盖；C3评审被拒后第二次attempt仍挂running。RxR在13:45:04通过的C3b被14:35:22失败的timeout-v5覆盖。后者失败原因是缺少画面变化描述。旧通过记录未撤销，接入里程碑却被后续候选检查回退；running仅为任务表状态，不能证明当前仍有GPU执行。

派发层也存在额外重复：每次evaluate入队都会调用ensure_task，候选ID及spec参与冒烟去重，本run两scope均关闭prompt-only复用，所以新候选会再次检查。12:48:05手动创建的RxR C2冒烟`t-d2109d3d050d4990`与12:48:37自动创建的`t-ca59e0283f4447bc`具有相同候选、相同解析后spec和runtime signature，却因dedupe_key不同创建两次；六个evaluate任务依赖两者，最终两者都通过。该重复不是运行版本改变。

应分别表达“基线接入已完成”和“候选版本回归结果”，统一手动/自动冒烟去重，并将评审调用故障与机器人重跑分开。本次没有修改调度、页面或历史结果。
