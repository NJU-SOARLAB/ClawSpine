# 2026-09-23 全页面接入验收

保留原12页。当前数据转换包含稳定的阶段起点与完整配置分母、真实GPU调度登记、
原生工程会话/手动对话分区、DEV与selection阶段、可播放观测帧回放、同源报告和
用户身份飞书回执。页面刷新不触发模型。实际测量缺失保留unknown并说明来源，
不把未配置holdout/消融、未执行检测或实际GPU时长缺失填0。

接入矩阵、已修复错误与运行证据见
[完整审计](../../docs/self-evolution/dashboard-wiring-audit-20260923.md)。
以下带日期段落是历史约定；运行入口以本文当前约定和AGENTS用户修正为准。

# 2026-09-23 功能接入修复（当前约定）

原Dashboard完整组件保留，controller拥有唯一任务表。GET只读取事实，用户点击
发送/检测才通过狭窄POST入口提交conversation/integrity任务；无登录和来源IP限制。
页面令牌仅防跨站误提交，不是用户认证。真实持续对话使用同一个CodexSID续接。
当前ModelTrace+AIG由手动Quick/Full任务执行，结果实时投影，不是只有历史数据。

实际执行进度显示环境/冒烟、固定基线、DEV迭代、selection配对、消融冻结、
holdout、报告交付7阶段，每阶段以自己的证据判定完成，未配置阶段仍可见。
不设置默认消费或时长预算。实际运行关闭与controller对话服务可独立；
conversation-only模式不会恢复旧GPU任务。

维护说明与完整功能验收见 `docs/self-evolution/infrastructure-repair-20260923.md`。
以下历史说明中“所有POST拒绝”和“仅只读会话”的约定已被用户明确修改。

---

# 原版 Dashboard + 当前 controller 事实（2026-09-22）

主页面直接复用原 app.jsx 和完整组件，未使用 v2 仿制页面。v2-legacy-* 只读
适配层将当前任务、评测、用量、会话转换成原页面数据合同；不会导入旧调度器。
原模型指标、React Flow谱系、费用多图和筛选、Codex会话、报告导出均保留。
完整性可切换当前绑定与历史ModelTrace/AIG证据，未产生的验证保持未知。
实际观测帧通过scripts/build-native-replays.py生成标注清楚的MP4回放。

新运行API /api/snapshot为原UI兼容投影；/api/controller.json为原始v2。
历史8896继续保留完整旧运行；当前8895与后台实验任务独立。
详细迁移及验证见docs/self-evolution/dashboard-restoration-20260922.md。

---

以下保留此前迁移说明；其中v2独立页面和仅三个API的描述已经不适用于当前入口。

# 精简运行时：一个事实投影（2026-09-21）

新实验使用 [tools/self_evolution](../self_evolution) 的 controller、统一任务表和可复用 worker。本 Dashboard 只消费 controller 发布的 `reports/evolution.json`，不会启动另一套调度、审阅或付费巡检。

```sh
npm ci
npm run build
RUN_ROOT=/absolute/path/to/v2-run npm start
```

`RUN_ROOT/evolution.json` 的 `schema` 必须是 `self-evolution.v2`。此 marker 在载入旧 Collector、IntegrityScheduler、oversight 等模块**之前**决定服务路径；v2 不要求 `run.json`，不创建 Dashboard SQLite、不写实验目录、不扫描历史日志、不自动修复或改写任务。唯一事实库是 controller 管理的 `state.sqlite`，Dashboard 没有它的读写连接。投影缺失或损坏返回 HTTP 503，不回退到历史成绩。只刷新页面不会消耗模型 token。

v2 页面集中展示：

