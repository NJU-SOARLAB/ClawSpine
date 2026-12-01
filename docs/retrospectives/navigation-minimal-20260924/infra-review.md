# 八小时最小自进化基础设施复盘

核查日期：2026-09-24。源码版本：44d1a66。范围：2026-09-23 八小时 campaign，重点是 clean 阶段；不与原72小时或此前三小时成绩混算。本报告只审计与提出改进，没有启动新实验、改写历史评分或修改运行代码。

## 判断

本轮完成了“能够跑起来并形成真实闭环”的目标，还没有达到“可以无人值守、经济地扩大实验，并可靠判断进化”的程度。主要瓶颈是有效实验的组织与结束、基础设施错误分类、上下文与重复启动开销，以及多层事实转换。无需再造多Agent监督体系；应把一个controller、一张任务表、一个可复用worker、一套事实投影真正落实。

此前“Dashboard全部正确接入”的结论过满。12页、34接口和372测试通过说明那些已检查路径可用，不等于统计语义和长期运行边界全部正确。本次实读还发现首页会话数/请求数错误、冒烟判定重复、完整闭环布尔值含混及大快照轮询等问题。

## 1. 事实基线与本轮真实完成范围

| 项目 | clean 实际记录 | 含义 |
|---|---:|---|
| 时段 | 16:23:58—23:23:49，北京时间 | 独立新run，前约1小时排障预演不计入 |
| 原计划 | R2R、RxR各1 DEV+1 selection | 共4个不同任务；RxR接入未完成，仅R2R执行评分 |
| 已完成候选 | 54 | 54份不同prompt.md，没有新plugin/module产物 |
| 完整候选对照 | 42 | 同一DEV与同一selection各一次；不是42道独立题 |
| 有效评分 | 86 | 43次DEV、43次selection；包含基线 |
| 已完成selection正差值 | 6 | 六者DEV均失败；无候选两题全成功 |
| Codex提案attempt | 57 | 54完成、3截止取消 |
| GPU调度作业 | 88 | 86评测+2冒烟，均已终态释放 |
| GPU真实allocation时长 | 未记录 | 8.139 GPU·h是生命周期上界，含队列/收集，不能称实际卡时 |
| 后25分钟新提案 | 12 | 9完成、3取消；已知4435605输入+输出token |
| 最后评分attempt结束 | 22:56:44 | 距截止约27分4秒，之后仍生成无法评测的提案 |
| Dashboard实际会话索引 | 60 | 首页仍显示0，属于现存展示错误 |
| 计量单元 | 5104 | 不是5104次已完整可知的独立API调用 |
| 本轮飞书终局同步 | 23:26:37，revision6 | 与终局快照6b6917af12ba3c4d02c9一致 |

有意义的进展：真实4090原生输入/动作/记忆回传；外层Codex证据冒烟；自动提出假设、写候选、DEV和selection评测；局部不可用未堵住R2R；持久化时钟、重启恢复、远端释放及最终报告均工作。不能把这些工程成果直接叫导航能力提高。

## 2. 现有架构：简化了一半，事实解释仍分散

```mermaid
flowchart TD
  C[单一 controller] <--> T[SQLite tasks / attempts / evaluations / usage]
  C --> W[可复用 worker 接口]
  W --> P[Codex CLI 假设与候选]
  W --> G[md-ak 单项作业]
  G --> N[bootstrap + Habitat + 原生 DSH + memory]
  T --> F[Python project.py]
  F --> J[reports/evolution.json]
  T --> D[Node details 再读 SQLite]
  R[scheduler / bootstrap / integrity / replay / session 文件] --> D
  J --> D
  D --> A[v2-legacy 适配与再次统计]
  A --> U[原版12页 / CSV / 图表]
  J --> Q[Python 汇总 / 飞书]
```

保留原UI是正确的。风险是Dashboard不只做显示映射，还重新推断分母、阶段、smoke、GPU、用量和进化结论。Python、Node、组件能各自“正确”，合起来却表达不同事实。下一轮应集中公共事实定义，原UI只消费显示契约，重型媒体/会话按需读取。

## 3. 进化框架与调度

### 3.1 末段产生大量无法验证的提案（P0，已证实）

store.claim用task.timeout_seconds检查能否在截止前完成。GPU评测上限1500秒，而proposal没有同样的链路检查。最后25分钟评测被RUN_LIMIT拒绝，规划器却继续生成提案；这些候选又被不可用状态排除，规划器便从其他节点继续扩展。

