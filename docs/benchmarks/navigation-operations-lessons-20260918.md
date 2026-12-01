# Benchmark 并行执行/修复与导航自进化协作经验

2026-09-18 · 赛博机神指导下的光荣进化。本文是可复用操作记忆，不是冻结实验规格或实时状态页。
运行根指本独立72h workspace；`control/`、`reports/` 路径均相对运行根。
先读 [每轮权威操作约定](../../../../control/operations-policy.md)，再按需查本文。
最新用户 steering 覆盖旧操作偏好；冻结任务/配置/评价身份保持原样，变化进入新版本。

## 长期通用规则：按依赖汇合，不按整套阻塞

```mermaid
flowchart LR
  F[冻结各任务输入与资源边界] --> H[Habitat各suite与候选独立推进]
  F --> M[G1 memory独立开发与组件检查]
  F --> R[G1 render独立开发与真实RGB检查]
  F --> O[G1 observation与semantic lifecycle独立检查]
  M --> J[仅完整G1 formal trial汇合证据]
  R --> J
  O --> J
  J --> G[冻结整合版本并执行正式任务]
  H --> C[按suite配对比较与覆盖声明]
  G --> C
  C --> D[采纳或拒绝候选并保留失败]
```

memory readiness 不约束独立 renderer、sensor、authoring 或 evaluator 诊断。
完整 native G1 mission 才要求真实 session 中 memory 工具可见、真实场景 RGB、合法 observation/evaluator。
一个 suite 暂不可用不阻塞另一个 suite 的 evolution；推进阶段不等于宣称完整 B0 成功。
不同候选拥有独立源码、SID、输出、端口/cache和注册 job；共享只读资产，不能共享正在写的候选。

| 观察 | 最小修正 | 必须保留的证据 | 适用边界 |
| --- | --- | --- | --- |
| G1一个阻塞被扩成所有suite准入门 | 将依赖落到task，只在正式整合处汇合 | 分支owner、依赖、组件报告、正式trial身份 | 不降低完整mission证据要求 |
| root能连，jailed actor不能连 | 查实际UID、祖先目录可穿越性、socket errno | stderr、UID/权限、source hash、实际load与工具列表 | socket mode无法弥补祖先目录不可穿越；缺失errno不补猜 |
| RGB停在Replicator但PhysX有命中 | renderer分支单独证伪，先复用已出图场景 | 卡型、consumer mount、RGB与阻塞栈 | PhysX query、returnimages、scheduler SUCCEEDED不是导航成功 |
| 更换显卡或搬资产没有命中根因 | 核查RTX兼容与最小递归依赖manifest | 引用闭包、consumer可读性、源/目标hash | 只搬根USD不足，整套HM3D迁移也非默认；换PRO6000不保证软件修复 |
| 基础设施重复失败吃掉预算 | 唯一attempt、有界组件验证、新证据再试 | 原错误、retry parent、时长/GPUh、释放回执 | 不能用重复同根因尝试替代研究 |
| 有候选节点就被当作晋级 | 同条件配对比较，明确suite覆盖和非退化决策 | baseline family、实际provider/model、配对任务、decision | 开发/诊断/正式分开；部分覆盖不外推全套 |
| 外层助手与被测agent混淆 | 外Codex提出可证伪假设、审核/采纳；DSH执行并可产出模块 | 模块源码、加载与实际调用、结果来源 | 正式trial中外层不提供私有解法、不修正在运行的版本 |

```mermaid
stateDiagram-v2
  [*] --> Planned
  Planned --> Ready: 该task依赖与预算满足
  Ready --> Running: 唯一attempt及版本冻结
  Running --> Collected: 终态与资源释放回执
  Collected --> Compared: 合法配对证据
  Compared --> Adopted: 覆盖声明与采纳依据
  Compared --> Rejected: 无增益或退化
  Running --> Diagnose: 原始错误或超时
  Diagnose --> Ready: 新假设且有界重试预算
  Diagnose --> TemporarilyUnavailable: 同根因或资源暂缺
  TemporarilyUnavailable --> Diagnose: 新证据满足具体恢复条件
  Adopted --> [*]
  Rejected --> [*]
```

暂不可用不是完成，更不是永久放弃。保留计划分母、失败及未跑项；写明 owner、恢复条件和下一动作。
例如 memory transport 失败时，render 分支仍可验证 RGB；memory 分支先做实际 actor UID 的连接诊断，
拿到新 errno/权限修正证据后再决定是否值得占 GPU。整合之前 synthetic tests 只能证明组件逻辑。

