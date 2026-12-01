# 2026-09-26：Codex 主动长期记忆的首个实现

本实现为外层 Codex 提供 Hindsight 工具，不替换 DSH 空间记忆，不自动导入全部
会话，不要求每个 turn 记忆调用。历史经验不是当前部署、资源或成绩事实。
源码为 `tools/self_evolution/memory.py`、`memory_gateway.py` 和 `memory_smoke.py`。

## 部署与云模型

单套 Hindsight API **0.10.1**＋持久 PostgreSQL／pgvector。API 在
`127.0.0.1:8888`，薄 provider adapter 在 `127.0.0.1:8893`；没有为服务占用 GPU，
没有下载本地 embedding／reranker。Dashboard 的私网入口不因此更改。

- 生成使用百炼 Token Plan `qwen3.8-flash`，网关传 `enable_thinking=false`。
- Embedding 使用已指定的 `tongyi-embedding-vision-flash-2026-03-06` 原生接口，
  将 OpenAI `input` 转为 `input.contents`，返回 768 维向量。批次缺项、重复索引、
  非有限向量或维度不符明确报错，禁止混入现有索引。
- Reranker 使用本版本实际支持的 **rrf**，即融合检索排名，无新增本地模型。
  安装版 CLI 提示中的 `none` 被 runtime 拒绝，不能只按帮助文本配置。
- `examples/hindsight.env.example` 是不含凭据的配置例子；网关的真实生成 key
  来自 `BAILIAN_TOKEN_KEY`，embedding key 读取已有私有文件，不写入文档、记忆
  或用量回执。不同 provider／模型切换必须显式配置并记录，当前不做隐式 fallback。

网关保留每个请求的 provider、请求／返回 model、purpose、request ID、状态、
延迟和原生 usage；不记录 prompt、完整向量、凭据或上游错误正文。用途通过
retain／reflect／consolidation／mental-model 路由区分。原生无 usage 的失败计费
标未知，不按零处理。Embedding provider 未返回 model 字段时保留为空，并保留
requested_model，不能用本地补写值冒充服务端报告。

## 工具与可靠语义

```bash
python -m tools.self_evolution.memory --config /absolute/run/memory.json \
  recall --scope engineering --request /absolute/query.json
```

参数文件是 JSON，查询例子为 `{"query":"某 DSH 版本插件注册失败如何排查？"}`。
也可以在执行底座中直接用 `Memory(config).call(action, scope, **params)`。
不是全局 hook，也没有新的 planner／审批系统。

| 工具 | 语义 |
|---|---|
| `retain` | 显式选择经验；持久化来源后异步入库，返回 operation ID，不能把提交当完成 |
| `recall` | 精简返回历史经验及来源 metadata；需核对当前事实 |
| `reflect` | 按需调用 Hindsight 综合，标为派生结论；不自动执行下一步 |
| `get` | 展开某 event 对应的 Hindsight 文档与本地不可变源记录 |
| `operation_status` | 查询、保留真实异步状态；确定性轮询不调用生成模型 |
| `correct` / `supersede` | 创建新事件关联旧事件；保存原文，显示纠正和派生失效状态 |
| `status` | 普通服务健康检查，不主动调云模型 |

只配置 `engineering` 与 `research-dev` 两个 scope，不创建逐 GPU／episode bank。
隐藏评价不进入此服务，新增私有 bank 需要独立权限隔离；tags 只筛选、不充当授权。
当前 loopback 服务信任本地主机，不能把“bank ID 不公开”说成访问控制。

每个经验 ID 是不可变的：重发同内容使用稳定 UUID operation ID，Hindsight 的异步
幂等机制避免丢回执后的重复抽取。同 ID 不同 hash 必须新建纠正事件。已收到回执
的调用直接复用；新进程仍可通过源记录和 operation ID 接着查询。该保证不等同
跨数据库 exactly-once，用户删除上游 operations／整库恢复后的语义须重新核对。

来源至少包含原生 artifact 或论文／仓库 URL，有代码版本时同时记录版本；研究
内容分清论文声称、假设和本项目观察。当前工具保留 caller 提供的证据，不替模型
判断真假，也不靠经验数量计算实验置信度。

## 纠正与降级的明确边界

Hindsight 的纠正／归纳失效不是跨操作原子保证。第一版采用保守可解释行为：

1. 提交纠正前先保存 supersedes 关系；上游失败也不会丢掉已知更正。
2. 涉及纠正的 bank 只检索原始 world／experience，排除被取代的文档结果，并将
   更正源记录一并返回。旧事件、原始 Hindsight 文档仍在，可追溯。