12个末段提案中，9个完成，已知input4360749、output74856、cached input3557888；约占整轮提案已知input+output的18.8%。三个被取消的提案用量缺失，因此这还是已知下界。一次任务的超时上限也不是其实际时长：评测attempt平均335秒、中位397秒，1500秒用于故障兜底，却被当作排程估计。

改法：把故障超时、实际预期耗时、用户总截止分开。生成proposal前检查完整“实现→DEV→selection→收集”的剩余容量；已有候选优先完成验证，收尾时不再制造本轮无从验证的候选。不要增加花费/Token预算门槛；这是执行已授权目标与截止的排程逻辑。验收用虚拟时钟覆盖正常、尾窗和慢作业，要求尾窗不再出现“提案成功→必然RUN_LIMIT”的循环。

### 3.2 一个并发槽同时代表CPU和GPU（P1，已证实）

max_workers=3同时限制Codex提案、GPU评测、聊天和完整性检测。已记录interval中，有约93分钟三个proposal同时运行；没有GPU任务生命周期覆盖的时间约101分钟。这里是任务区间代理，不能当GPU利用率，但足以表明调度呈“批量提案→批量评测”的波次。paired_before_expand只约束已经登记的子候选，多个在途proposal尚未成为candidate时仍可同时占槽。

改法：仍在同一个任务表中声明CPU/Codex并发、GPU并发，以及每scope在途候选状态。一个候选等待GPU时不必阻止另一独立scope准备；但不能让同scope多个还未落地的提案绕开配对顺序。并发数是容量，不是费用预算。以GPU工作持续性、可用评测/小时和已完成对照/提案衡量。

### 3.3 HGM在单样本配置下主要变成继续扩分支（P1）

每候选仅1个DEV，第一次测完即耗尽评测集合；search.py的evaluation_exhausted_clade_thompson继续扩展路径使系统不断写新prompt。HGM算法存在不等于获得了有辨别力的反馈。基线也只测一次，被所有候选重复引用；没有重复seed估计随机波动。

改法：先用少量重复基线估计噪声，给候选至少一个可验证的行为预期和其反例；对于有潜力的分支先复测，而不是每次都扩一个新节点。selection继续与DEV隔离，独立确认集在最终阶段使用。不要加入“必须先正分才允许探索”的机械门槛，保留低分分支的探索价值。

### 3.4 假设未进入机器可验证的指标（P1）

候选提出“少反向扫描、少重复查看朝向、24动作内找到通路”等机制，实际比较却基本只收SR/SPL/NE/nDTW。缺少adoption_check、机制结果、反例保留与是否值得继续的结论。54个产物均只有prompt.md；相对334字节种子，中位2051.5字节，约6.1倍。没有证据证明文字变长或多分支就是模块积累。

改法：proposal返回最小结构：mechanism、prediction、falsification、changed_artifacts、comparison_scope。沿用worker输出记录实际行为证据，不增加review队列。常见通用行为指标可由工具轨迹计算：无效旋转循环、停下前目标证据、重复观察比例、动作后是否重定位。长度/用量作为排序和压缩对照的维度，不设置新的硬token预算。

### 3.5 工程修复权限与候选修改边界仍未闭合（P1）

clean配置repair.enabled=false，避免导航模型尝试修API是合理的，但也意味着首小时后出现明确工程问题时没有自动诊断任务。现有repair函数复制candidate源码，而本轮candidate只含prompt.md；即便开启，它也不自然具备修复外层bootstrap/transport的正确部署目标。

改法：任务表中同为普通work item，区分artifact_target=candidate或runtime；API/传感器/部署故障由Astra工程任务处理，产出新runtime版本，只供未来attempt使用；提示词失败由proposal处理。一次原因分类、一次有限恢复或标为scope暂不可用即可，不新增监督器和形式审核。

## 4. API与原生执行链

### 4.1 确认存在一次API错误被计为模型失败（P0）

nativeTurnEnded只返回“是否结束”，dispatchNativeTrial把结束统一映射成model_incomplete。clean的t-e6a6e07136854069-1中实际turn/end为reason.kind=error，code=TIMEOUT，message为pi-ai stream idle timeout after 45000ms；该DEV却进入valid评分，success=false。

这与正常模型说完话而未调用工具不同。下一轮需保留原生finish原因，区分：模型主动结束未达成目标、评测动作/时间上限、provider流中断、transport不可用、controller取消。前两者可为有效模型失败，后几者按具体原因成为无效测量/取消。原本错误记录保留，另加分析纠正，不把历史失败改写为成功。

验收：HTTP失败、200后中断、工具返回错误、正常text-only结束、真正STOP、动作超时分别造小fixture，并验证外层任务、评分、usage、释放共同结论。此修复比新增导航提示词更优先。