- 唯一任务表中的任务、实际尝试次数、最新错误，以及确实需要外部介入的提示；任务 `done` 表示执行结束，不能当作导航成功。
- 候选家族树和节点详情；搜索分配值与导航成功率分开，创建候选不代表提升。
- 按 scope、candidate、model、split 展示计划单位、有效评测、成功、有效失败、基础设施失败尝试、未运行、待完成；不合并跨范围成功率，不将封存分数或未测结果显示为零。
- 按 Provider × model 展示实际输入、缓存输入、输出及未知用量请求；费用与 GPU 卡时的未知部分明确保留。GPU 预留和已测卡时分别展示，预留不计为已消耗。
- 最新事件和同源 JSON 导出。没有网页命令执行、对话派单、模型调用或任务修改接口。

默认单一监听为 `0.0.0.0:8895`，无用户名密码、无来源限制；不建立公网代理或隧道。v2 的 API 仅支持 `GET/HEAD /api/snapshot`、`/api/export.json`、`/api/health`；其他方法返回 405。health 表示投影可读，不替 controller 判断任务健康。活动页面每 15 秒读取一次投影，结束后每 60 秒；隐藏页面停止读取，重新可见时刷新。HTTP 请求不会触发后台采集。

验证：`npm test` 包含 v2 真实入口隔离测试（禁止导入旧 collector / integrity / oversight / subprocess）、连续轮询零写入、当前投影替换、损坏投影、只读端点，以及空值、候选树和成绩展示测试。fixture 浏览器验证覆盖桌面／窄屏、节点选择、任务过滤和无页面异常。

旧 `run.json` 实验现在也**默认仅读归档**：读取已保存的 `reports/report_snapshot.json` 与费用趋势历史 anchors，不创建 Collector、不开数据库、不扫描日志、不启动 Model Integrity 定时器，也不连接监督 socket。`/api/oversight` 只展示预先导出的公开 `reports/oversight_snapshot.json`；未导出则明确显示暂无公开归档，不去读原始私有日志。所有 POST 均拒绝，页面隐藏对话输入与巡检按钮。

`SELF_EVOLUTION_ARCHIVE_ONLY=1` 可显式强制归档模式。只有手动设置 `SELF_EVOLUTION_LEGACY_INTERACTIVE=1` 且未强制归档时才恢复旧 Collector、IntegrityScheduler 和 oversight RPC；此兼容开关不用于已结束实验，也不影响 v2。迁移旧展示服务可保留 `RUN_ROOT` 和 8895 端口，将入口改为本仓库 `src/server.mjs`，并设置 `SELF_EVOLUTION_ARCHIVE_ONLY=1`。

下文为已结束的 72 小时实验的**历史兼容说明**。涉及可写采集器、模型监督或对话派单的说明只适用于显式启用的旧模式，不是默认启动行为；旧审阅/监督的权限、模型及运行记录不向新实验继承。代码修改本身没有重启归档实验、旧服务或付费模型。

---

# 归仓与可移植使用（2026-09-21）

72 小时实验已结束；本包现位于主仓库 `tools/self-evolution-dashboard`。下文带日期的运行记录、地址、模型监督配置及验收数量是历史说明，不代表现在自动启用。归仓不会重启原实验或监督 agent。通用自进化文档入口为 [docs/self-evolution](../../docs/self-evolution/README.md)。

服务必须显式选择一个已有实验目录；历史模式缺少 `RUN_ROOT` 或有效 `run.json` 会报错。默认仅读已保存的报告；仅显式选择旧交互兼容模式才维护 Dashboard 索引和报告。

```sh
npm ci
npm run build
npm test
RUN_ROOT=/absolute/path/to/archived-run npm run test:run
RUN_ROOT=/absolute/path/to/selected-run npm start
```

`npm test` 包含全部不依赖真实运行数据的 fixture/source 测试。`test:run` 包含原有的 baseline/closeout/lineage/media/review UI 和现代谱系渲染历史断言，必须明确传入 `RUN_ROOT`，不跳过缺失数据，也不伪造历史结果；只读原 run，临时 fixture/build 写入本机临时目录或包内临时目录并清理。它面向本轮 2026-09-17 归档，其他 run 不保证满足这些历史固定断言。混合文件中的纯 fixture 测试仍留在默认套件。