3. 该 bank 的 `reflect` 暂时返回 `derived_invalidation_unverified` 和原始检索
   结果，不让内部检索把受影响的 observations／mental models 重新引入结论。

这会牺牲已纠正 bank 的综合能力；它是第一版可见限制，不声称自动传播已经完成。
后续可以验证上游精确失效，再按组件／文档缩小范围；无需因此阻塞实验。

网络／服务／模型错误返回 `available:false`、实际错误类别和事实／文档降级路径。
本地源记录只是已选择材料的持久 spool，不冒充 Hindsight recall。当前没有后台
无上限重试线程；Codex 看到失败后决定什么时候用同事件补传，其他任务继续执行。

## 验证

CPU 测试覆盖云向量协议、维度和索引校验、生成 usage 的保密记录、异步稳定 ID、
丢回执重试、不覆盖原事实、纠正后排除旧结论、无服务时明确降级和研究来源。

`memory_smoke.py` 是需显式执行的真实云服务小样验收，与免费巡检分开：

1. 工程经验 retain → operation 完成 → recall 找回来源。
2. 论文线索单独保留研究来源，recall／reflect 不宣称已经实测有效。
3. 新建工具进程后重取源文档，验证服务持久化而非进程内缓存。
4. 合成错误假设 → 新纠正事件 → 保留旧证据、排除旧结果和明确归纳降级。
5. 注入传输不可用，验证错误和可执行的事实降级说明。

这不是大规模检索质量或跨周可靠性基准，也不声称自动理解所有矛盾。真实服务的
重启、备份与数据恢复另留回执；此文所述可用能力以运行目录验证结果为准。

### 本次真实结果与保真限制

五个协议／来源检查 **5/5 通过**，回执为新运行根
`implementation/memory-smoke.json`。首次测试中 API／PG 正在切换为独立 systemd
服务，网络中断原样保存到 `memory-smoke-interrupted-service-restart.json`；
重启后两个原 operation 均 `completed`，使用原 event ID 恢复，没有换 ID 重录。
工程 recall 能正确说明 outputs／render 修复是接口兼容，不是导航涨分。

**内容质量未全部通过。**Qwen 抽取把源文的 `ClawSpine` 变成 `Clawd`，首个
reflect 猜测 HGM 的全称，窄查询加明确指令后不再猜全称，但仍保留别名并把
“需区分 DEV 回退”扩写成确定已发生的本项目实测结论。这些输出没有被清洗掉，
完整保留在 smoke 与 `memory-source-fidelity-followup.json`，不能作为已证实知识。

因此默认使用 **recall＋Codex 对照原始 source card 判断**；工具现在同时返回
不可变源文摘录、状态、来源、hash，没解析到源文的派生结果明确标记
`unresolved_derived_memory`。`reflect` 可调用但属于未验证综合，不自动用于研究
结论或部署依据。这是首版已发现的质量限制，后续需对抽取模型／提示词做小样对照，
不因 HTTP200 或 5/5 协议检查宣称长期记忆已经完全保真。

## 接入既有用量事实与 Dashboard

`memory_accounting.py` 只做确定性记账及状态投影，不创建新费用体系。
工程运行先记录一个 ordinary command task／attempt，随后显式将 provider journal
的一段已闭合字节区间绑定到该运行，通过 `ingest(store,binding,task_id,attempt_id)`
追加既有 `usage`／`usage_metadata`。历史任务结果与成绩不修改。

绑定包含运行绝对路径、journal 身份、起止 offset、前缀 hash 和归属理由。
专属服务可以显式声明此区间全部属于指定运行；共享服务必须列出属于该运行的
request ID，不能把整份历史每次重新归账。文件重写／截断／偏移变化报错；正常追加
不会扩大旧区间。provider＋request ID 去重跨 task／attempt 有效，无 request ID 时
使用 journal identity＋offset＋行 hash。相同请求出现矛盾计量不会静默覆盖。

OpenAI prompt/input token 已包含 cached input；cache 是子集，不再次相加。
Tongyi 原生 input/output 按实际字段保留；没有 usage、cache 或实际人民币账单时
保留 null 与 unknown／unpriced 标记，不填零。实际价格换算仍由现有费用页完成。
每条用量的 source 保留原 usage 和可定位行，使修正／追账有证据。

