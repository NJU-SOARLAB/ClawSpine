# Qwen 十小时进化：资源与数据预检后启动

本轮为独立新实验 `qwen-preflight-10h-20260925`，保留上一轮未运行记录。启动前
先验证资源与数据；正式十小时从唯一 controller 启动时计时，截止写入 campaign.json，
进程重启不重置。不增加费用、Token或卡时上限；保留并发容量、故障timeout和用户截止。

```mermaid
flowchart LR
  R[发现集群与普通池容量] --> C[选择卡型和 NAS 路线]
  C --> D[任务与运行时文件完整性]
  D --> G[实际调度 GPU 与四场景渲染检查]
  G --> P[同一任务表中的 preflight 回执核验]
  P --> S[DSH 原生冒烟与外层 Codex 观察]
  S --> B[固定双 benchmark 基线]
  B --> E[Codex 论文研究与代码模块候选]
  E --> V[DEV]
  V --> Q[固定 selection 对照]
  Q --> E
  Q --> F[截止收尾与报告]
```

## 已执行的资源和数据检查

无影本地 md-ai-kit 2.3.0查询7个集群。优先选数据已具备、渲染已经实际验证的
`baidu_bj_4090`。其普通池名义空闲与CI池分开记录；最终以作业57571真实分配和
执行为依据，不把CLI的Recommended当作可调度保证。

| 候选 | 此次决定及边界 |
|---|---|
| baidu_bj_4090 | 已分配RTX4090，驱动570.195.03；4场景RGB有变化且深度有限，作业57571已SUCCEEDED释放。 |
| baidu_bj_rtx6000 / PRO6000候选 | 查询时无汇总余量，未提交；不凭集群名称认定GPU代际。 |
| huoshan_bj_4090 | 有名义余量，但NAS、镜像与资产闭包未验证；不同服务商不推定共用NAS。 |
| aliyun_sh_h100 | 历史有数据，但先前图形路径有问题，本轮优先已验证4090。 |

百度北京NAS源 `mt-tutz0R-pfs-haZOBP`，开发机仅文件管理。已核对本轮数据和
依赖闭包27,046项、3,271,155,222字节，无缺失、断链或hash不一致。新run目录
另验99个任务/配置/场景文件、217,941,462字节，20项任务绑定通过。这里的完整性
指本轮需要的闭包，不声称整个HM3D等数据集全量完整。

预检GPU作业57571于15:30:17提交、15:32:11终态。4场景为
5q7pvUzZiYa、b8cTxDM8gDG、D7N2EKCX4Sj、SN83YJsR3w2，均通过RGB非黑图与深度
检查。这是外层的环境可用性检查，不是DSH导航成功，也不代替接下来的原生冒烟。

## 执行配置与职责

保持R2R-CE类和RxR-CE类各6个DEV、4个selection，总20条不同trajectory。
任务、自然语言目标和评分语义沿用固定配置；DEV/selection场景分离。不是官方
完整benchmark，跨版本报告保留实际卡型和站点条件。

每个DSH实例导航、空间记忆生成和上下文压缩统一`qwen3.8-flash`，reasoning off；
embedding保持既定Tongyi接口。外层代码工程与进化提案由`codex --profile krill`
的`gpt-6-astra/high`承担，主动研究论文、作者实现并编写DSH模块，要求实际加载和
调用证据；prompt-only须说明消融目的。主线程低频观察基础设施，不替DSH操作机器人。

GPU最多3个并发，Codex工程/提案1个，普通本地任务2个。actor每题300秒；冒烟
actor180秒、body600秒、外层观察180秒。排队容忍300秒与执行时间分开，不把
等待GPU当作模型失败。依赖缓存和foundation复用，避免重复部署。

每scope的`preflight`是现有任务表的普通command任务：核对固定本地配置hash、
NAS完整性证据、实际GPU/渲染证据与原作业终态后，才允许对应smoke执行。相同部署
在后代复用预检结果；不会每个候选都再开一个GPU探测作业。缺证据/失败仅阻断对应
scope，其他可行任务继续，没有新的人工审核队列。

此前取消宽限期后漏收终态的问题补充为：controller低频只读核对同一job，保留
原始失败，以迟到的终态释放并发预留。不因GPU缺卡提出无效的提示词或源代码修复；
切换集群前重新验证其NAS与运行时。修改部署条件属于后续attempt，不回写历史。

## 可见性与记录

