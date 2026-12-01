# 最新进化谱系与领先链

谱系页从当前运行的冻结绑定与公共回执生成只读投影。`/api/snapshot` 的 `candidates` 保留原有历史节点，并添加现代版本；`evolution.lineage` 和 `/api/lineage.json` 提供版本、组件关系、全部部署、局部领先与覆盖状态。实验输入、冻结文件和结果不回写，不产生实验审计门或模型调用。

## 来源与更新

`EvolutionSources` 每 30 秒重新发现 `control/habitat` 的一级目录，扫描固定名称：历史文件及现代 `hypothesis.json`、`freeze.json`、`execution-freeze.json`、`execution-checkpoint.json`、`live-native.json`、`live-comparison.json`、`decision.json`、`source-change.json`。公共 JSON 上限 2 MiB、目录上限 2048；达到上限明确标记覆盖不全。文件变更按 stat 缓存失效，每轮都检查已有目录的回执。新 A50+ 无需名称配置。

冻结 rows 是部署分母；freeze 与 execution-freeze 做 trial ID 并集。仅有实时 rows 的不完整 cohort 仍显示，身份标为未知。private 配置只通过冻结的 remote → local + SHA256 绑定解析，允许复用已登记的 `prospective-materialization-a7/mirrors-complete.private.json` 本地镜像映射；不会连接远程主机。每文件上限 8 MiB，每组最多 512 行，每轮最多 4096 次新文件读，缓存最多 8192 文件，拒绝符号链接和目录越界。缺失或摘要不匹配不会退化为猜测身份。

来源 `at` 与文件观察 mtime 分开；不以 mtime 补造实验时间。`freshness.source_at` 是已读公共回执最新时间，`scanned_at` 是读取时间。扫描时间不改变事实快照 ID，内存 API 仍刷新读取时间，避免空轮询制造快照。cohort 详情列出缺失回执，即使已经 closed 也不把缺失项伪装成齐全。

## 版本与组件关系

版本签名包含精确提示词字节摘要、native / memory 源清单绑定、模块 / evaluator / dependency / binary 绑定、配置及运行时条件。冻结依赖清单先验证原始文件摘要，再将当前 cohort namespace 和每行临时实例根路径规范化；仅这些部署位置、候选 / 试验 / 任务 ID、管理时间与说明字段不作为算法差异。运行时 `condition_id` 作为部署条件标签单独保留；它的实际 runtime / source / memory / configuration 内容仍进入签名。未识别的新 runtime/config 字段进入签名，不静默忽略新条件。比较还必须精确匹配任务绑定与运行时签名。

同签名的重复验证归入同一节点；每一条 trial ID、cohort、condition、模型、计划 / 失败 / 未准入状态和公共来源都可展开。不同任务验证不合并指标。无法核验的行使用独立 U 身份，不凭名称或时间聚合。

原 candidate 的 `parent_candidate_id` 仅保留在现代部署的 `template_parent` 和版本 `template_parent_candidate_ids` 中，不作直接算法父边。原历史图和历史 parent 字段不改。

新增组件关系分为：

- `exact_reuse`：冻结字节摘要一致，标记“精确沿用”，不算新增突变代。引用最早观察到的匹配来源，不声称它就是直接作者来源。
- `verified_extension`：较早冻结提示词的完整字节（至少 128 bytes）是新提示词的精确前缀。记录旧摘要、保留长度和新增长度；仅证明组件关系，不证明作者操作历史。公开内容不含原始提示词。
- `explicit_source_change`：公共 source-change 指定 parent/candidate source SHA256，且能匹配冻结版本源绑定。未知直接祖先保持未知。

版本可有提示词、代码和 memory 多个组件父来源。布局选一条主线定位，并绘制其余可见组件来源线；选择 / 聚焦不修改图关系。批次号、节点数、布局列数均不是科学代数。

## 领先与晋级

正式晋级只来自有日期、明确 true、无显式 false 冲突且能唯一绑定冻结 candidate/version 身份的 decision / final-decision。hypothesis、checkpoint 或 comparison 上的裸 `promotion` 标志不够。历史正式晋级仍使用原投影的严格证据规则。没有正式晋级时说明“尚无已核验正式晋级链”，保留正式基线。