原运行目录：`/home/user/develop/ClawSpineVLN72h/navigation-20260917T183002Z`。其 `control/`、`reports/`、`results/` 链接在下文均指该 run 内历史位置，不是本包相邻目录。`test/*-browser.mjs` 等历史手动脚本不在默认测试命令中，执行前需检查地址和输出路径。

---

# 当前新增：运行监督与网页对话（2026-09-20）

用户已授权独立Astra xhigh监督agent，每30分钟巡检。侧栏“监督与对话”或`/#oversight`可直接查看输出并聊天，运行中消息插入同一轮。独立SID、500000原生压缩阈值及长期备忘；详细职责/提示词见[监督任务](../control/oversight/TASK.md)。研究复盘聚焦进化内容（xhigh），本agent聚焦整体流程和落实（xhigh）。

本次明确覆盖下文历史“所有API仅GET/HEAD、纯只读”描述：实验展示/数据API仍只读；仅新增`POST /api/oversight/messages`和`POST /api/oversight/control`。同源校验、页面令牌、消息大小及idempotency限制生效；既有免登录和网络访问策略不变。没有任意shell/文件/机器人写接口。`GET /api/oversight`为公开脱敏投影，隐藏推理不展示。

原生agent连接和浏览器到服务的连接分别记录；错误/待交付不标成成功。暂停巡检按钮不停止实验。模型/主实验的证据、历史结果和预算保持。新增服务`clawspine-oversight-20260917t183002z.service`独立于主supervisor；聊天不依赖Codex App。

---

# ClawSpine self-Evolution dashboard

[Canonical evolution docs and current model-routing policy](../src/ClawSpine/docs/self-evolution/README.md). Registered session checkpoints and mirrored incremental audit events are counted once; historical model/provider allocations remain unchanged.

独立、只读的 Node 24 / React 看板。原始 JSONL 为证据源；SQLite 为可删除重建的索引；`reports/report_snapshot.json` 是 Dashboard、本地报告和飞书共同消费的投影。没有导航控制、shell、设置或任务提交接口，前端全部本地打包，不调用模型。

历史提示词谱系由 `python3 control/ingest_prompt_lineage.py`（在 run root 执行）
从实际 B0/P1/P2 封存产物导入。重复执行新增 0 条；产物改变时拒绝覆盖历史事实。
页面保留 B0 → P1（保留、未晋级）与 B0 → P2（拒绝）两条分支、原始决定时间、
每模型的开发结果、usage 未知覆盖、提示词/源码哈希和产物路径。历史开发没有正式分数，
不会增加正式分母或再次入账费用。详细字段见 `EVENT_SCHEMA.md`。

`run.baseline_candidate_id` 可选择后续前瞻冻结基线；`run.benchmark_condition`
显示本地条件声明，正式指标与 CSV 的条件标签来自每条 trial 事件，而非给旧结果补标签。

## 访问

默认使用一个 IPv4 wildcard listener：`0.0.0.0:8895`，覆盖当前所有网卡地址，不单独保留或追踪 VPN 地址。可通过当前 Tailscale `http://198.51.100.76:8895`、eth0 `http://172.31.1.47:8895` 或其他已路由网卡入口访问。`/api/health` 如实报告单一 wildcard socket。

按用户当前要求，**不设用户名密码，不设来源 IP / CIDR 白名单**；浏览器直接打开入口即可。旧 private/dashboard-auth.json 即使存在也不会被服务读取。客户端来自其他已路由网络时同样不做应用来源拒绝。

按用户最新指令，服务默认监听 `0.0.0.0:8895`，不配置单独 VPN listener。不建立公网代理、端口映射或隧道，不改主机网络。`config.json` 定义 listener 地址和端口。只读限制仍在：所有展示 API 仅 GET / HEAD，POST 等方法返回 405；不开放任何机器人、模型、任务或系统控制接口。

