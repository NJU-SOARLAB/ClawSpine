# 2026-09-26 Controller 停滞与基线展示审计

范围：`navigation-72h-restart-20260926`，截至北京时间12:40的只读任务、原生会话、源码审计；随后按用户明确指令将外层上下文窗口配置为1M、压缩阈值改为900k并同SID恢复。没有修改机器人策略、已评分trial或历史结果。

## 实际成果与页面35/72

已产生143条有效测量（含不同候选），不是只有35条。页面仍用原始baseline_id，导致修复后的RxR版本被算成普通后代，未进入基线分母：

| 测量版本 | DEV | selection |
|---|---|---|
| R2R B0 | 24有效，9成功 | 11有效，5成功，1条供应商QUOTA缺测 |
| RxR 原B0 | 冒烟失败，24 DEV依赖不可用 | 12条未派发 |
| RxR 修复B0 memview-v3 | 24有效，0成功 | 12有效，0成功 |
| R2R C1 | 24有效，13成功 | 12有效，4成功 |
| RxR C1 | 24有效，0成功 | 12有效，0成功 |

原基线卡35=R2R24+11，60终结=R2R36+旧RxR24。另12是旧RxR从未派发的selection。修复版本基线合计71/72有效，不能无标识合并不同runtime，也不能将原失败涂改。应显示原始基线和当前同条件比较基线，明确修复关系；修复节点不当作算法候选数。

并行研究本身正确：scope冒烟通过后有DEV即可开发，不必等所有baseline条目完整。R2R C1 DEV由37.5%到54.17%，+16.67个百分点；SPL .28282到.46486。但selection共同11条是B0 5成功、C1 4成功；尚无稳健泛化提升。RxR仍0成功。

## 确认的当前直接原因：压缩阈值低于压缩后上下文

worker.py对原生owner显式传`model_auto_compact_token_limit=60000`，覆盖用户全局配置。原生CLI可用context回执828400，用户全局`model_context_window=1000000`；本地阈值60k明显过小。

11:17启动的owner turn，在12:40前后累计31次工具调用、31次compacted。压缩后的last_token_usage仍约72.4k，高于60k；随后每次请求约87.5k，于是几乎每次工具后都再压缩。调用重复pwd、ls、同一candidate.json和enqueue/help；多次承诺实现C2，但尚无C2文件/候选/新任务。进程存活不能证明实验推进。

压缩记录中保留了多轮user消息（每条约6–21k字符）和高优先级上下文。源码NativeOwner.execution_spec每次resume又将ROLE、instructions和新任务摘要作为完整用户消息追加。这些消息跨压缩保留，历史职责及重复状态成为不可压缩底座；只限制每次摘要大小不能防止跨turn累积。

用户明确指令后：配置窗口1,000,000、最终压缩阈值900,000（用户先要求1M，随后明确900k）；结束旧压缩循环turn并通过原生部署加载新配置，恢复SID `01a0da32-f977-7f70-a050-33954904e9cc`。实际进程argv已核对为`model_auto_compact_token_limit=900000`，全局请求context为1M。请求配置不等于provider实测接受满1M上下文；实际窗口回执仍需分别记录。没有修改总截止或消费约束。

## 其他设计缺口

| 缺口 | 代码/证据 | 最小改进方向 |
|---|---|---|
| 空wait可以永久休眠 | native-tools接受无task、无wake_at的wait；completed又在部分路径默认生成空wait | 区分用户明确暂停与无人可唤醒的等待；活跃目标无等待对象时返回一次可行动恢复，不付费忙轮询 |
| 健康只看进程 | native.tick遇running立即返回；worker.poll只看退出/总deadline；程序heartbeat每15秒独立更新 | 分开显示服务存活、owner活动、最近有效产物/任务派发；只在重复压缩或无进展事件出现时触发恢复 |
| 重试计数可被无关结果重置 | enqueue前fresh事件使recovery_count归0；06:43–08:46发生5次controller退出，新GPU结果穿插 | 同类controller故障的恢复计数与普通worker完成事件分开；保留首错与实际终止错误，恢复不能等同重复resume |
| 基线身份没有显式修复关系 | selection.baseline_id仍指旧RxR；projection把parent!=null的修复版本算进算法候选 | 显式current comparison baseline／supersedes与runtime条件，不按名字猜，也不修改旧分数 |
| Controller所有工作在一条长会话 | 本轮proposal/development/repair独立任务数为0，工程/研究均在owner执行 | 负责人统筹，有限独立工程任务可委派同一worker；无需固定角色链或新增主管 |

当前07:28后没有新增评测；11:17后的具体停滞具有明确压缩循环证据。早前5次PROCESS_EXIT需区分压缩请求失败与provider网络错误；不能仅凭反复出现的models列表格式warning认定全部退出原因。该warning在成功turn也存在。

原生负责人11:17的说明将问题概括为“空wait”，但本轮实际事件记录09:03、10:15、11:17均有continue并续接，不能把这几个小时全部归因于未唤醒。当前主要是被唤醒后压缩循环；空wait是独立可达设计缺口。

## 收敛范围

保留一个原生Codex负责人、任务表、通用worker、事实投影与Hindsight。无需增加监督agent、审批层或周期付费催促。

先通过用户1M配置解除当前压缩循环，再减少重复全量上下文注入、修复无等待对象的休眠与重复故障计数，加入低成本进展信号。把已存在的task/attempt和模型事件用于判断即可，不另造工作流语言。以恢复后实际新增模块、派发和测量检验改进，不能仅看running。

证据：运行根`verification/liveness-audit/facts.json`、`context-config-before.json`、实际部署及原生rollout；主任务表/历史证据完整保留。

## 后续状态更正（13:12）

用户随后将压缩阈值调整为 500,000；1M 上下文配置不变，热重载作用于后续 owner 回合。基线身份与缺测恢复已落实，详见 [基线覆盖恢复](baseline-recovery-20260926.md)，首页现为71/72、1项补测中。前文35/72及900k描述的是审计与中间恢复时点。