局部领先独立以橙色虚线边框和 `◆ 局部领先 / 探索性` 文本显示。必须有公共 comparison 的显式 comparable pair、两条唯一 trial、严格 valid_rows、准入 / 释放 / 模型 / 提示词 gates、完整合法终态指标、同模型 / 任务 / 运行时绑定；按回执的 signed delta 唯一确定两臂方向，SPL 正差且成功率差非负。缺失、重复、基础设施或完整性失败的 control、指标不一致和新旧回执冲突都不能支持领先。显式 valid_rows=true 且冻结绑定、准入 / 释放 / 模型 / 提示词与指标证据全部通过的 model_incomplete（success=0、SPL=0）保留原状态，作为有效测量失败计入配对和失败分母；缺少显式有效性证据仍不纳入有效配对。仅显示单任务配对差，绝不跨 cohort / 模型 / task / runtime 汇总或排名。

A48 保留一个完整有效 pair 的 SPL 0.325152 → 0.582567（+0.257416）局部证据，同时展示 complete pairs 1/2、valid rows 3/4、另一 candidate 未准入及 promotion=false。不能宣称正式晋级、总体改善或修复有效。

默认显示最新版本、领先版本、对照 / 正式基线及支持来源。按钮可聚焦最新 / 领先链或展开全部历史。所选路径上的来源以 `↳ 沿用来源` 标记，不全部变成优胜者。颜色、文本、实线 / 虚线 / 双线共同区分状态。现代详情由当前签名与部署记录直接生成，不套用旧审阅叙事；历史审阅详情继续原样工作。

## 隐私与验证

私有配置内的任务指令、目标、轨迹、原始 prompt、远程路径和 secret 不复制到 API / UI；私有 prompt bytes 仅供服务端 SHA / prefix 比较，非 enumerable，不能 JSON 序列化。公共投影只输出固定字段和通用改动说明、摘要、公共相对证据引用。

使用 bundled Node24：

```sh
./node_modules/node/bin/node --test test/modern-lineage*.test.mjs test/evolution-trends.test.mjs test/lineage*.test.mjs test/review-ui.test.mjs
./node_modules/node/bin/node --test test/*.test.mjs
./node_modules/node/bin/node build.mjs
```

回归覆盖自动发现、缓存更新、冻结不变、重复部署身份、模板与真实组件关系、未来条件、部分 / 非法配对、无优胜 / 局部领先 / 明确晋级、缺失与循环、服务端前端渲染和选择。浏览器独立 QA 由前台 root 执行；维护进程仅重启 `clawspine-evolution-dashboard.service`，监听与访问策略不变。

## 前台 QA 后续修复（2026-09-19）

`prospective-candidate.json` 也是有界公共来源。若存在 `parent_prompt / parent_sha256 / candidate_path / candidate_sha256`，只读核验双方本地字节，并与冻结版本的 prompt 字节和来源目录匹配，增加 `explicit_prompt_mutation`。公开证据含提案相对路径、单列 `receipt_sha256`、父/子 prompt 摘要及保留/修改字节数；不公开私有路径或文本。摘要错误只报告缺口，不创建修改边。该关系优先于通用前缀 / 沿用关系，且仅表示提示词组件直接修改，不指定整个运行时的父版本。

A47 提案绑定 A41 short-horizon → A48/A49 two-turn：保留前缀 6064 / 后缀 912 bytes，局部修改 33 → 41 bytes。A48 的局部领先和 A49 的 success0 / SPL0 验证继续共处同一版本，未晋级。

默认 current 选择最新 cohort 版本，leading 选择最新明确晋级或局部领先版本。主线采用紧凑纵向提示词链；代码 / memory 关系保留于 API 与详情，可显式展开。全部历史节点继续可用。链颜色区分正式绿色、局部橙色、当前紫色；所有明确晋级 ID 保留标记，未晋级来源仍为“沿用来源”。

视口由 React Flow 12.11.6 管理，保留固定高度和原有科学布局。拖动 / 双指滚动平移，捏合 / Ctrl+滚轮缩放；初始有效图或显式导航才定位所选。轮询、指标更新、详情开关、窗口大小和全屏切换保留视口；发现新版本时保留当前选择，点击“最新版本与来源”才跳到最新版本。“适应全部”容纳当前全部可见节点，“可读大小 / 定位所选”恢复 1×。详见 [视口维护与手势验证](lineage-flow.md)。

供 foreground root 实际浏览器复核的稳定选择器：`[data-lineage-action="current|leading|all|secondary|close-details"]`、`[data-lineage-viewport]`、`[data-lineage-selected="true"]`、`[data-lineage-node="VERSION_ID"]`、`[data-lineage-detail]`、`[data-relation-kind="explicit_prompt_mutation"]`、`[data-chain-kind="official|local|current"]`。节点另有 `data-lineage-role`，panel 有 `data-lineage-mode` 和 `data-lineage-selected-id`。