eth0 回包使用专用表 18895 / 优先级 5300，仅匹配源 `172.31.1.47`、TCP 源端口 `8895`。该规则在 Tailscale 5270 之后、main 32766 之前：Tailscale 对端继续使用 table 52，其他私网客户端经 `172.31.1.253 dev eth0` 返回。原有 Feilian split routes、Tailscale 规则与其他流量不变。持久化、状态检查、回滚与 IP/网关变化限制见 [网络维护说明](../control/maintenance/dashboard-eth0-stage-20260918T051926Z/network/README.md)。客户端需要已有的私有路由；本机检查不能证明办公室客户端可达。

“实际执行进度”读取 `run.json.stage_id` 与事件投影中的 B0 准入/完成数；原定 72 小时时间表单独折叠展示，经过时间不会推进实际阶段。部分队列准入不代表全部基础设施或 G1 就绪。主实验 CLI 读取 `control/active-review.json` 的白名单展示字段，维护会话另外列入 Codex 历史；这些展示不会改写主会话注册表或 run.json。访问地址从实际加载的 `dashboard/config.json` 投影。

本机三入口已验证无需 Authorization 返回 200；此前被拒绝的真实来源 172.31.1.47 也返回 200。第二主机可达性仍以独立实际网络证据为准，不由本机检测推断。回执位于 reports/dashboard-network-verification.json。

## 开发任务与正式基线

看板展示三条并行工作线：开发对照、正式基线冻结、G1 场景与任务集成。“开发任务对照”页读取 development-sources.json 中列出的公开紧凑回执，按原始指令试跑、P1、EQA、GOAT、后续 P2 分组。接口/硬件/合成检查和开始前失败不计入实际任务运行数量；重复 receipt 按哈希去重。超时和 model_incomplete 是已结束的运行，不是成功。

collector 每 30 秒从白名单文件产生 reports/development_snapshot.json，并将完全相同的数据嵌入 report_snapshot.development。GET /api/development、Dashboard 和下一次四小时报告共用 snapshot ID 与来源哈希。文件或 usage 缺失保留 null；不读原始 private / holdout / CLI logs。开发数据不会创建正式 trial_admitted / trial_finished 事件，不会改写正式 B0 的 228 分母，也不会重复加入 usage 总账。

GOAT 显示每模型完整 10 子目标分母和完整序列成功状态；EQA 显示是否真正回答；路线任务分别展示结果、SPL、nDTW、NE、路径、步数和已观测 native tokens。单样本条件、输入/模型/提示词核验与候选未晋级或拒绝原因始终保留。调度成功但缺少任务终态时只显示“等待结果回读”。

独立重建命令：在 dashboard 目录运行 node_modules/node/bin/node src/development.mjs ..。常规服务已自动采集，无需额外定时器、模型调用或手工重算。

## Codex 执行记录

“Codex执行记录”页显示后台 CLI 审阅列表，以及实际 model、reasoning effort、开始/结束、下一检查点、session ID、usage 和已公开的消息/工具命令/输出片段。每条记录分别显示真实配置：旧 `high + fresh-ephemeral` 与新 `ultra + persistent-stage-*` 可以并存，不改写旧运行。阶段内是否续接以实际 Session ID 为依据；跨阶段由实验文件交接。旧会话没有保留的内容明确标为不可得。

外层 supervisor 负责生成已脱敏的公开投影：`reports/codex/index.json` 及 `<review_id>.json`。后端只读 `/api/codex` 和 `/api/codex/<review_id>`；review_id 必须是索引中的有界 basename，不允许穿越、符号链接或任意文件。响应仅含白名单字段，不读取/展示 control/reviews 原始 CLI JSONL、私有提示词、隐藏推理或凭据。封存评测揭盲前会话正文隐藏，仅保留进度、健康和费用。