Dashboard维持8895、绑定0.0.0.0；新增“资源与数据预检”位于“外层Codex冒烟接入”
之前，保留基线、DEV进化、selection、消融冻结、holdout与终局报告阶段及原有页面。
资源预检、原生冒烟和有效评分分别展示。每4小时及结束通过用户身份同步飞书。

运行目录：`/home/user/develop/ClawSpineEvolution/qwen-preflight-10h-20260925`。
`launch-support/`保存工程CLI会话回执、源文件manifest、数据hash摘要、GPU探测结果
和集群选择原因；不持久化反复未变化的全量调度日志。实际开始/截止及运行结果
以`campaign.json`和`clean/state.sqlite`的事实投影为准。

## 实际启动

北京时间2026-09-25 15:54:05启动，截止2026-09-26 01:54:05。后台服务
`clawspine-qwen-preflight-10h.service`，Dashboard8895。四小时报告定时19:56、23:56及
结束后01:56，同时有controller终局发布回调。194项自进化测试通过，工程CLI独立
验证104项相关Python和29项Dashboard测试；主线程另验14项Dashboard与3项manifest测试。
飞书已追加本轮方案（含流程图）。

## 启动冒烟发现的接口错误与修复

57574/57575实际分配RTX4090并完成219项foundation与6项candidate消费者校验，但DSH启动时route_notes缺少原生工具output schema/render，导航模型调用为0。保留原smoke失败与旧B0，不记为导航失败或进化提升。补齐canonical返回值与独立render后，用本地实际DSH ToolRuntime.register及输出校验通过，登记B0-r2r_ce-output-v1/B0-rxr_ce-output-v1新基线；controller重新执行冒烟，截止仍为01:54:05。与同一已知故障重复的后台工程修复已取消，费用回执保留。

16:04启动观察：修复后的原生作业57582/57583各有8次真实Qwen调用，route-notes加载回执存在，native状态completed、body已释放。外层Codex冒烟结论仍待出，不据此宣称基线或导航成功。Dashboard浏览器无页面异常，资源预检2/2及原有页面可见。

## 17:52检查与修复发布交接

17:52核查：资源/数据预检2/2通过，但原生冒烟被外层Codex判为证据不足，正式基线0/20、无进化候选。实际图像、左转、空间记忆与STOP已返回；adapter只导出了工具名/状态，漏掉工具参数和结果文本，导致route_notes写入的模型描述和读回无法供观察者判断。

两项后台Astra high修复于16:23和16:31完成，均保存了源码与回归测试；因任务没有配置运行时发布端，未生成runtime_deployment。controller静默跳过未发布修复，16:31至17:52空闲约81分钟。这是编排缺陷，不能称为在正常进化，也不能据此判断Qwen表现差。

补齐确定性的runtime_publication普通command任务：使用显式配置的基础foundation、NAS目标和文件管理host，构建并校验不可变版本，返回发布回执，再由同一controller重新排入smoke→evaluate。仅重排当前active候选，保留retired基线和旧失败。29项相关CPU回归通过，原生证据修复也已汇入主库。

17:58两个deployment任务实际完成并取得NAS发布回执，新冒烟作业57609/57610提交。期间只重启了无运行任务的controller，原始15:54开始和次日01:54截止不变；没有更改评分或强行放行冒烟。当前仍需等外层Codex对新证据判定，不能提前宣布基线通过。


## 19:50 低频观察与已发生的模块接口故障

基线20/20已产生有效结果：R2R DEV 4/6、selection 0/4；RxR DEV 0/6、selection 1/4。首个完成DEV的R2R候选为1/6，尚不能声称进化改善，selection仍在执行。两套基线的外层Codex冒烟都已通过；当前是模块进化阶段。

观察发现另两个模块候选在任何模型调用前启动失败：view-bearings、turn-cycle使用了DSH不接受的JSON Schema type数组。原生process-2日志有明确JsonSchemaError，但外层仅呈现SCHEDULER_FAILED。这不是显卡问题，也不是模型导航失败。19:44，任务表中的工程任务t-9ad9556c721040a9已由krill/gpt-6-astra/high开始处理真实契约校验、错误透传、后续候选反馈和修复部署。实际会话01a0d861-583e-7661-a67e-44bcd54ebc3f；该段记录不宣称修复已经部署。

本次已实际启用确定性observer：健康时15分钟一次，有异常时5分钟一次，systemd每5分钟唤醒并按next_check跳过未到期检查。读取同一任务表和已保存的原生证据，不调用模型、不提交GPU、不替DSH导航。新故障复用正在执行的工程任务；无处理者时只在原任务表创建一次Astra high工程项。同一问题不反复唤醒付费模型；控制器心跳失联、修复结束后仍无恢复证据等情况才升级为需外部介入。

