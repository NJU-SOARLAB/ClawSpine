# 2026-09-23 晚间进度与 Dashboard 可观测性修复

## 观察到的事实

21:47 左右，八小时 campaign 持续运行在 clean 阶段，截止仍为 23:23:49。
当时有 36 个实际候选，33 组完成固定 selection 配对；下一次快照为 34 组。
六个候选在唯一 selection 项上成功，基线该项失败。它们的 DEV 项均失败，
而基线 DEV 项成功，因此是两个小样本之间的得失；不能宣称整体性能或泛化提升。
重复使用同一 selection 也不能作为独立验证，后续较大规模评估必须另留独立样本。

R2R 在 clean 阶段通过了新的外层 Codex 冒烟检查。RxR 仅完成 observe 和图像描述，
模型随后写出“接下来转向”却结束，没有实际转向、记忆检索或显式 STOP；
Codex 如实给出 fail。该 scope 和依赖基线标为 unavailable，未阻碍 R2R 的演化。
不能把 burn-in 两列通过写成 clean 两列也通过，也不能把该失败称为 4090 黑图。

## “0 / 0”的原因和修复

Dashboard 的 v2 兼容层在配置缺少顶层 started_at 时，错误地以最近事件作为 t0。
任务事件只保留最近 100 条，因此显示起点随实验前进：实际 clean 起点 16:23:58，
错误起点已漂移到 20:42:02。基线 selection 的 16:41 成绩被时间过滤排除，
导致明明有真实比较结果，页面却显示 0 / 0。

改用稳定的 experiment_phase.started_at；历史回退也不再选择最近事件。
按实际配置的 model × benchmark 组合去重计分母，保留未通过冒烟的范围：
本轮配置 2、可比较 1、观察到 selection 改善 1、暂不可用 1。
DEV 不混入 selection 比较，候选个数也不冒充 benchmark 个数。
增加滚动事件截断、失败冒烟范围、小样本配对的回归测试。

## 持续对话为何为空

controller.conversation.messages 只表示显式发送给控制器的交互。clean 是新根目录，
此前没有发送过这种消息；后台提案和冒烟审阅是各自实际 Codex CLI 工作项，并不
自动变成这个交互会话。空白是漏接实际活动与含混空态文案，不是后台没有工作。

增加与手动聊天分开的“控制器活动与原生会话”，只读取现有任务、原生 session
和公开可展示的 transcript，不制造 assistant 消息，不引入定时付费巡检。
保留原手动聊天、队列回执及同 session 续接。

21:49–21:50 通过实际 Dashboard POST 发送两条明确标注“接入验收”的只读消息；
两条均 delivered，Session 均为 01a0ce86-d9c5-76f1-a17a-12670b12fda0。
模型/路由记录为 krill / gpt-6-astra / high；第二条成功续接第一条上下文。
没有编辑评测条件、候选或启动额外 GPU 任务。
证据：campaign/launch-support/dashboard/conversation-live-check-2149.json。

## 验证与边界

比较页针对性测试 28 项通过，原版应用已构建。活动区与实际浏览器部署验收记录
在完成后追加。本次修复只涉及观测和展示，正在执行的试验、历史评分与截止时间
保持各自冻结版本。过去的“没有涨分”应回到原始配对证据检查，不能依赖失真的
首页计数。

### 部署与实测完成（21:54）

原版Dashboard与两个历史v2视图已重启，controller和GPU作业未重启。
浏览器实际确认：12个页面仍在；指标页显示1/2，并列已配置2、可比1、不可用1、
待测0；基线与候选时间曲线均恢复。监督页默认展示8项真实活动，展开一个真实
Codex Session读取28条记录；两次手动验收回复也可见。无JavaScript错误，浏览器
只读验证没有POST或模型请求。

新增活动区10项针对性测试通过；根任务合并验证20项通过，git diff --check通过。
截图与机器验收：campaign/launch-support/dashboard/metrics-live-2154.png、
oversight-live-2154.png、metrics-oversight-live-2154.json。
自动任务仍由后台controller运行，结束时间23:23:49未修改。