列表与当前详情在页面可见时每 10 秒更新；工具输出默认折叠。每次刷新只读公开 JSON，不发起模型调用。契约见 EVENT_SCHEMA.md。

## 启停和构建

```sh
systemctl --user status clawspine-evolution-dashboard.service
systemctl --user restart clawspine-evolution-dashboard.service
systemctl --user stop clawspine-evolution-dashboard.service
```

service 路径 `~/.config/systemd/user/clawspine-evolution-dashboard.service`；已 enable，进程退出自动恢复，运行目录和 Node 路径均在本实验副本内。Node 24.21.0 为 `dashboard/node_modules/node/bin/node`，`package-lock.json` 固定依赖。恢复新环境先在 package 目录执行 `npm ci`，随后：

```sh
node_modules/node/bin/node build.mjs
node_modules/node/bin/node --test test/*.test.mjs
node_modules/node/bin/node test/browser.mjs
```

浏览器测试使用已有本机 Chromium，若迁移需改测试中的 executablePath；服务不依赖 Chromium。静态资产位于 `dist/`，生产服务直接使用已构建文件。

## 输入与快照

“实际执行进度”使用 `run.json.stage_id`（监督器登记的真实阶段）与
`report_snapshot.progress.b0 / not_run`（准入事件投影）。例如已进行 10.7 小时，
但 `stage_id=baseline` 时，实际当前阶段仍显示本地基线；原定 0–12 小时准入时段
只出现在单独折叠的计划时间表中。时间不会推进阶段，也不会把未完成基线、全部基础设施、
G1 或未来演进/冻结/封存里程碑标记为完成。前序仅有部分执行证据时保留这一限定。
三条并行工作线直接展示 `run.json.tracks` 的原始状态，缺失状态显示 unknown。

主实验 CLI 的会话、模型、档位、阶段和状态由固定文件 `control/active-review.json`
的有界白名单元数据派生，显示在总览与 Codex 页；活动会话不再沿用可能陈旧的
`run.json.monitoring.session_id`，也不按最新维护会话替换主实验会话。阶段与 CLI 阶段
暂时不同时明确显示“等待监督器检查点”。这些都是展示投影，不修改 `run.json`、
`active-review.json` 或 `phase-sessions.json`。权威状态不可用时显示待核验。

快照中的 `run.dashboard` 地址来自服务启动时加载的 `dashboard/config.json`。
修改监听配置后需要重启 Dashboard；实际监听器以 `/api/health` 和系统 socket 验证为准，
配置中的私有地址不构成远端可达性证明。

实验根目录 `run.json` 管理运行阶段与截止时间；`results/events/*.jsonl` 管理 append-only 事件；`reports/status_notes.json` 是公开进展文字；`reports/sync_status.json` 是报告同步状态。详见 [事件契约](./EVENT_SCHEMA.md)。collector 每 30 秒增量读入，完整换行才 admission 到索引；按 event_id 和 source_id/source_seq 双重去重，支持乱序、文件截断、进程重启。

collector 输出 `reports/report_snapshot.json` 和 `reports/snapshots/<snapshot-id>.json`。内容没有变化时不重复生成快照，`generated_at` 表示事实生成时间；`GET /api/health` 提供当前 collector heartbeat。公开 API 的所有成绩 / demo / 导出经过同一 holdout 投影，揭盲前仅显示 holdout 工作量、健康、token 和成本。

计划分母：每模型 / 版本 dev 76、selection 38、holdout 76；初始 B0 双模型 dev+selection 228，最终 B0/H/E 双模型 holdout 456。正式 frozen suite manifest 应核对实际 episode ID；本 MVP 先采用已确认计划规模。GOAT 此处单位为完整序列，子目标指标单列。