覆盖控制器心跳、全局空闲、完成修复未发布、已确认的Schema启动错误、工程项排队不推进、远端释放待确认。其余未知故障仍需CLI诊断，不能称为全故障自动恢复。退役失败候选仅关闭当前调度告警，不标记插件修复成功。实验结束不自动重开，也不会把未解决故障改绿。

服务clawspine-qwen-observer.timer，日期范围只覆盖本轮至次日01:55；源码固定于campaign/observer-source-v1。Dashboard已读到automatic_monitoring=true、下一次检查时间和两个RECOVERING事件，绑定同一工程任务，无多余外部告警。当前controller和评分worker没有重启。原暂停恢复留下的stopped/operator_stop阶段记录已依据当前心跳纠正并保留恢复事件。

验证：5项observer回归、25项Dashboard/operations相关测试通过，真实服务检查成功。费用/Token/卡时无新增上限。修正四小时报告定时器与内部冷却相互抑制的问题：定时器负责19:56、23:56、01:56节奏，发布仍按快照去重，手动故障报告不再跳过定期报告。原截止仍为2026-09-26 01:54:05。


## 20:25 原生 Schema 契约修复：工程交付，待本任务结束后发布

工程任务 `t-9ad9556c721040a9` 在主工作区完成修复，保留全部旧失败。原始
`t-a5f1f195bdae4b7b`、`t-cf16638f3e1b4ea7` 的两次 attempt 均在模型调用前因
`JsonSchemaError: unsupported JSON schema` 失败：DSH 要求 `.type` 为单个字符串，
不接受 nullable type 数组。adapter、worker 和 scheduler 的包装错误覆盖了原始原因；
repair 的 scope 总数上限又把历史取消任务算入，阻止不同问题的后续修复。

新增 `native_contract.py` 和 `validate_candidate.mjs`，在现有 attempt 的 preparation
阶段调用安装的真实 DSH `ToolRuntime.register`，无 GPU、无模型调用。收据记录
候选哈希、Node/DSH 版本及模块路径/哈希；失败以 `CANDIDATE_PLUGIN_CONTRACT`、
`retryable=false` 返回，不再对同一无效 schema 自动重复提交 GPU。依赖缺失另归
outer runtime。原生日志只提取错误行，保留 first_error；不向 proposal 复制目标谓词、
selection 证据或私有任务内容。后续 proposal 收到真实 schema 限制与可执行校验命令。

controller 按错误、候选源码与 runtime 版本去重普通 repair，每事件一次有界尝试，
不再用取消过的历史任务耗尽全 scope 修复额度。candidate repair 与 runtime repair
分别应用；子候选仍走现有 smoke→DEV，并写 `applied:<repair>` 及子候选/评估 ID，
供现有 observer 判断恢复。stopped/operator_stop 的清理要求同一未到期 campaign
确有当前 controller 所有的运行任务，并先写恢复事件。无第二调度器或审核层。

两份独立子 artifact 已生成，仅将原 module 的 nullable type 数组等价改成 `oneOf`：
`c-8ebce8245c794604-dsh-oneof-v1` 与 `c-fe50502cf1674490-dsh-oneof-v1`。
原候选、attempt、机制及历史结果不变。两个原件均由真实安装的 DSH 复现失败，
两个子件注册通过、原有 Node 测试各 2/2；这不表示 native smoke 或导航评测通过。
DSH tools 为 `0.1.5-rc.2`，模块 SHA256 为
`aaba52bf5d0149355407642b3965c06977d1e9143f5c61bc19429abbe6a11c5d`。
注册检查不会执行工具；需要额外原生服务的插件仍由 smoke 验证。

全部交付位于
`clean/attempts/t-9ad9556c721040a9-1/`：`compatibility-children/` 保存新子件、
原件/子件 validator 收据及 syntax-only patch；`deployment/` 保存以下发布材料：

- `controller-contract-v2/`：以实际 publication-v1 为底稿，只覆盖本次八个文件；
  `source-manifest.json` 固定哈希为
  `067fb7e4dc95bfce660feac39ba183b05d4d5957c4282525db4ec398027b02f6`。
  保留主库已接受的 args/result_text 原生证据修复；未整包发布无关 dirty work。
- `foundation-contract-v2/`：复用现有 runtime_publication.prepare 制作，archive SHA256
  `e82eb23bdd076b2500061c42c2fd21ba84874d6d5c078782d8976fe3bab993bc`；
  本地比对 worker/scheduler/native_contract/adapter 内容通过，尚未发布 NAS。