### 4.2 冒烟通过不能证明所有输入和行为都稳定（P0/P1）

两列burn-in冒烟通过；clean RxR只观察并描述图像，然后输出“接下来转向”却结束，没有动作、memory检索或STOP。此时证据支持“模型没有完成接入任务”，不支持“RxR API坏了”。max_attempts=1及repair disabled将整列永久不可用，导致一个行为偶发性收缩了实验覆盖。

改法：保持同一小smoke任务与外层Codex看证据的要求，同时记录传感器、schema、工具回执、模型遵循各自结果和failure_domain。对证据不足或瞬时错误允许预声明的一次新attempt诊断；不得一直重试直到通过，也不得把旧fail覆盖成pass。确定能力缺口才冻结该scope；其他scope照常推进。

### 4.3 已有证据不支持“全程API没接通”（应保留的正面结论）

86次计分receipt均记录admitted、released、inputs_unchanged、model_binding_verified、prompt_wire_verified。3031条生成请求中2989条为HTTP200且无proxy error；42条AbortError是截止/取消等混合，不能统一判定为服务故障。21个model_incomplete是正常文本回合结束，另1个才是上述真正stream idle错误。

真实模型/提示词和memory图像回传已可审计，不应再次从“有没有配好key”开始盲目重做。下一步补完成语义与逐请求时间/错误传播，保留模型行为失败的有效观测。

### 4.4 上下文与请求体偏大（P1）

clean总账Qwen input197240714，其中cached190043136，约96.35%；output232406。原生请求样本首轮约18.5–19k输入token，单请求最高约149k；捕获的session仅见一次完整compaction、少量prune。不能由累积token推断全部为未缓存实付，但它清楚显示上下文重复传输与处理负担。

改法：使用现有DSH的上下文整理/裁剪接口，保留当前指令进度、局部空间记忆索引、最近有效图像、动作回执，替换重复老图和工具schema；明确按需调memory。先冻结对照测试无整理/有整理，观察首token延迟、输入/缓存/输出、错误率、有效动作/分钟与成功率。上下文容量策略不等于给用户设置消费预算，不应截断关键证据。

### 4.5 部署closure与黑图定位（P1）

首次--host子命令参数错位在GPU提交前失败；第二次native-a3仅复制symlink、native-a2目标缺失，导致已通过独立渲染对照但原生DSH启动失败。4090两姿态六PNG与健康L20Z逐字节一致，因此证明可用环境，不能证明全部H100型号有缺陷。

改法：在开发机只做文件管理，GPU仍经无影md-ak。发布实际runtime closure：解析symlink目标、关键archive字节、镜像、Python/Node/ABI、数据manifest和凭据引用；缓存首次消费者校验结果。下次启动前使用完全相同worker入口的小测试。记录GPU UUID、驱动、EGL/CUDA与scene/camera绑定，坏节点隔离，不把卡型名当根因。

### 4.6 本地有效与官方等价需要独立字段（P1）

实际effective-config保留source_contract_reviewed_runtime_parity_pending、passed=false，
上游声明Habitat0.1.7而实际Habitat-Sim0.3.3；本轮页面已有official_equivalence=false，
所以这里不是把本地比较全部作废的理由，也不应再加一套形式审核来阻塞流程。
应分开execution_valid、local_comparison_eligible、official_parity_verified、
runtime_version。当前能支持同一冻结运行时的局部对照，不能宣称官方VLN成绩。
若下一轮追求官方等价，再用固定轨迹/动作/测量回归验证真实差异；此前仅保持
清楚标签即可。同样，正常text-only未行动是有效的模型失败，不应因为0动作就从
分母剔除；provider错误才需要单独判断输入/执行是否失效。

### 4.7 评估信息可见性与可重放性（P2）

proposal目前默认workspace-write，并非所有调用都danger-full-access；然而读权限
是否真正隔离selection仍需专门验证。prompt文字禁止读数据库和selection不能
单独证明数据隔离。应向外层提案只提供父候选与公开DEV证据目录，测试selection
canary不可见；本次未发现已发生的答案泄漏，不作泄漏断言。

搜索rng把全局MAX(events.id)写进seed；聊天、手动检测与用量补记也推进这个序号。
因此相同实验测量下，操作界面可能改变下次抽样结果。改用独立search_decision_index
和固定seed，决策时保存候选集合/采样/测量revision；不需要新服务。

## 5. 资源复用、开销与计量

每次评测独立md-ak job，本轮88次GPU作业；bootstrap每次解压多份archive、检查源码、pip安装固定离线依赖，再启动原生组件。评测attempt平均335.3秒，内部episode平均253.2秒，差约82秒/项；这里还包含发布、排队、收集等，并非都能归因bootstrap，更不能当GPUallocation时长。