有效计分要求显式 `trial_finished.payload.scored=true`、status=completed 或 timed_out（超时必须 success=false）、success 为 boolean，且有匹配 admission。一个单位（model/candidate/suite/split/episode）出现多个 scored attempt 时不擅自选成功者：该单位暂停计分并增加 `ambiguous_scored_units`。基础设施失败和所有请求开销保留。缺失指标 / usage 用 null，0 只用于已观测数量。两个模型分项展示，不混合跨 benchmark 的总体 SR。

usage 以实际 provider request_id 去重，缓存和推理 token 是输入 / 输出子集，不额外累加；embedding 独立 role 与 billing_account。缺失请求 usage 进入覆盖率分母，当前桌面 Codex 的不可观测开销不冒充 0。已观测 CLI Codex usage 计入总量并标为 partial。

## 媒体

媒体仅从 `results/media/manifest.json` 中映射 media_id 到同目录白名单 .mp4 / .webm，相对路径 realpath 防穿越；必须同时有已公开 demo 事件，未揭盲 holdout 不可访问。支持 HTTP Range / HEAD；没有原始执行证据不显示成功 Demo。正式录制前仍需视频播放与源时间映射验收。

## 恢复与保留

备份原始事件、run.json、notes、报告快照与媒体；不要分发 private、node_modules 或 SQLite 缓存。需要重建索引时停止服务，删除 `dashboard/state/index.sqlite*`，再启动；报告可从 ledger 重建，来源保留。schema_version=1，不支持隐式混用其他 schema；变更先更新 generator_version 和契约，必要时重建索引。服务默认持续保留历史只读展示，72 小时实验停止由外层 supervisor 控制。

当前验收：18 个聚合 / 访问 / 去重 / 半写 / 重启测试；三入口免登录真实 HTTP（包括此前受限来源）；浏览器八页面、移动端布局、本地资源与无 JS 错误。截图及 JSON 回执位于 `reports/dashboard-*`。日志仅包含启动和异常，不记每次页面刷新与请求内容。

## 版本化用量与费用页（2026-09-18）

左栏“费用”及页首资源等效小计使用同源 `snapshot.expenses`；“Token 用量”显示实际model×provider与agent_model独立维度。中文完整规则见 [token_cost_accounting_2026_9_18.md](../src/ClawSpine/docs/token_cost_accounting_2026_9_18.md)，私网固定页面 `/docs/token-cost-accounting`。新增只读 `/api/usage.json`、`/api/usage.csv`、`/api/expenses.json`、`/api/expenses.csv`；已有导出保持可用。

价格目录在 `pricing/`，按日期/版本固定。API替代价值、订阅假设分摊、实际已付事实分开；请求usage覆盖不是全实验费用覆盖。Krill PACKAGE按用户确认190CNY/840USDquota分摊，不加0.2或FX；GPU显示原卡/用户确认映射/授权市场类似卡参考。历史snapshot和原始账本不重写。


## 家族树可视布局（最终复核）

各根的完整子树占独立连续区域，父节点居中、连线只经过列间空隙。默认折叠技术基线变体与条件诊断；虚线“経由折叠节点”表示折叠路径，不更改原父关系。详情保留真实父节点与路径，所有记录可从选择器访问，显示动态可见/总数。循环、孤儿和未知类型保留警告；选中候选按 candidate_id 跨刷新保持。支持缩放与局部滚动，移动端不撑宽正文。见 ../reports/dashboard-tree-layout-review.json 与最新桌面/移动端截图。

## 审阅界面与费用分工（2026-09-18）

“Token 消耗及费用”集中展示模型 × Provider 用量、当前选定 Token 费用、共享账户观测以及 Token/配额趋势；API 比较价与历史假设折叠。“费用”仅展示一个 Token 总计与其他资源详情；累计曲线和环形图也合并 Token，仍和页首同源小计一致。字段以 backend field_semantics 为准：— 是不适用，缓存未公开/API 未返回是实际缺失，已观测零保留零。未归属历史单元仍在分母和总量，不猜账户或 Provider。Embedding 返回项计数保留但不称生成文本。

