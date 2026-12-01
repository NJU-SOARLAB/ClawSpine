# 独立历史评审与方案 Codex

当前测试轮配置（用户2026-09-28后续调整）：方案评审为 `gpt-6-sol/low`，主Controller为 `gpt-6-sol/high`，恢复诊断仍Qwen3.8-Max/high。下文Astra/low与Sol/max保留为首次接入的历史事实，已有研究及费用不回写。生效入口仍为同一私有TOML。

职责纠正：研究角色不仅审计最后一个失败版本，也应查找论文/作者实现、比较不同机制并提出可检验的假设。“统一算法”不要求两benchmark有同样的失败原因，更不要求试验前已证明两边必然改善；要求同一源码和公开反馈条件下的通用行为，之后如实测量得失。没有合理方案时可以返回空列表，但需写明已考虑方法和否定证据，以及一个新的具体可执行研究动作。Controller负责继续组织研究和实现，不能将一次空方案或暂无因果结论解释为整轮无限等待。额度不可用与能否继续文献/离线工作分别处理。

用户将方案评审和新方案提出从主Controller拆出。主Controller继续使用Sol/max负责全局进度、异常诊断、实现、发布、试验调度和效果核验。独立research角色使用Astra/low，在另一原生Codex会话中综合历史结果并提出下一轮方案；恢复诊断仍为Qwen3.8-Max/high。

模型路由统一配置于私有 `~/.config/clawspine/ai-routes.toml` 的 `[routes.research]`，实际凭据不写入任务。使用同一任务表的新 `research` 类型，共用既有worker与Codex资源槽，没有第二调度器、常驻模型或固定周期调用。每次研究任务启动独立SID，通过任务完成事件向主Controller交接。

主Controller在新一轮设计、关键结果汇总或明确研究问题时调用：

```bash
python3 -m tools.self_evolution --root /absolute/run native-tools research \
  --key hypothesis-review-001 \
  --request 'Review measured R2R and RxR outcomes, identify rejected hypotheses and propose the next falsifiable mechanism.'
```

输入是所有配置benchmark的历史事实快照与精确引用：候选谱系、DEV与固定selection聚合测量、有效分母、失败类型、调用用量及版本信息。近期任务截断必须明确，不因另一分支繁忙而隐藏旧scope。selection属于固定描述性比较，不宣称封存集；隐藏目标、参考路径、私有逐题答案不会进入输入快照或共享记忆。行为机制分析应由公开DEV证据支持。

长期数据库复用Hindsight及既有 `tools.self_evolution.memory`。研究会话实际调用`recall`并按需读取源卡、`reflect`，保存调用回执；有可复用的公开经验时追加`retain`并标注来源与knowledge_status。仅使用engineering和research-dev两个bank，不把候选设想写成实测结论。记忆服务不可用时保留失败、改用明确引用的历史事实，不将本地搜索称作语义记忆。

输出结构化`research_review`，含历史判断、证据、候选机制、实现要点、最小验证、反证条件和各scope优先级。研究会话只写独立研究工作目录和允许的记忆记录，不改运行数据库、评分、候选代码，不派GPU。与旧proposal不同，它不会自动登记candidate；主Controller负责采纳、实施与验证。错误结果保留调用费用，不能因格式失败无界重试。

Dashboard将方案评审节点放进主架构图，连接历史事实、Hindsight与主Controller；显示真实模型、任务/SID、记忆与结果状态，只有实际运行任务才高亮。原有“一个负责人，两条进化路径”、功能模块与恢复旁路保留。

已发布后端 `e4268467d53011501ba8a-86cb39de`，147项发布测试通过。首个研究任务 `t-0ca91b3d03ec4944` 已实际启动独立SID `01a0e3c1-eea9-7502-b0cc-8c303fe6fe35`，进程记录为 `krill/gpt-6-astra/low`；原主Controller仍是Sol/max。研究-dev与engineering两次Hindsight recall的实际client journal和scratch回执已核对，分别返回available=true；研究-dev返回6条记忆和3张源卡，不能将格式fixture称为这份实测。

用户进一步确认需要联网查论文。现有研究任务已配置 `web_search=true`，实际CLI参数为 `web_search="live"`、`sandbox_workspace_write.network_access=true`；当前提示允许并要求按研究问题使用论文原文/作者实现。主Controller长期指令追加了新机制任务须引用文献链接、解释与当前DEV证据关系的要求。启动能力和实际检索记录分开报告，不因打开联网配置声称已经查过论文。

随后按用户要求，“版本进化循环”也改为一条主链：方案评审→方案实现→候选冒烟→DEV→配对复测→结果分析→回到方案评审，删除独立研究行。桌面六步骤同排、移动端竖排；旧未启用research的运行保留五步骤。页面发布 `57ea06b907a9f77e1c57048cd7421f2267e9c9a2ce179de809a43508f83a9eeb`，487项测试和真实桌面/390px核验通过，初始冒烟2/2、基线72/72保持。证据 `verification/research-loop-20260928/`。

Dashboard主图含原九模块及新增研究节点，下方不再独立放研究行。发布 `9036c677d2bb677e95eddc90b6f7d92625c5473c8bc003791a28681d73f090f6`，487项页面测试通过；8895/8908健康，真实浏览器桌面和390px核对通过。当前首轮方案仍在生成；研究完成事件会交还主Controller，尚不报告新方案已验证或导航涨分。证据在 `verification/research-agent-20260928/`。