建议先做同一候选的小批多episode：一次job/运行时准备，多次episode reset，每题独立DSH session/memory/观测，批次关闭释放；不用马上造跨节点长期worker池。先验证reset隔离，不让共享进程带入上题记忆或场景残留。现有worker.run_batch可复用，关键是Habitat的真实生命周期还要配合，而不仅把batch_size改大。

外层Codex提案中位执行约330秒，单次输入累计约几十万，既含多次模型输入也有缓存。所有proposal均fresh work item，不是一个无限增长的后台session；因此“全是超长session没压缩”不是准确归因。应提供短证据包、父版本最小diff、必要关键帧和失败模式，避免每次重新检索大量历史轨迹。

账本改善已完成：CPU尝试与GPU分配分开；Krill 190/840算法；未知订阅配额不从Token反推；探针五条原始记录补入统一usage并幂等去重。仍缺：scheduler allocation_start/end、逐请求request_id/attempt_id/时间、取消前用量checkpoint，以及未登记外层人工修复会话的成本覆盖。46个计量单元缺输入/输出，不能将99%左右字段完整率称为“全研发费用覆盖”。

## 6. Dashboard：从接通修补走向单一事实合同

### 6.1 仍在现场存在的问题

| 问题 | 实读证据 | 改进 |
|---|---|---|
| 首页会话/请求数为伪0 | usage.provider_requests=0、codex_sessions=0；真实session index60；计量回执5104 | 分开receipt count、known API calls、session count；未知不转0，session取真实索引 |
| 阶段条重复判断smoke | v2-execution-progress仍按任意历史pass而非最新scope/model判定 | 直接消费controller phase_readiness，不写第二套放行规则 |
| “完整闭环”布尔值含义混杂 | 已有42组完整R2R对照，full_iteration_complete仍false | 分开loop_demonstrated、coverage_complete、improvement_verified；本轮为真/假/未证实 |
| health可掩盖投影滞后 | details版本错位返回lastContext，health仍healthy | 显示controller_alive、fact_revision/view_revision、stale_age和终态，旧数据可保留但标stale |
| 当前snapshot过大 | 实际HTTP body5669697字节，无压缩，每10s拉取 | 首页摘要按revision/ETag刷新；页内细节分页/按需，先不引入新服务 |
| 同snapshot ID可能不同展示 | 费用/媒体/检测更新以detail revision变化，但外部仍只给controller snapshot ID | 公开fact_revision+view_revision以及各资产版本，报告绑定实际组合 |
| 长会话最新内容不可见 | 读文件头4MiB/500条，展开时只在status/ended改变再拉 | 以cursor读取最新公开消息和历史分页，running时读取增量 |
| Session绑定靠扫描兜底 | activeSession扫近三日日志按prompt前缀与时间匹配 | worker得到nativeSID立即持久化；扫描仅历史恢复 |

5.67MB每10秒意味着单可见页面约34MB/分钟、2GB/小时的snapshot流量，尚未计health和其他请求。当前规模就已出现，不必等上千任务再处理。原始dashboard事实与legacy派生数据在同包重复，是主要可削减项。SQL LIMIT10000/100000未来还会静默截断，应聚合/分页并报告截断状态。

### 6.2 完整性检查中的算法覆盖契约

已发现并修正：Quick不执行context_canary，旧逻辑将未测当失败，从而引发额外Full ModelTrace。实际一次检查发生4次ModelTrace及10次AIG请求。新逻辑将仅token粗估差异标提示，未测长上下文保持UNKNOWN；旧raw FAILED/QUARANTINED保留，另有版本化解释。下一步按算法声明required/optional/not_tested字段，让展示和触发额外检查共用这份覆盖契约，而不维护多份例外条件。

### 6.3 报告与版本

终局飞书发布成功，快照一致，这是已经完成的链路。尚需通用化：本轮硬编码文件名/文档链接/systemd绝对路径应放run manifest；四小时更新与终局发布都由明确的报告任务配置，不依赖聊天记忆。Dashboard POST桥接当前main仓库，而controller运行冻结副本，未来版本不兼容可能破坏在跑campaign；应绑定该campaign的CLI命令与schema版本。

发布版本至少显示：dashboard构建commit、controller版本、runtime foundation和每候选hash。未知则显示未知，不把main最新commit冒充所有远端正在运行的版本。

## 7. 测试为何通过仍持续漏接

372项测试中大量验证局部字段、fixture和渲染，12页/34端点HTTP200也只说明通路存在。它们没有充分检查跨层事实等价：真实会话60却首页0、同一smoke前后不同判定、完整闭环false等均可漏过。