家族树支持原生全屏，失败时使用整屏备用模式；Esc/退出恢复焦点和页面位置，适应视图按容器尺寸重新缩放并归零平移。人工审阅面板按来源解释算法、执行流程、实际父版本差异和命名对照结果。P3 的父节点与测评基线分别展示；跨条件诊断和不完整结果不生成收益。详见 review/README.md；运行时审阅文件可原子发布，不需重建站点或调用模型。

## GPT-6 model integrity

Overview、Token 页面及 Model Integrity 页已接入 GPT-6 完整性状态。ModelTrace
负责身份指纹，真实 Tencent AI-Infra-Guard localhost sidecar 负责服务链路；周期
仅运行 ModelTrace，新路由/异常才运行 AIG quick。配置、状态、费用口径、隔离流程、
本地管理命令和当前路由接入限制见 [INTEGRITY.md](INTEGRITY.md)。

## Stage-aware evolution and best-artifact trends

`evolution-sources.mjs` boundedly reads public run-owned receipts; `evolution-projection.mjs` keeps phase/activity separate and validates fixed comparable scope, event coverage and integrity eligibility. `evolution-chart.mjs` computes step frontiers without adopting candidates. `evolution-progress.jsx` switches all six scheduler phases; `evolution-trends.jsx` supplies filters, iteration/time axes, keyboard point selection and lineage links. No candidate/run/model hardcoded defaults. Stable hypothesis ordinals are per-run presentation state. Original scientific ledgers and 228/closed50 are unchanged. See `../reports/dashboard-guide.md` for source publication contract and limits; tests: `node --test test/evolution-trends.test.mjs test/execution-progress.test.mjs`, browser `node test/evolution-browser.mjs`. Read-only exports `/api/evolution-trends.json` and `/api/evolution-trends.csv` share snapshot identity.

现代谱系、冻结语义版本与局部领先展示的维护契约见 [最新进化谱系与领先链](docs/lineage.md)。实时安全投影：`/api/lineage.json`；历史节点仍保留在 `/api/snapshot`。


## 指标页实时新版队列（2026-09-19）

`modern-trends.mjs` 将同一现代谱系公开回执接入趋势 groups/points，按队列、套件/划分、版本和模型隔离。完整有效且具备比较回执时间才产生均值；未完成、无效或缺失指标保留 null。DEV 测量不接续历史选择集前沿，不增加正式分母，不推断正式晋级或科学代数。现代队列使用时间轴。

指标页展开后的诊断区默认跟随最新队列；手动筛选保留，点击“跟随最新队列”恢复。最近队列表和证据更新时间用于区分实际进展与历史成绩。后端30秒采集、可见页面10秒轮询；部署后旧页面需刷新一次加载新版脚本。验证：`node_modules/node/bin/node --test test/modern-trends.test.mjs`；实时浏览器：`node_modules/node/bin/node test/metrics-live-browser.mjs`。后者同时检查真实轮询和隔离浏览器内的新队列切换，不写实验数据。


## Benchmark 历史最佳主视图（2026-09-20）

“指标与模型”默认展示随时间推进的 benchmark 观测最佳：每个套件独立卡片、模型独立系列、统一从T0到当前快照的时间轴，以及基线/当前最佳/差值。默认SR，支持SPL/nDTW/NE（越低越好）。汇总是改善的模型×benchmark组合数，不是跨异质任务混合SR。正式晋级与观测最佳独立。

`benchmark-history.mjs` 只消费同一快照中已验证的完整选择集比较点；同group/model/固定分母下做best-so-far，回退和持平保留测量点，不降低历史最佳；最后实测后虚线只表示保留历史最佳，没有合成新的测量。无完整时序证据时显示缺口，局部DEV/运行中/不同条件不拼接进入主图。现代队列趋势与旧长表仍在默认折叠的“实验队列、局部 DEV 与历史明细”。

