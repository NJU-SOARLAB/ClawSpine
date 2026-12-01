> 2026-09-21 归档说明：本页记录本轮结束时的设计/规则/状态，不自动授权继续运行；当前准则与后续简化设计见 [入口](README.md)。原运行专属链接在归仓后可能仅能通过源码归档定位。

# Outer model-routing policy

2026-09-20 user override: systematic self-evolution retrospectives use
`gpt-6-astra` / `xhigh`, with no ultra or subagent expansion. Their selected code
implementation uses Astra high. See [research cycle](research-cycle.md) for the
bounded dispatch and decision contract. Other task routing remains unchanged.

Policy version: `2026-09-18-user-role-policy-v1`. Owner: user policy / Astra implementation; update only on explicit policy or a verified prospective alias change. Executable mapping: [model_routing.py](../../../../control/model_routing.py). Original signed-off scope: [task and full matrix](../../../../control/maintenance/model-routing-docs-20260918T175445Z/task.md). These are run-host-only implementation links.

## Complete user-confirmed table

# 用户确认的外层自进化任务分工表

生效准则：所有代码开发、模块修改、导航提示词实施、跨组件修复和未知根因复杂排障均由 GPT-6 Astra high 承担。统计与费用分析由 GPT-5.6 Terra high 承担；日常协调由 GPT-5.6 Sol medium 承担。数据统计任务如果需要修改统计程序，应把代码修改单独转交 Astra high。此分工针对外层开发与实验组织，不改变内层被测 DSH 模型。

| 任务类别 | 具体范围 | 模型与推理强度 | 交付与转交规则 |
|---|---|---|---|
| 确定性监控 | 作业状态、超时、GPU预算、截止时间、事件去重 | 脚本，无LLM | 输出结构化状态；未知异常转代理 |
| 常规结果收集与计算 | 回执、哈希、配对、已有指标 | 脚本，无LLM | 保留所有样本和失败；数据矛盾交Terra |
| 日常进度协调 | 已确定任务分配、依赖、交接、实时计划 | GPT-5.6 Sol medium | 需要开发、排障或研究决策时转Astra |
| 按既有流程执行 | 已审核部署、收集、停止、恢复步骤 | 脚本 / GPT-5.6 Sol medium | 不自行修改程序或实验条件；修改转Astra |
| 数据统计与结果整理 | 成功率、路径指标、耗时、失败分布、模型对比 | GPT-5.6 Terra high | 可追溯统计；科学归因与晋级转Astra |
| Token与费用分析 | 模型/provider用量、缓存、套餐分摊、费用趋势 | GPT-5.6 Terra high | 实际/估算/未知分开；计量代码修改转Astra |
| 日志与轨迹分析 | 错误分布、上下文增长、工具调用、行为证据 | GPT-5.6 Terra high | 输出证据和未解问题；复杂根因转Astra |
| 文档整理与进度发布 | 索引、已有结论、实时计划、飞书 | GPT-5.6 Sol medium；定时发布脚本 | 不发明结论；技术准则Astra审阅 |
| 资料提取与对比 | 论文、已有模块、实验记录结构化整理 | GPT-5.6 Terra high | 给Astra带来源的研究材料 |
| 所有代码开发 | 新功能、脚本、测试、Dashboard前后端、部署配置逻辑 | GPT-6 Astra high | 包括明确的小修复，不下放Sol/Terra |
| 跨组件工程修复 | DSH、ClawSpine、记忆插件、仿真、进程和资源释放 | GPT-6 Astra high | 分析、修复、验证、经验记录 |
| 未知根因复杂故障 | NAS、网络、渲染器、驱动、资产、并发时序 | GPT-6 Astra high | 有界诊断、健康分支并行、必要外部告警 |
| 导航提示词与模块实施 | 提示词、记忆策略、工具/插件 | GPT-6 Astra high | 按假设新候选，不改运行中的冻结试验 |
| 新proposal与实验设计 | 假设、控制变量、消融、任务与评价设计 | GPT-6 Astra high；困难xhigh | 假设、证伪条件、预算、预期证据 |
| 科学判断与候选晋级 | 因果、混杂、采纳、评价语义 | GPT-6 Astra high / xhigh | pipeline跑通与任务成功分开；失败分母保留 |
| 复杂专项研究 | 多路线调查、独立反证、阶段性重规划 | GPT-6 Astra ultra，按需 | 明确子任务、子代理模型和预算；非常驻默认 |
| 被测导航与空间记忆 | DSH实例内导航和记忆语言请求 | 同实例Qwen / DeepSeek | 不随外层分工变化；embedding独立 |
| 模型服务验真 | 实际provider/目标模型检查 | 被检查的目标模型 | 不换模型冒充原目标检查 |

当前组合：gpt-6-astra + gpt-5.6-sol + gpt-5.6-terra。未来GPT-6 Sol/Terra发布后，核实准确ID、Krill支持及基本能力，再切换角色映射；历史真实模型不回写，不预先构造可用ID。

CLI交付要求：把本表完整写入自进化文档的canonical model-routing policy，并从README/实时计划/运行准则链接；runtime实现应覆盖所有行的职责和转交关系。映射可以将同模型/同职责类别合并到少量明确task_kind，但不丢失这些边界。原始用户输入保留于此，文档与runtime版本须互相引用。

## Executable contract