## 未来轮次的最短启动与 checkpoint 路径

1. 读取运行根 `run.json`、`control/operations-policy.md`、`control/context-budget-policy.md`、`control/HANDOFF.md`、当前 review 的 `input-snapshot.json` 和 steering 最新段。确认T0/截止、stage、SID映射、已注册 jobs 与所有权；不重读全部流水日志，不启动第二个主session。
2. 按任务建下表，复用身份未变的已有证据。先准备NAS文件/递归依赖与consumer验证，再申请当前轮次允许的计算资源；每个实例隔离可写内容。
3. 后台 CLI 做实际开发，DSH跑被测任务。计分前冻结 task/source/config/observation/evaluator；运行中只观察。修复进入新版本并保留失败，不能改写既有trial。
4. checkpoint只收集有变化的证据：实际终态、释放、调用usage、配对结果与下一假设。由现有collector/watchdog/reporting采集常规状态，无actionable变化时拉长检查间隔。
5. owner更新自己的工件，主owner汇总HANDOFF。公共摘要持 `control/checkpoint-write.lock` 原子追加 `reports/status_notes.json`；正常4h报告携带。释放所有权并给下一动作，不并行resume主SID。

| 字段 | 最短填写示例（模板，不是新调度配置） |
| --- | --- |
| task / owner | render-attempt-N / 当前render分支owner |
| hypothesis / dependency | 阻塞来自渲染链；依赖consumer场景挂载和RTX卡，不依赖memory |
| concurrency / budget | 本轮批准的卡数、墙钟、GPUh、唯一attempt与deadline |
| artifacts | 源码/依赖manifest、配置hash、原始stderr、RGB、实际load与释放receipt |
| stop loss / recovery | 同栈重复且无新证据即暂不可用；恢复需指定依赖或修正证据 |
| next action / decision | owner检查新RGB证据；仅组件通过，formal join仍待其余证据 |

最小演进日志字段：hypothesis、source、config、task freeze、实际调用usage、关键证据、failure、decision、resource、retry parents。
省略无效轮询、临时shader和重复内容；私有goals、封存答案、密钥不进入docs/dashboard。

## 本轮用户偏好与数值：不要升格为永久规则

| 范围 | 2026-09-18现行约定 |
| --- | --- |
| 时间/资源 | 3天T0不重置；截止2026-09-20T18:30:02.152112+00:00，全实验≤8GPU/576GPUh。G1 memory/render/observation各≤1GPU，合计≤3；分支细预算读当前配置 |
| 所有权 | Habitat由主线程；memory为g1-unblock-20260918T104703Z，render/observation为g1-*-20260918T105532Z；不重复提交或编辑对方候选 |
| 固定覆盖 | 原G1 48 / B0 228；未跑、失败不删分母。正式、开发、诊断及补充条件分列 |
| 外层CLI | krill / gpt-6-astra / medium；同stage同SID与CODEX_HOME，真实跨stage可新SID并映射；180k压缩trigger非硬上限，工具输出6k；不保证跨provider cache、不静默fallback subscription |
| 被测模型 | instance内qwen3.8-flash或deepseek-v4.1-flash统一到memory/HR，保留实际provider/model；embedding独立tongyi-embedding-vision-flash-2026-03-06 PAYG，不用TokenPlan |
| 计算与资产 | 开发机仅管理NAS；计算经无影md-ak2.3.0提交。数据跟集群走，同云同地域NAS先核查；H100用于当前已证Habitat，Isaac RGB使用RTX兼容卡；L20Z按用户确认显示H100映射且保留raw label |
| 飞书与备份 | soarlab --as user，每4h，同源阶段结果/最终图表入文档；未同步明确说。TokenPlan备份仅确认quota exhaustion后切换，429并发不算耗尽；引用secretfile策略不写值 |
| 看板 | 0.0.0.0:8895、无用户名密码/来源限制；不维护指定10.8地址，不开NAT/外网托管。现行比喻为“赛博机神指导下的光荣进化” |