增加少量价值更高的合同测试：

1. 一份脱敏真实运行输入，从controller到HTTP、DOM、CSV、Markdown/飞书快照核对同run、分母、状态、token和session数。
2. 同scope先pass后fail、切model、仅一路benchmark可用、部分候选截止，判断应一致且不伪称全部失败或完成。
3. 正常text-only结束、200后stream error、工具错误、deadline取消、真实STOP分型。
4. 启动后崩溃、submit成功但CLI失联、收集失败、阶段切换重启，从同task恢复且不重复GPU提交。
5. 新run根目录、另一个NAS、symlink目标缺失、密钥轮换/额度耗尽，使用同worker入口。
6. 运行20→200→2000任务、长session和高频artifact更新，检查快照大小/延迟/分页/资源去重，不发送付费请求。

保留已有基础测试，不以数量为目标；每次修复绑定一个真实失败样本，故障注入模拟足够时不额外跑GPU。

## 8. 最小优化架构与实施顺序

```mermaid
flowchart LR
  C[唯一 controller<br/>派单与deadline/drain] <--> T[同一任务表<br/>proposal / eval / repair / report]
  T --> W[同一worker接口<br/>CPU Codex或GPU小批]
  W --> E[版本化执行事实<br/>原生终态 / API用量 / 资源 / 资产]
  E --> T
  T --> P[唯一事实投影<br/>scope状态 / 分母 / 配对 / 费用 / 会话索引]
  P --> D[保留12页UI<br/>摘要与按需详情]
  P --> R[同源报告 / 飞书]
  E --> A[原始会话与媒体<br/>按ID读取]
  D --> A
```

| 优先级 | 改动 | 完成标准 |
|---|---|---|
| P0 | 原生终态/API故障分类 | 正常文本结束与stream错误不再同类计分；评分/usage/释放一致 |
| P0 | 末段drain与完整迭代容量 | 不再创建必然无法评测的提案，保留用户截止，无消费上限 |
| P0 | 冒烟原因分型与局部恢复 | actor未完成不误报API坏；一次限定诊断或明确跳过不堵其他范围 |
| P0 | Dashboard计数/状态唯一合同 | 真实60会话不显示0；smoke、闭环、coverage、健康语义一致 |
| P1 | 小批共享运行时、候选状态/资源槽 | 缩短启动/收集开销，独立session/reset验收通过 |
| P1 | 用量checkpoint、逐请求与allocation时间 | 取消不丢已知用量；GPU实耗与生命周期上界可区分 |
| P1 | 短证据包、上下文整理、重复基线 | 减少无信息输入；同条件对照验证不牺牲任务效果 |
| P1 | summary/detailed API与分页 | 摘要不夹带全量raw资料，revision不变可304，保留12页 |
| P2 | runtime可移植包与报告manifest | 新NAS/新run只换配置，不复制旧轮路径或手动拼部署 |

建议按顺序完成：先修“错误不能进入学习信号”和尾窗浪费；再做很小的新run验收上述四类P0；然后改worker复用与计量；最后才扩大任务数和模块演化。不要新增监督Agent层级、review-of-review、审批流水或另一个账本，也不需要重写前端。

## 9. 证据与源码入口

机器摘要：[infra-evidence.json](infra-evidence.json)。原始campaign位于`/home/user/develop/ClawSpineEvolution/overnight-20260923`。

- [controller](../../../tools/self_evolution/controller.py)、[store](../../../tools/self_evolution/store.py)、[search](../../../tools/self_evolution/search.py)、[phases](../../../tools/self_evolution/phases.py)
- [native trial](../../../playground/benchmark/navigation/habitat/native-trial.mjs)、[Habitat adapter](../../../tools/self_evolution/habitat_adapter.py)、[bootstrap](../../../tools/self_evolution/habitat_bootstrap.py)、[smoke](../../../tools/self_evolution/smoke.py)
- [Dashboard details](../../../tools/self-evolution-dashboard/src/self-evolution-v2-details.mjs)、[server](../../../tools/self-evolution-dashboard/src/self-evolution-v2-server.mjs)、[stages](../../../tools/self-evolution-dashboard/src/v2-execution-progress.mjs)
- [前轮接入审计](../../self-evolution/dashboard-wiring-audit-20260923.md)、[本轮执行记录](../../self-evolution/overnight-iteration-20260923.md)

本报告明确区分现存已证实问题、已修复历史问题和设计建议；不把任务生命周期占用当GPU利用率、不把cached input当新增uncached付费、不把42对照当42独立任务，也不将组件验收当作导航进化。
