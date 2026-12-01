# Dashboard 视觉、实时接入与 Controller 对话改进 · 2026-09-26

审阅分支：`dashboard/visual-live-20260926`。本次保留原 12 页和历史实验记录，不修改评分、模型或任务分母。代码尚未提交或合并。

## 用户要求对照

| 要求 | 实现 |
|---|---|
| 子页不再重复显示阶段大卡 | 阶段配置移至「报告与接入状态」折叠区域；子页移除阶段徽标 |
| Model Integrity 实时接入 | 每 5 秒读取已绑定 Codex 会话的真实 Token 观测，显示近一小时输出、计量矛盾、各模型覆盖；保留 Quick / Full / Canary 和历史证据 |
| 09.25 架构图和活动链路 | 总览呈现外层 Codex / Hindsight / 薄执行底座 / Worker / DSH / 外层评测与事实投影；以新鲜任务、作业、记忆回执点亮 |
| 实际进度置顶 | 总览首张业务卡为八阶段实际进度，详细依据折叠；不以经过时间冒充完成量 |
| Controller 对话在总览 | 架构和对话并排，窄屏纵向排列，可展开完整工作台；支持本轮公开进展与 Markdown 表格 |
| Demo 原始任务 | 按 task / attempt / episode 关联原始自然语言任务，显示模型、版本、原图及回放；区分冒烟、正式评分和观察证据 |
| 补充数据接入 | 负责人活动、当前会话用量、CPU / GPU 任务、Hindsight、媒体、报告、同步与自动检查接入；报告页提供十项来源状态表 |
| 美学与可读性 | 统一灰白绿色工作台，压缩首屏信息，采用进度轨道、架构、图表和表格；默认折叠代码与结构化记录 |
| 三种消息模式 | 默认引导；排队等待当前轮；旁聊独立只读咨询。重试幂等，保留同一 owner SID，不取消独立 workers |
| 实际 Chrome 验收 | 使用恢复后的 Chrome 扩展打开、点击、检查实际页面；检查正常桌面、1440 宽桌面和 390 宽窄屏，另保留自动回归 |
| 热更新与独立分支 | 独立发布包，Controller 按现有发布流程等待当前 turn / workers 结束后切换；Dashboard 单独切换与回滚 |

## 执行记录与对话复用

补充要求已采用共享 `AgentMessage`：Controller 聊天、Codex 执行记录、展开的原生会话使用同样的正文、表格、图片和工具视图。原生图片标签转成真实缩略图和原图入口；长任务说明可展开，输出格式单独折叠；工具调用显示工具名、摘要、状态，展开后查看脱敏参数与结果。真实冒烟会话 6 张已绑定图片均可读取。

## 会话设计

采用 DSH Web / Codex 的持续对话、公开执行进展、折叠工具细节和轻量消息模式思路。继续使用现有页面和一张任务表；不引入独立聊天调度器。未嵌入内层 DSH Web：实验负责人是外层 Codex，而 DSH 是被测机器人 harness，二者会话和控制权不同。

- **引导**：持久化消息后请求停止当前负责人回复；确认原进程释放后，同 SID 优先接续。重复消息 ID 不重复中断。未被处理的排队消息保留。
- **排队**：每个 owner turn 处理一条，按先后顺序处理。
- **旁聊咨询**：独立任务和临时 Codex 配置，文件系统只读，隔离进程/服务通道，禁用 shell、MCP、插件及网页工具。真实 Codex 连接本地模拟接口时验证 `tools=[]`。旁聊不取代 owner SID，不执行实验动作。
- 页面接入当前 owner turn 的公开消息，不显示隐藏推理；可停止负责人回复，亦可独立停止一条正在执行的旁聊。

## 统计修复与证据边界

原 Codex CLI `turn.completed` 的某些用量回执实际为同一会话累计量。仅在 source、execution_model 的 SID / provider / model，以及原始 rollout 的起止 checkpoint 均精确匹配时，展示层做差分。原 SQLite 台账不改写，保留 raw / derived 和证据哈希。

本次核验时 10 条同会话回执剔除 31,554,274 个重复 Token；总览、模型卡、会话、费用和完整性页使用同一校正流水。没有充分证据的回执保持原值并标明诊断，不能猜测。

