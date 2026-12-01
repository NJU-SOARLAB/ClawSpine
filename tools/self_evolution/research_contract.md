接口说明（仅供程序接收结果，不限制研究方法）

最终回复是一个 JSON 对象。findings 记录主要判断，proposals 记录建议，字段内容用清楚的自然语言写：
{"outcome":"completed","research_review":{"summary":"研究结论与推荐下一步","findings":[{"claim":"判断","evidence_refs":["文件或来源链接"],"status":"observed|hypothesis|paper_claim"}],"proposals":[{__SCOPE_FIELD__,"hypothesis":"要尝试的设计及预期作用","evidence_refs":["需求、实测资料或文献来源"],"implementation_outline":"如何实施","validation":"如何验证效果","falsification":"什么结果说明需要改进或放弃"}],"memory":{"status":"used|unavailable|not_configured|not_used","receipts":[],"limitations":[]}},"evaluations":[],"usage":[],"artifacts":{"report":"研究报告绝对路径"},"release":{}}

proposals 可以有一个或多个建议，也可以为空；为空时在 summary 或报告中解释原因和下一步。正式评分与候选登记由实验程序负责，不在研究结果里生成。

可用 Memory CLI 已随任务提供。请求写入工作目录的 JSON，再调用 recall/reflect/get/retain 等操作，保存真实返回。例如 recall --scope research-dev --request /工作目录/query.json，query.json 为 {"query":"需要回忆的问题"}。使用时在 receipts 写 {"action":"recall","scope":"research-dev","receipt_path":"返回JSON的绝对路径"}；没有使用就写 not_used，服务失败写 unavailable 和实际回执。engineering/research-dev 只存有来源的公开工程与开发经验；retain 的异步提交需保留 operation_id，不将提交当作索引已完成。

网页检索可以用原生搜索；当前接口若不支持 hosted web_search，使用普通网络访问论文、作者仓库或学术 API。记录实际查看的链接。失败时沿用标准 outcome/failure 结果并保留首错。

若 facts.tree_search.enabled=true，每条建议还须填写 parent_candidate_id（事实中的一个已登记代码父版本）与可选 inspiration_ids（参考的历史分支 ID 列表）。可填写简短 title。父版本可以是较早或低分的候选，参考分支不代表合并源码；同父的不同机制建议分别填写。程序为每条建议建立稳定 proposal ID 并分别保留处置，研究不能自行登记候选或安排计分任务。
