# Dashboard 侧聊、模型费用与紧凑排版 · 2026-09-28

本轮按用户要求改进当前统一导航实验 Dashboard，不改写冻结候选或评分结果。

## 侧聊

默认主线排队，保留引导；`/side` 打开讨论，`/side 问题` 直接发送。首次讨论使用原生 `codex exec fork` 继承当时负责人上下文，后续使用原生 `resume` 延续侧聊自己的 SID。主线 SID 不变。讨论历史、主线和草稿分开；选中文字或回答可以发起追问，侧聊回答可作为草稿带回主线，用户发送后才落实。

CLI 没有公开单独 `/side` RPC，本实现提供等价交互，底层使用 fork/resume，而不是声称嵌入 Codex 官方侧聊 UI。沿用隔离的无执行工具侧聊进程；主线仍独立执行。复制当时完整已落盘记录，不共享主线可写状态。私有侧聊 home 保留追问会话。

原生 fork/resume 输出可能含继承的累计用量：以启动前 checkpoint 为基线差分，记录 `codex_json_side_delta`，不把父会话历史重复计入。未完整接收的输出和失败仍保留。

## 费用

五列：模型名、用量、名义价格、折扣比率、实际价格。金额统一人民币；当前回执按实际模型计量，角色按任务与 memory purpose 分为 Controller/RSI 编排、被进化模型。Qwen3.8-Flash、Qwen3.8-Max（有用量时）、GPT-6 Sol/Astra/Luna、实际视觉 embedding 均可定价。两个 embedding provider 别名统一，实际模型 ID 保留。

可编辑系数来自私有统一 `ai-routes.toml` 的 `[billing]`；投影只导出明确允许的非敏感数值：USD/CNY 6.71、GPT 渠道倍率 0.2、Astra 渠道相对 API 加价 1.8、Bailian 历史基准倍率 0.6923076923。

OpenAI 官网标准价输入/输出每百万：Sol $2/$10、Luna $0.1/$0.5，与用户截图原价一致；Astra $10/$50，截图为 $18/$90。因此相对 API 人民币价格，Sol/Luna 为 0.2/6.71=2.9806%，Astra 为 1.8×0.2/6.71=5.3651%。不再叠加旧 190/840 套餐系数。公开价表：https://developers.openai.com/api/docs/pricing 。

用户明确选择历史 Bailian 估算作为简洁显示口径：恢复旧 base 的 `600×12/52×200/40000=69.2308%`，不是新核验的实际扣额倍率；没有把上个任务明确不成立的“实测折扣”变成事实。该不确定性保存在导出 `basis=configured_discount_valuation_not_invoice` 和本文中，不堆叠到 UI。当前 499/18 万 Credits 不能反推真实 tokens 扣减率。Embedding 使用实际模型 `tongyi-embedding-vision-flash-2026-03-06` 输入 ¥0.15/M，不重复收输出费用。参考：https://help.aliyun.com/zh/model-studio/tongyi-embedding-vision-flash 。

图表仅两类：编排/被进化模型环图、模型横条图，可切换费用或 Tokens。桌面左表右图；窄屏单列，表格内部滚动。主页 SYSTEM IN MOTION 保留。

## GPU 映射与缺项

当前 82 个作业属于 `baidu_bj_rtx6000`，原始 bootstrap 返回 `NVIDIA RPBZZZ6`。集群型号映射提供 NVIDIA RTX 6000，保留原始标签和 `submitted_cluster` 来源；使用现有 PRO6000 同系列市场参考 ¥7.35/GPU·h，不伪造确切代际。明确运行回执优先于集群映射。型号、单价已展示；没有可靠运行卡时的金额仍为空，不能把含排队/收集的生命周期上界算成实际用时。

新的资源映射目录为 `resources-2026-09-28.json`，旧目录保持不变。

## 验证与发布

日常 `npm test` 从全历史约500项改为65项当前功能验收。`npm test -- model-billing v2-resource-facts` 可运行相关组，历史兼容回归留在 `npm run test:full`，普通排版不再运行全部历史测试。保留计费去重、上下文隔离、资源释放、当前版本覆盖等行为检查。

Python 408项通过；日常65项通过；最后相关组6项通过。真实侧聊首次从负责人上下文识别 R2R-CE/RxR-CE，第二轮同SID保留校验词；网页 `/side 问题` 真实提交、回复、历史回看、带回主线草稿通过。网页聊天未替换主 Controller SID，实际侧聊仅计当轮差额。

运行时发布任务 `t-f2dd1ea3e1e04af8` 完成，加载源码 `1473d4de34fdf9f37d15`。Dashboard 8895/8908 使用 `dashboard-releases/side-billing-v3`。证据位于外部实验目录 `verification/side-billing-20260928`。真实验收请求作为独立侧聊保存，未触发新GPU评测。