实时 Token 字段检查不能证明模型身份或能力正常。ModelTrace / AIG 只显示实际检测结果；未测试、证据不足、历史参考分别标注。图表采用有界会话尾部采样，已结算回执与实时样本不重复计费。GPU 作业成功退出不等于导航成功；观察帧回放不称作连续录像。

## 验证

- Dashboard Node 24 构建与 427 项组件 / API 测试通过。
- 工作区 `pnpm check` 通过；三模式 Python 全套 261 项通过。
- 叠加到最新运行版本后，Controller 发布副本 265 项 Python 测试通过。
- 隔离浏览器写测试涵盖三模式、回复表格、刷新不重复、停止、SID 交接、检测失败回显和媒体播放 / seek，不发送真实控制消息。
- 只读程序检查 API 14 项、浏览器 20 项通过，保留原 12 页。
- 真实 Chrome 检查页面布局、导航、表格、动态观测与窄屏溢出。

## 实际检测回路

2026-09-26 03:25–03:26 CST 执行一次 Quick，任务 `t-17ae43b6903e41da`。ModelTrace 一次有效指纹输出，结果 `FAST_PASS`，候选库内 gpt-6-astra 匹配值 98.7877%。这不是对模型真实身份的绝对概率证明。

AIG 10 次上游探针，75/100、low risk，Token delta risk check 报告输入 Token 差值；其余探针包括流式、echo 与本次 context canary 有通过记录。检测页保留上游风险、分项结果和当前解释策略，不把风险抹去或据此直接宣称能力下降。已报告 ModelTrace 输入/输出 4,291/1,168，AIG 输入/输出 31,542/285；AIG 开销仅为已报告覆盖，不等同完整账单。没有开启周期性付费探针。

## 发布记录

用户于 03:31 CST 停止旧轮后，仅在停止状态发布聊天运行时，并启动 `clawspine-agent-native-interface.service --conversation-only`。旧自主服务保持 inactive，旧状态保持 stopped，没有恢复 GPU 评测。

- Controller 已实际加载 `ffc5bdadafd349293396-86cb39de`，完整 SHA-256 为 `ffc5bdadafd34929339637dc66780c173430c70ee15d89de7d008d9a829b693c`。
- 最终 UI release ID：`819b007102b930438c3b657cc2f72fae248c899f260a908d1f86274f915521bf`；追加统一消息渲染后 427 项测试、线上 API 14 项及浏览器 20 项全部通过。
- UI 稳定发布目录：`/home/user/develop/ClawSpineEvolution/dashboard-releases/visual-live-20260926/tools/self-evolution-dashboard`；8895 与 8908 均可聊天，`read_only=false`、`archive_only=false`，没有新增登录控制。
- 实际旁聊任务 `t-6b4774bcfaec404a` 返回旧轮停止；独立 SID 不影响 owner。排队任务 `t-2533e912d3ab4490` 被引导正确中断；引导 `t-18f9c6ca35264491` 已在原 SID 返回“引导模式已接收，旧轮保持停止。”
- 部署前服务配置备份保留在发布目录 `service-backup`，前一 UI 包保留为版本回退。回退只恢复 UI / 接口代码，不恢复数据库或运行状态。
- 后端接续回执：`/home/user/develop/ClawSpineEvolution/restart-20260926/dashboard-deployment-handoff.json`，已允许下一线程从部署后的版本开展后端迭代。
- 消费 NAS 站点绑定、发布排空优先级、19 有效 + 1 不可用终态展示由接续线程处理。此处不改旧成绩、分母或把新三天轮次启动在旧 run 上。

浏览器修复另见 [soarlab 飞书文档](https://example.feishu.cn/docx/JFeXdRlOYoSkQwxZkPXcIbeEn0f)，已挂到用户指定 Wiki 节点。


## 终态覆盖接续补丁

已接入 restart-20260926/source 提供的进度投影及专项测试，仅合并执行组件的状态与计数展示两处。19 条有效 + 1 条不可用的例子显示「已结束 · 有缺项」，同时保留19有效/20终结，不改变valid、SR或有效覆盖标准。新字段由新run后端发布，本次不回写旧事实。

最终发布ID：`501edb9171d265122eec271375e5cac37df959647f0e3dc7dc799c481d981c58`，429项Dashboard测试通过。8895/8908健康且仍绑定已停止旧轮；稳定release目录保持不变，可由接续线程切换RUN_ROOT。