`status_snapshot(config,binding=None)` 仅读取已选事件、operation 回执、调用日志和
免费 `/health`；不调用模型、不补写记忆、不修改任何记录。事实发布者可以将返回
JSON 放入既有 `snapshot.memory`，Dashboard 消费它而非页面刷新时触发模型或新的
Python 服务。默认无 binding 时 usage 为 `unbound_not_attributed`，不能冒充本轮
用量。队列状态明确是“本地查询过的 operation 缓存”，不声称掌握上游全队列。

## 已验证的保真改进：Codex 写经验卡，Hindsight 原文保留

随后在独立 `clawspine-verbatim-validation-20260926` 临时 bank 做两条同源窄对照，
使用官方 `retain_extraction_mode=verbatim`。中文 HGM／ClawSpine 研究经验与英文
实体／假设 fixture 的 recall 正文 **2/2 逐字保留**；回执为
`implementation/memory-verbatim-validation.json`。已有两正式 bank 的历史坏输出不覆盖。

这更适合 Codex 已经筛选并写好的经验卡：外层模型负责经验含义，Hindsight 做检索
与元数据提取，避免低成本模型再次改写正文。verbatim 仍会调用生成模型提取元数据，
并非零模型调用，也不能证明实体图／reflect 完全无误，source cards 仍保留。

建议未来正式 bank 配置为：

```json
{"updates":{"retain_extraction_mode":"verbatim","enable_auto_consolidation":false}}
```

通过 `PATCH /v1/default/banks/{bank_id}/config` 后 **GET 核对 resolved config**。
本安装版 create-bank 接收 `enable_observations:false` 却没有使 resolved
`enable_auto_consolidation` 变为 false；明确 PATCH 此字段才生效。首次窄对照时这个
差异已留痕，不能靠提交配置的 HTTP200 认定运行语义已经生效。自动归纳关闭后，
Codex 仍可主动 recall／reflect，若需要批量 consolidation 应显式调用并记录用途。

截至本节子任务完成时，只有临时验证 bank 应用了配置，正式 bank 切换由 controller
发布协调，并记录新经验的配置 revision；不重抽历史材料、不打断已在运行的 retain。

## 持续用量同步入口

`python -m tools.self_evolution.memory_accounting sync-current --root RUN --config ACCOUNTING.json
--watch --interval 60` 每分钟仅读取新增完整 journal 行并追加 Store 用量，不调 LLM、
不派新任务、不唤醒 controller；没有变化不输出日志。也可由现有确定性调度器周期调用
`sync_current(Path(run), accounting_config)`，不必另建 agent。

controller 先创建一次普通 CPU command task／attempt，并准备如下独占归属配置：

```json
{
  "owner_run_root": "/absolute/new-run",
  "journal": "/absolute/provider-usage.jsonl",
  "journal_id": "hindsight-agent-native-20260926",
  "service_id": "clawspine-memory-gateway",
  "ownership_generation": "navigation-20260926-v1",
  "active_ownership_file": "/absolute/current-memory-owner.json",
  "reason": "Previous callers and async operations drained; service dedicated to this run",
  "start_offset": 12345,
  "start_prefix_sha256": "SHA256_OF_BYTES_BEFORE_START_OFFSET",
  "accounting_task": "existing-command-task",
  "accounting_attempt": "existing-command-task-1"
}
```

`current-memory-owner.json` 需明确包含 `mode=exclusive_service`、`owner_run_root`、
`journal_id`、`service_id`、`generation`，与 config 对应值完全一致。新轮次前必须
先停止旧服务使用者、等待旧异步 operation 结束，记录字节边界，再切独占归属。
切换 owner receipt 应使用同路径附加 `.lock` 的文件锁后原子替换；旧 watch 发现
generation／run 不符明确停止归账，不自动跟随新 owner。不支持同时共享服务时
继续使用独占模式，共享时仍需 request-ID 明确归属路径。

checkpoint 在 `RUN/memory-accounting/`，保存 offset、hash、inode 与 task 身份。
残缺尾行等待下一轮；发生“数据库已记账、checkpoint 未落盘”的崩溃，恢复重放由
已有全局 ID 去重。文件被截断、替换、历史更改或 checkpoint/config 不符明确报错，
不能重置 offset 重新归账。请求缺 usage 仍保留未知，消费金额交现有费用投影。

最后一次审计另外补齐：纠正后的 recall 整体排除 entities／chunks／source_facts
潜藏派生内容；无效 correction 本地校验不会提前使旧记忆失效；本地 audit／usage
journal 写入失败保留上游成功结果并附 `metering_status=unknown`，防止把磁盘故障
包装成云请求失败后重复付费。相应回归与持续记账测试共 **22 项通过**。
