# 长期记忆选型与源码核对

调研日期：2026-09-25。近期用途：十卡、一周的Codex主导自进化；数周及百卡至
千卡是远期扩展参考，当前不实施相应分片和集群化。
这是源码/文档调研，未在我们的环境部署这些服务，未获得吞吐或导航效果对比结果。
综合方案见[2026-09-25 自进化方案](../dev_plan/self_evolution_2026_09_25.md)。
同日晚补充的[真实接口验证](memory-provider-validation-20260925.md)已确认Krill/百炼
生成与Tongyi原生embedding可请求；完整Hindsight与记忆质量仍未验证。下文保留调研阶段边界。

## 选择结论

**优先验证Hindsight自托管；保留直接PostgreSQL全文/向量检索作为对照和降级方式。**
Hindsight的经验提取与归纳适合跨轮工程经验，Graphiti更适合把时序关系建模作为
主要产品需求的系统。现有证据不支持断言哪个包在我们的数周千卡任务中一定最好。
选择标准是本项目的接入成本、可审计性、记忆效用和运行开销，不比较不同厂商各自
选择的数据、模型和检索条件下的排行榜数字。

| 方案 | 已核对能力 | 本项目适配判断 | 决定 |
|---|---|---|---|
| Hindsight | retain/recall/reflect；observations与mental models；PostgreSQL；API/worker可分开；MIT | 适合工程事件、研究经验与反例的长期积累；自动归纳必须保留证据和适用版本 | 主方案进入实测 |
| Graphiti | 增量时序知识图谱、来源episode、关系有效期；Apache-2.0 | 若“哪个部署/资产/故障在什么时间相关”成为主需求，图关系更直接；需管理图数据库及抽取流水线 | 最有价值的备选，阶段性对比，不同时双写两套图谱 |
| Mem0 OSS | 可配置LLM/embedder/vector store/reranker；库或自托管server；Apache-2.0 | 易接入，可作为低复杂度记忆实现；需实测工程反例、证据链和语义更新，不沿用对它旧版UPDATE/DELETE机制的印象 | 保留候选，先做小语料对比 |
| LangMem | 记忆提取/合并及提示词优化原语，可配任意存储；MIT | 适合已有LangGraph栈或需要自写记忆策略；为它迁移原生Codex并不划算 | 不引入另一套agent runtime，可借鉴方法 |
| PostgreSQL + 全文检索 + pgvector | 确定性过滤、关系/向量查询、标准数据库运维 | 精确错误码和版本检索成本低、来源直接；经验归纳由Codex完成 | 必需对照与降级，不自研Hindsight全套能力 |