`development` and `repair` map to Astra high; `science` maps to Astra high with explicit `research_effort=xhigh` allowed. `analysis` maps to Terra high; `coordination` maps to Sol medium. Code/prompt/implementation, statistics/expense/logs/sources, progress/documentation/procedure and hypothesis/promotion/evaluation aliases are defined in the source. Unknown or mixed work maps to development. `poll`, `collect`, `budget`, `metrics`, `feishu`, `media` refuse LLM dispatch and remain deterministic. Ultra is intentionally unavailable in this routine dispatcher; exceptional research uses an explicit decomposed budget/worker plan outside this routine dispatcher. Existing user authorization is sufficient when it already covers that plan; no automatic new approval requirement is implied.

Manual and automatic event objects carry `task_kind`; manual requests retain priority and their own consumption marker. Successful turns return required `next_task_kind` with bounded `next_actions` and `evidence_paths`. Missing/invalid kinds become development. A code need or scientific decision discovered in an analysis/coordination turn hands off to Astra; these roles receive read-only prompts and cannot authorize code or trial changes. The primary stage SID is unchanged. Role session keys are `stage:analysis` and `stage:coordination`, serialized by the same supervisor. Historical per-review models are immutable.

```mermaid
flowchart TD
  E[Explicit event or previous next_task_kind] --> K{Task kind}
  K -->|known collection or polling| S[Deterministic scripts]
  K -->|coordination| O[Sol medium]
  K -->|analysis| T[Terra high]
  K -->|code, fault, science, unknown or mixed| A[Astra high]
  O -->|code or scientific decision needed| A
  T -->|code or scientific decision needed| A
  A -->|explicit difficult science| X[Astra xhigh]
  A --> R[Bounded result and next owner]
  O --> R
  T --> R
```

## Actual identity, accounting and bounded launch

All outer routes use global `--profile krill`, explicit `-m` and `model_reasoning_effort`, the existing CODEX_HOME, native compaction180000 and tool output6000. Profile endpoint/protocol/provider must match; model override is restricted to the three current exact IDs. Availability is established by a real call, never from a profile default. No subscription/provider fallback. A cheaper-role backend failure becomes a scoped role blocker and a bounded Astra diagnostic handoff. A shared invalid profile blocks scheduling visibly.

Use [maintenance_launcher.py](../../../../control/maintenance_launcher.py) for newly authorized bounded maintenance. Example from the run root:

```bash
/usr/bin/python3 control/maintenance_launcher.py \
  --work control/maintenance/NEW-UNIQUE-ID \
  --task-kind development --prompt-file control/maintenance/NEW-TASK.md --timeout 1800
```

Do not reuse a dispatch directory. The launcher refuses to overwrite dispatch history, writes Recorder transcripts, exact argv, observed session model/provider/effort, bounded completion and unknown actual billing. Existing maintenance owners are not migrated by editing their historical dispatch. The latest CLI configuration reference is [official Codex configuration](https://developers.openai.com/codex/config-reference); local provider access evidence is separate.

Usage is incremental per session checkpoint in the audit event ledger, attributed to the selected model/provider. Dashboard reconciles registered cumulative checkpoints once and excludes their mirrored delta events; existing request-level metadata partitions historical provider/model switches. Cumulative totals are never summed as independent calls. Unknown cost stays unknown.

## Validation and limits

One useful no-tool smoke per cheaper role ran through the exact shared launcher. Sol medium identity/transport and handoff passed. Terra high identity/transport passed, **content validation failed**: it reversed timeout/model-incomplete counts and confused semantic success with lifecycle completion. Correct frozen totals are 10/32 completed=31.25%,16/32 timeout=50%,6/32 model-incomplete=18.75%; semantic success is separately Qwen0/8 versus1/8 and DeepSeek1/8 versus1/8. No second smoke was issued. This is a scoped analysis-quality limitation, not evidence of provider unavailability. Scientific decisions remain Astra-owned. Evidence: [routing delivery](../../../../reports/model-routing-delivery.json). CLI metadata is not independent attestation of upstream weights.

## Future alias upgrade / rollback

Current aliases remain exact `gpt-5.6-sol` and `gpt-5.6-terra`. After actual release, verify the exact published ID, Krill availability and one useful bounded capability check; record requested/observed model, effort, cost coverage and result. Astra implements a prospective mapping update only after those checks. Preserve previous mapping and source hash for rollback, retain historical identities and switch only at an idle boundary. Do not invent GPT-6 family IDs or schedule a release-polling LLM loop. Revert the mapping if capability/provider validation fails; never relabel the failed attempt.

### Final integration review: statistical authority

The old smoke prompt supplied four ratios without explicitly calling them semantic-success counts; that label ambiguity is separate from the unequivocal error of swapping16timeouts and6model-incomplete. The input explicitly named those lifecycle outcomes. Source-bound production packets now label dimensions and include source hashes, counts, assigned denominators and computed rates. Structured validation rejects conflicting claims; all Terra prose remains unverified until Astra reviews it. Official summaries are rendered from deterministic facts, never copied from Terra prose. The raw failed sample remains immutable. No extra paid rerun.


## 2026-09-20 oversight setting update

User explicitly upgraded the independent whole-run overseer to gpt-6-astra/xhigh and a500000-token native compaction threshold. The30-minute cadence, dedicated persistent SID, role boundary and durable memo remain. Scientific review remains xhigh; code execution remains high. This supersedes the earlier oversight-low setting only.