费用只引用 [token_cost_accounting_2026_9_18.md](../token_cost_accounting_2026_9_18.md) 这一价格体系，不复制易漂移价表。
按实际 model × provider × role 分组；缓存/推理是子集，不重复加；request增量去重，不把session counters反复累加。
实际消耗、官方API等效、账户quota参考、套餐分摊分列。Krill本轮190 CNY买840 USD quota，分摊190/840，
没有额外0.2或FX重复折扣；market余额价不等于package扣额。OpenAI Pro/Bailian依据真实quota或带时间的用户观测，
不拟合任意API容量；账号用量不等于本实验费用，未知不算零。H100用公开相近卡价须标proxy。
输入token下降不等于真实付款节省；补录usage/修改估价不能画成新支出尖峰。

Dashboard显示科学stage、可运行suite、CLI活跃工作、固定分母/部分覆盖；可点击家族树分清baseline部署、诊断、候选、晋级。
metrics按baseline family映射，避免假待测与重复token/cost。demo自动索引，但observation replay不冒充continuous video，数量不作success。
Python3.10的Z时间解析、report systemd PATH均须在实际环境验证，不以开发shell成功替代。

## 本轮已测事实及证据范围

以下是有日期的证据摘要；后续状态以当前review/HANDOFF和各分支报告为准，不用本文代替实时监控。

| 事实/观察 | 文件来源（运行根） | 不能推出什么 |
| --- | --- | --- |
| 11:02UTC HANDOFF：stage evolution；Habitat B0 180 terminal、178 admitted、177 valid；G1原48未跑 | control/HANDOFF.md；reports/context-budget-audit.md | 全228完成或G1成功；候选计数不可混入B0 |
| a4插件组合通过后actor-memory transport失败；a3原始stderr缺失、a4准确connect errno缺失；a5为当时未部署候选 | reports/context-budget-audit.md | root ready不等于jailed actor ready；不能倒推缺失错误已捕获 |
| InternScenes RGB0，Replicator step阻塞，与PhysX floorhits/clearboxes并存 | reports/context-budget-audit.md | 尚未证OOM，4090已有其他G1图像/动作不证明此场景可用；换PRO6000未证能修复 |
| 同baseline SID在09:52UTC原生压缩后首普通输入30454；已检查recovered请求enable_thinking=false | reports/context-budget-audit.md；reports/context-budget-bailian.json；reports/context-budget-usage.json | off不等于low；不把长历史/重复图像开销归因于开启思考 |
| wildcard单socket/四接口HTTP200、POST405为既有看板交付报告所测 | reports/dashboard-clarity-delivery.json；control/steering.md | 本文维护未重复UI验收，不将其当导航成绩 |

Sonic实用配置和测量以 [navigation-sonic-practical-20260918.md](navigation-sonic-practical-20260918.md) 为准：
停止位置容差0.20 m、朝向0.35 rad；开始stop/drain为0.10 m / 0.20 rad，最小非零速度0.20 m/s。
52535两臂位置误差4.553/4.603 cm、朝向9.163/8.616°，仍保留原cancelled/预算耗尽结果；
不是新配置已测成功，也不保证跨场景精度，不继续围绕5 cm / 0.12 rad做独立精度消耗。

## 仍待验证与生效边界

- G1完整formal mission必须汇合真实memory工具、场景RGB和合法observation/evaluator；独立组件候选、synthetic checks、PhysX或scheduler成功都不替代此证据。最新分支进度见 `control/g1-parallel-current.json` 指向的报告。
- 用户未来希望Bailian low；现有off条件不改。low可能更贵，准备单独假设、冻结配对评测，验证DSH/TokenPlan实际wire支持；不能用“已准备配置”称已应用。
- 新提示源码未热加载：`control/supervisor.py` 的文本修正等进程自然重新加载代码后使用，本维护不重启。运行中旧提示每轮已要求读context policy，该文件直接给现行覆盖并链接operations policy；可在下次正常读取时承接，不能声称当前请求已enforced。
- 下次4h报告由现有renderer的固定公开操作补充段携带摘要与路径，不受最后4条notes截断影响；本维护没有额外Feishu调用，也未声称远程已同步。报告网络说明读取当前dashboard元数据，历史报告和冻结重试payload不改写；timer下次新启动报告进程即加载源码。

入口与来源：[context policy](../../../../control/context-budget-policy.md)、[G1并行所有权](../../../../control/g1-parallel-current.json)、
[本次交付报告](../../../../reports/navigation-lessons-delivery.md)、[项目parallel-evolution skill](../../skills/parallel-evolution/SKILL.md)。

计算边界：无影当前workspace的纯软件unit/schema/docs检查可本地运行；实际native DSH、仿真、模型或机器人准入/评测计算经md-ak提交，dev_H100/dev_A800仍仅用于数据管理。