- `handoff.py` 与 `DEPLOYMENT.md`：本任务结束后暂停新派发、排空任务和待释放作业，
  再更新同一 service/controller；通过普通 repair 和现有 runtime_publication 发布两
  scope，随后采纳两个子件。脚本按 dedupe key 一次入表，检查原截止、冻结哈希和
  当前工程任务已结束；不递归调度、不重开结束实验。隔离任务表采纳/生成 smoke
  依赖测试通过。发布后必须核对实际 PID/cwd/module、NAS 发布和新 attempt 收据。

定向 Python 回归 34/34 通过，覆盖错误透传、真实 DSH 注册、无 GPU/无重复尝试、
历史 repair 配额、版本去重、子件 smoke 依赖与 stale-stop 恢复证据。广泛 Python
检查排除不可访问的嵌套 bwrap namespace 用例后为 208 项中 204 通过、2 失败、2 错误，
剩余问题涉及受限 `/proc` 和 socket。`pnpm check` 的架构/依赖/文档/凭据检查、构建
及类型检查通过，adapter-client Vitest 因 sandbox socket listen EPERM 未通过。
完整日志在 deployment/；不能声称全套验收通过。

复用桌面线程已经部署的 `clawspine-qwen-observer.timer`，未修改其 observer/测试或
Dashboard 归属文件。12:20:05Z 实际 observer-status 为 300 秒检查周期、轮询模型调用
0，两项 Schema 事件为 RECOVERING，绑定当前工程任务。健康 15 分钟、异常 5 分钟的
确定性检查继续生效；CPU 校验本身不关闭原生故障告警。

**本段记录时线上仍为 `controller-publication-v1`；没有新 live repair/task ID，也没有
新的 GPU/导航结果。** 用户明确要求当前工程 worker 不自重启，由桌面线程在完成后
发布。sandbox 也不允许写 campaign 配置、systemd 或 `../progress.md`；待追加的进度
已写入 `deployment/progress-append.md`。原截止保持
`2026-09-25T17:54:05.383067+00:00`，发布前后必须保持原时钟和结果。


## 22:25 状态复核与发布闭环修正

本轮已有40条有效episode结果：20条基线、R2R与RxR各一个完成DEV+selection的候选。R2R候选c-6d75e89cb1564cb0在DEV为1/6（基线4/6），selection为1/4（基线0/4）；RxR候选c-8ecb7ea5243b4c86在DEV为0/6、selection为1/4，均与基线相同。R2R只有一个小selection集合的局部增益，且DEV回退，不能宣布总体稳健提升或正式晋级。当前RxR下一候选正在评测，R2R下一提案运行中。

20:25的工程交付没有自动发布，线上仍使用旧controller；观察器随后把本地工程waiting_external泛化为REMOTE_RELEASE_PENDING，又生成三个工程工作项，其中一个专门诊断这个监控误判。这是外层编排失误，不能归因于GPU容量或Qwen能力。原始失败与用量均保留。

已部署observer修正：仅有mdak/remote执行身份、且没有释放回执的任务可归为远端待释放。本地发布交接独立显示，不再递归生成付费修复任务；原生插件契约错误交给controller的候选repair路径。无模型轮询的5/15分钟节奏不变。两个后续CLI已经测试完成的兼容子件已通过真实DSH注册复核并由外层登记：c-ef8c081d7c8b469d-schema-820534d8、c-bb8063ca90454d10。原父件退役仅表示退出调度，不改写历史，也不证明新件导航通过。

为使20:25工程修复真正上线，22:16暂停新的派发，已有GPU评分与Codex提案继续到自然结束。有限发布命令clawspine-contract-publication.service已启动：排空→部署准备好的controller→通过原任务表发布两个runtime foundation→登记兼容子件→恢复同一轮次。命令不调用模型、不产生新调度器、不改变期限；失败会保留publication-status.json并进入首页告警。源码发布前补充“退役/已取代失败不再排修复、兼容子件采纳后退役失效父件”的去重修正，原CLI源及manifest另存。原source hash不能冒充本次补充后的hash。

此记录时发布状态仍是draining_existing_trials，未声称运行时已上线。真实状态：launch-support/contract-publication-20260925/publication-status.json；原截止仍为2026-09-26 01:54:05，不重启整轮或重跑已完成基线。7项observer、9项原生契约/发布回归及11项Dashboard监控相关测试通过。