前端沿用10秒快照轮询，新增可比成绩自动刷新主图；旧页面刷新一次加载新版。测试：`node_modules/node/bin/node --test test/benchmark-history.test.mjs`、`node_modules/node/bin/node test/benchmark-history-browser.mjs`。后一项验证真实基线/最佳数值、移动布局/谱系导航及隔离浏览器内追加比较点的自动刷新；不写实验事实。验收在 `../reports/benchmark-history-redesign/verification.json`。

## 2026-09-22 功能迁移补齐

v2恢复12页工作台、费用/Token曲线、费用组成、详细导航指标、真实媒体、
任务关联Codex对话及报告入口。只读详情从与公开快照同一事件版本的SQLite
事实派生，按snapshot缓存；无模型调用或写入。旧72h完整工作台在8896只读
归档，当前运行在8895。简化编排不得删去已有观察功能，后续迁移须验证功能映射。
详见 `docs/self-evolution/dashboard-restoration-20260922.md`。

## 2026-09-26 原生负责人接线与稳定检测

原12页及布局保留。`/api/oversight`兼容旧任务会话，同时读取
`conversation.controller` / `native_controller` 中的真实 owner、SID、配置及
交接历史；POST仍交给同一 `tools.self_evolution conversation` 工具。中断回复
不等于停止worker或整轮实验。未发布配置不使用UI虚构默认值。

模型检测独立显示 **已配置 / sidecar可达 / 已执行 / 证据结论**：配置发现只读
明确controller profile及凭据引用，AIG仅GET本地`/openapi.json`，绝不探测付费模型。
Quick/Full复用既有ModelTrace/AIG；`canary`为手动3项固定编码、依赖和工具协议样例，
同条件跨时间比较，不是模型真实性证明。当前库无精确模型参考时明确inconclusive。
所有检测任务、usage、失败和历史仍由原事实链记录；页面刷新不能触发检测。

Node 24验证与巡检（必须显式给出目标）：

```sh
node_modules/.bin/node --test test/*.test.mjs
node_modules/.bin/node build.mjs
node_modules/.bin/node scripts/dashboard-monitor.mjs \
  --base-url http://127.0.0.1:8895 --output-dir /absolute/runtime/dashboard-health \
  --browser --chromium-path /absolute/chromium --serve
node_modules/.bin/node scripts/dashboard-fixture-check.mjs \
  --base-url http://127.0.0.1:PREVIEW --chromium-path /absolute/chromium \
  --output /absolute/fixture-result.json
```

程序巡检默认API120秒、browser900秒。浏览器拦截所有非GET/HEAD和外源请求，验证
12页、JS错误、视频实际播放/seek；无已索引视频报告inconclusive，不伪造pass。
写操作测试全部由浏览器fixture拦截到fake backend，未触及真实server。合成WebM
仅验证UI解码和拖动，不能当作机器人Demo。原始CLI消息内容不作为页面NaN错误扫描，
避免把历史排障中提及的错误误报成当下UI故障。

`api.json`/`browser.json`覆盖保存最新结果，`transitions.jsonl`仅记单incident首次、
变化与恢复。无变化无日志输出，不调用模型。将`DASHBOARD_MONITOR_OUTPUT`设为此
目录，首页只显示当前故障，报告页显示完整检查事实，`/api/dashboard-checks`可读。
controller可读此文件或接变化事件处理修复；检测程序不自己启动修复agent。
示例systemd unit在`deployment/clawspine-dashboard-monitor.service`，部署者明确填写
环境文件（Node/package/URL/output/Chromium），不自动安装或修改线上服务。

build产生`dist/release.json`绑定UI、展示API与投影适配源码hash；`/api/health`
公布进程启动时加载的release ID。发布后先跑程序检查；确认新展示版本引入的回归时
只切回此Dashboard包，保留RUN_ROOT、事实库、历史评分和GPU作业。网络或外部素材暂缺
先诊断，不能单次超时盲目回滚，更不能回退整个实验数据库。