证据：[Hindsight仓库](https://github.com/vectorize-io/hindsight)、
[Graphiti仓库](https://github.com/getzep/graphiti)、
[Mem0 OSS](https://docs.mem0.ai/open-source/overview)、
[LangMem](https://langchain-ai.github.io/langmem/)、[pgvector](https://github.com/pgvector/pgvector)。
Mem0仓库明确其展示的部分平台成绩包含OSS没有的优化；不能据此声称自托管必然复现。
见[Mem0当前README](https://github.com/mem0ai/mem0)。

## 版本与复现边界

| 对象 | 本次核对版本 |
|---|---|
| Hindsight发布版候选 | `v0.10.1`，tag commit `f8950b0c07d9e34c76493dba802bb309f0ce60fd`；发布记录日期2026-09-21 |
| Hindsight调研main | `fee3cad0b12f631544643d7c9e9c9d5e31e73728`，2026-09-25；部分在线文档跟随main |
| Graphiti调研main | `47f648213da99aa96ec190c61dbb3e0d163e1250` |
| Mem0调研main | `8127e8bd47a8f5b6eabd178c0637e72621b9b976` |
| LangMem调研main | `9d033b47d9ce53e37e92c92241b0496c0278932e` |

来源为GitHub仓库/commit API及本地只读源码核对。发布版见
[v0.10.1](https://github.com/vectorize-io/hindsight/releases/tag/v0.10.1)。实施优先固定
发布tag和镜像digest；若确需main的补丁，单独固定commit。在线文档出现新字段不等于
发布镜像已有该字段；SDK、服务和配置在接入冒烟中核对，不使用浮动latest。

## Hindsight的关键能力与限制

1. **读取和推理有别。** recall组合语义、词法、图及时间检索；reflect会再调用模型
   归纳答案。常规路径采用recall后让现有Codex推理，避免再启动一轮重复的reflect。
   “不调用生成LLM”不等于免费：远程embedding/reranker、CPU和数据库仍有成本。
   [检索架构](https://hindsight.vectorize.io/developer/retrieval)、
   [扩展设计分析](https://hindsight.vectorize.io/blog/2026/05/08/how-hindsight-scales)。

2. **异步操作不是立刻可读的提交。** retain接受与抽取完成、consolidation完成是
   不同时间。调用者保存operation ID和阶段水位；刚发生的修复从事实库读取。
   [Operations API](https://hindsight.vectorize.io/developer/api/operations)。

3. **相同document ID可能更新旧文档。** 文档API说明重写相同ID替换旧内容，故不可
   把所有实验反复写到`current-run`。本项目使用不可变事件ID；交接摘要可更新但保留
   自己的版本。原始材料另存，不能把语义记忆当唯一证据库。
   [Documents API](https://hindsight.vectorize.io/developer/api/documents)。

4. **时间参数不是防止未来信息泄漏的快照。** `query_timestamp`用于时间解释和排序；
   当前文档明确`temporal_window`也只影响时间检索分支，非全结果过滤。历史回放和
   固定评测需真正的输入cutoff和隔离记忆快照，不能靠查询时间参数宣称完成隔离。
   [Recall API](https://hindsight.vectorize.io/developer/api/recall)。

5. **银行隔离不等于访问授权。** bank是操作范围；tags是查询过滤，不能当凭据边界。
   服务默认无认证；多角色读写需要服务身份和明确bank权限，固定过滤由适配层注入。
   现有Dashboard的办公室无登录设置不用因此改变。
   [Banks](https://hindsight.vectorize.io/developer/api/memory-banks)、
   [Extensions](https://hindsight.vectorize.io/developer/extensions)。

6. **单bank归纳是热点。** 发布版配置和worker源码确认使用数据库并发领取，且同一
   bank不同时运行多个consolidation。加很多API副本不能消除这个串行点；tags不是
   物理分片。按项目/工作域少量分bank，热点在测量后拆分。
   [v0.10.1配置](https://github.com/vectorize-io/hindsight/blob/f8950b0c07d9e34c76493dba802bb309f0ce60fd/hindsight-docs/docs/developer/configuration.md)、
   [worker源码](https://github.com/vectorize-io/hindsight/blob/f8950b0c07d9e34c76493dba802bb309f0ce60fd/hindsight-api-slim/hindsight_api/worker/poller.py)。

7. **支持服务分离，但没有本项目千卡容量证明。** API、独立worker和PostgreSQL
   分开部署；Hindsight内部的异步任务仅处理记忆，不代替实验任务表。官方扩展文章
   自述是设计分析，不是性能benchmark，不能将其复杂度估计当作我们的容量承诺。
   [Services](https://hindsight.vectorize.io/developer/services)、
   [扩展文章](https://hindsight.vectorize.io/blog/2026/05/08/how-hindsight-scales)。

8. **现成Codex集成不宜不加选择地全局安装。** 官方coding-agents包会写用户级hooks/
   MCP设置，支持导入历史对话，并默认按repo共享bank。源码还有首次session反思等
   自动行为。它是便捷入口，但与隔离workspace、筛选日志、固定评测输入不完全相符。
   本项目优先显式SDK/MCP接入，按需要借用它的Codex适配代码，不导入所有历史session。
   [Coding Agents](https://hindsight.vectorize.io/sdks/integrations/coding-agents)、
   [核对的hook源码](https://github.com/vectorize-io/hindsight/blob/fee3cad0b12f631544643d7c9e9c9d5e31e73728/hindsight-integrations/coding-agents/src/codex-hook.ts)。

9. **模型接口要实测。** Hindsight可配OpenAI兼容生成和embedding服务；源码的embedding
   客户端按`input: string[]`请求且读取有index的数值向量。用户指定Tongyi视觉embedding
   是否接受这个形状尚未验证，可能需要薄适配；不能只因端点写着compatible就宣称接通。
   [模型配置](https://hindsight.vectorize.io/developer/models)、
   [embedding源码](https://github.com/vectorize-io/hindsight/blob/f8950b0c07d9e34c76493dba802bb309f0ce60fd/hindsight-api-slim/hindsight_api/engine/embeddings.py)。

10. **归纳会产生额外费用和新的错误。** observations是派生知识；mental model是缓存
    的综合结果。频繁retain后自动刷新大量model会放大成本，且旧摘要可能已经过期。
    按批次/重要变化刷新，展示来源、watermark和过期状态。不开多个持续“记忆审查者”。
    [Observations](https://hindsight.vectorize.io/developer/observations)、
    [Mental Models](https://hindsight.vectorize.io/developer/mental-models)。

11. **默认日志要检查。** 发布版开启LLM请求trace，包含prompt/output；生产不应据此
    再复制全部机器人轨迹。保留操作/模型/provider/token/错误及少量必要内容，样例
    调试trace短期留存，长期证据独立保存。
    [Monitoring](https://hindsight.vectorize.io/developer/monitoring)。

12. **英文默认检索模型不是中文适用性保证。** 官方models页列出英文embedding和
    cross-encoder默认值。我们有中文讨论、英文论文和精确错误码，必须做双语与代码
    标识符检索测试；不能默认安装后就称为可用多语言记忆。
    [Models](https://hindsight.vectorize.io/developer/models)。

## 替代方案的分界

Graphiti的时序事实和episode来源与本项目契合；若Hindsight无法准确回答跨版本资产/
部署关系问题，再用相同语料比较它。公开Graphiti和Zep托管产品不是同一部署边界，
不能把Zep私有数据库的大规模承诺算成开源Graphiti已通过我们的测试。
见[Graphiti说明](https://help.getzep.com/graphiti/getting-started/welcome)及
[作者仓库](https://github.com/getzep/graphiti)。

Mem0现有OSS和平台文档有能力表述差异，实施以固定OSS代码为准；不沿用旧版记忆
覆盖逻辑或平台bench数字做选择。LangMem无需强制采用LangGraph，但它提供的是
可组合原语，服务扩展、队列与工程证据组织仍需自己完成。
见[Mem0仓库](https://github.com/mem0ai/mem0)与[LangMem介绍](https://langchain-ai.github.io/langmem/)。

这次不建议叠加Hindsight、Graphiti、Mem0三套长期记忆后端，也不引入另一套agent
框架。先用同一小型记忆测评衡量Hindsight比直接检索是否确有收益，再决定增加组件。
