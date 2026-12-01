# Codex 检索、CLI 绑定与恢复接续修复（2026-09-30）

24 小时树实验已恢复任务推进。Controller 的后续调用使用 Krill / `gpt-6.1-sol` / high，
独立研究使用同一模型 / low；救场仍为 Bailian / `qwen3.8-max` / high。
被测导航算法仍为官方 `deepseek-direct / deepseek-flash`，GPU 上限 64，
本轮截止仍为 2026-09-30 23:19:49 北京时间。

## 实际故障与核查范围

- 最后一条原 DEV 结果在 03:59:21 入库。研究任务 `t-0ead6337835c47d4`
  于 05:28:09 因远程上下文压缩失败终止。原始错误为
  `Hosted tool 'web_search' requires authorization and metering that are not supported by rustponsesapi.`，
  类型 `invalid_request_error / unsupported_parameter`，并非 `cyber_policy`。
- Qwen 救场任务 `t-b1275e7121004569` 正常完成，但输出带 JSON 代码围栏，
  并在 `artifacts` / `release` 重复了证据路径与释放说明。解析器先在围栏处失败，
  去掉围栏后还会因为非空附注拒绝整份建议。05:30:01 事故转为 `needs_attention`。
- Controller 的半小时心跳仍运行，却将这个工程问题当成需要新授权的外部等待。
  救场格式失败没有产生明确的负责人处置通知。
- 终端实际命中独立安装 **0.157.0**，服务 PATH 则优先命中 Node 24 目录的
  npm 安装 **0.154.0**；原研究 session 元数据也确认 `cli_version=0.154.0`。

两套安装已升级 **0.159.2**。Krill 的真实原生检索返回了网页结果；启用
`web_search=live` 后强制触发远程 compaction，再继续回答，也成功完成。
其中一次压缩回执时间为 12:47:54，response ID
`resp_05f0f9e88a00dce9016abc9472491487d08f24476aed208de1`。

**版本不是已证明的唯一根因。** 0.157.0 和服务旧版 0.154.0 在当前网关上的
最小压缩对照也通过，未稳定复现凌晨的服务端错误。可以确认的是实际 CLI 版本
不一致、保存的错误属于压缩接口，以及当前 Krill 检索和压缩可用；不能据此宣称
Krill 永久不支持检索。未关闭研究的联网能力。

## 修复

1. `system.toml` 的 `[binaries].codex` 指向唯一稳定入口。
   统一服务通过 `CLAWSPINE_CODEX_BINARY` 传给 worker，明确的单任务执行器覆盖仍可用于测试。
   `doctor` 核对 Controller、对话接口和 Dashboard 进程的实际绑定，避免 Node PATH 偷选旧版。
2. 恢复解析接受纯 JSON 或一个完整 JSON 围栏，只消费 `recovery` 的 decision、reason、handoff。
   附带路径与释放说明仅留在原始响应，不写入执行、释放、计费或评分事实；非空分数和用量仍拒绝。
   真实进程释放、模型绑定、授权、截止和一次接续限制继续独立验证。
3. 新格式解析器可对尚未应用的旧诊断作一次本地重解析，不再调用模型。
   格式仍错误时，局部事故向现有 Controller 发出一次去重的处置通知。
   Controller 与心跳提示明确区分工程兼容性故障和真正需要外部权限的问题。
4. worker 显式传递 `web_search=false`，使其覆盖 profile 的默认 live；原研究的
   `web_search=true` 保持有效，救场只读执行仍关闭工具。

## GPT-6.1 Sol 与当前接续

用户追加要求后，用 **0.159.2 + Krill** 实测了 `gpt-6.1-sol` low 的检索、
high 的远程压缩与续答，均成功。模型名与档位写回统一 `ai-routes.toml`，
后续 Controller 和树实现继承 high，独立方案研究继承 low。
[官方模型文档](https://developers.openai.com/api/docs/models/gpt-6.1-sol)
确认支持这两个档位及 Responses 工具调用。

因外层研究模型发生用户授权的变更，原失败研究及其 attempt 完整保留，
以原研究 request 和同一 benchmark 范围创建关联接续任务 **`t-257828c097504301`**，
使用新的独立工作目录。`research_continuation:<旧任务 ID>` 和事件记录前后关系。
维护前的 **111 条有效 DEV 记录**没有改写，也没有重新执行旧 smoke 或旧测量。
运行时已观察到该研究任务（6.1 Sol / low）与原 Controller session 的新回合
（6.1 Sol / high）实际启动。

费用目录新增精确模型 `gpt-6.1-sol` 的独立价卡：每百万 tokens 输入 $2、
缓存读取 $0.10、缓存写入 $2.50、输出 $10；沿用用户配置的渠道倍率。
原 Sol / Astra 价卡和历史记录保留。[价格来源](https://developers.openai.com/api/docs/models/gpt-6.1-sol)

## 验证与证据

- Node 24 环境下后端全套 **562 项**通过；定向发布检查 **126 项**通过。
- 费用相关 **7 项**通过，包含新旧 Sol 缓存价格区别和原计费回归。
- 旧 Qwen 原始执行文件重新解析通过，原文件 SHA-256
  `f2e74e7583fdcdf3be8f3127ab2cb86155c0d2b61fef055fbf00bfee4950480a` 不变。
- Controller 已加载修复版本 `f78d2f9047174f3252ab2e7ad9cd542b07b52531136112bad2a30ba678b19aa8`。
  维护只在零活动任务、零未释放 GPU 分配时暂停服务；两个 Dashboard 健康检查通过。
- 本地原始探针、版本回执、发布、测试和接续记录：
  `/home/user/develop/ClawSpineEvolution/tree-search-24h-20260929/repair-20260930/`。

这些验证证明当前接口可用和任务重新运行，不代表树搜索收益已得到完整比较证明，
也不保证服务端相同错误永不复现。
