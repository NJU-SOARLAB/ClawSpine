# 2026-09-25：长期记忆云模型接口验证

用户授权的小型真实请求验证。只发合成短文本，无用户历史会话、隐藏目标或生产数据。
2026-09-25约23:40—23:43完成11次HTTP请求，8项通过、3项不支持；失败项不反复重试。
只读使用现有凭据，key未写入记录。没有更改profile、controller、Dashboard、DSH或系统权限。

方案见[2026-09-25 自进化方案](../dev_plan/self_evolution_2026_09_25.md)。
逐请求状态、实际返回model、usage、request ID及延迟见
[机器验证记录](memory-provider-validation-20260925.json)。

## 结果

| 服务/模型 | 请求 | 结果 |
|---|---|---|
| 百炼Token Plan / `qwen3.8-flash` | Chat Completions `json_schema`结构化事实 | HTTP200，解析与期望字段通过，返回model一致 |
| 同上 | 严格函数Schema、指定`record_fact`工具 | HTTP200，函数名和参数通过 |
| Krill / `gpt-6-astra` | Responses结构化输出 | HTTP200，解析通过，返回model一致 |
| 同上 | Responses指定函数调用 | HTTP200，函数名和参数通过 |
| 同上 | Chat Completions `json_object` | HTTP200，JSON解析通过 |
| 同上 | Chat Completions `json_schema` | HTTP200，期望字段通过 |
| 同上 | Chat Completions严格函数调用 | HTTP200，函数名和参数通过 |
| 百炼workspace / `tongyi-embedding-vision-flash-2026-03-06` | OpenAI兼容`/embeddings`，中英文本batch | HTTP404，`model_not_supported`，明确“不支持该模型的OpenAI compatibility mode” |
| 同上 | 原生多模态embedding，两个text条目，dimension=768 | HTTP200，2条768维有限数值向量，index为0、1 |
| 百炼Token Plan / 同一Tongyi模型 | `/embeddings` | HTTP404，`Model not exist` |
| Krill现有Codex入口 / `text-embedding-3-small` | `/embeddings` | HTTP404；没有得到embedding能力回执 |

工具测试只检查一次真实工具调用请求/响应，不包含工具结果回传后的完整多轮reflect。
结构化输出检查是有限示例，不证明provider对所有JSON Schema强制解码均正确。
返回model与配置一致不等于独立验证实际权重。每项延迟只是一次样本，不做性能排名。

## 实际接口

- 百炼生成：`https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions`。
- Krill生成：`https://api.krill-code.net/codex/v1/responses`及同base的`/chat/completions`。
- Tongyi原生embedding：`https://ws-ti1x6kpmds87lygs.cn-beijing.maas.aliyuncs.com/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding`。

Hindsight支持OpenAI兼容生成和Responses配置；指定Tongyi模型的原生请求形状为
`input.contents=[{"text":"..."}]`，结果在`output.embeddings`。Hindsight的默认
OpenAI embedding请求形状为`input=string[]`，两者需要协议适配，不能直接换base URL。
本次没有开发正式adapter，只复用了项目既有请求形状验证端点。
官方依据：[Hindsight模型配置](https://hindsight.vectorize.io/developer/models)、
[百炼多模态embedding API](https://help.aliyun.com/zh/model-studio/multimodal-embedding-api-reference)。

## 推荐接法

**百炼Token Plan生成 + 已有百炼workspace的Tongyi embedding**作为记忆服务首选。
生成也可以选择Krill，已证实两类协议短请求均可用；实际Hindsight调用参数仍需集成
验证。当前没有证据可用Krill的这个Codex入口做embedding，也没有证明Token Plan
支持指定Tongyi模型；这不代表其他Krill渠道或其他百炼embedding产品均不可用。

无需本地embedding模型；使用远端向量服务即可。Reranker没有在本轮测试，后续
明确选择远程服务、CPU模型或版本支持的无模型融合方式，不能默认声称其已接通。

## 用量与一个需要保留的疑点

| Provider | HTTP请求 | 通过 | 有usage回执 | 报告input | 报告output | 报告total |
|---|---:|---:|---:|---:|---:|---:|
| Krill | 6 | 5 | 5 | 8,693 | 128 | 8,821 |
| 百炼Token Plan | 3 | 2 | 2 | 384 | 51 | 435 |
| 百炼workspace | 2 | 1 | 1 | 48 | 2 | 50 |
| 合计 | 11 | 8 | 8 | 9,125 | 181 | 9,306 |

这是provider报告的token，不是独立核对后的实付费用。失败3项没有usage，计费未知，
不能视为已确认零元。

两个Krill Responses调用各返回`instructions:4114`输入token归因，本次请求没有
主动发送instructions字段；三个Chat Completions请求报告的input较小。其请求形式
不同，不能把差异直接解释为网关注入了什么、某协议一定更便宜或实际扣费有误。
大批记忆回填前核对同任务、同协议参数和实际账户扣费；保留原回执，不按短prompt
字符数替代实际token记录，也不把内部归因和total再相加。

## 尚未验证

未安装/启动Hindsight，未运行完整retain→持久化→recall/reflect链；未做检索质量、
记忆归纳正确性、并发、限流、故障恢复和一周耐久测试。本机Docker daemon当前
用户访问返回permission denied，未修改权限；部署可在后续采用有权限的Docker环境
或隔离Python环境，不影响本轮已经完成的HTTP协议验证。

探针位于独立目录
`/home/user/develop/ClawSpineEvolution/hindsight-provider-smoke-20260925/`，不属于
正式产品实现。按用户最新要求，验证完成后先交方案审阅，暂停正式代码开发。
