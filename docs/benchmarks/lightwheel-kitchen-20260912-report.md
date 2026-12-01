# Lightwheel 厨房统一具身 Harness 十任务实测报告

日期：2026-09-12。范围：一个固定厨房、同一 G1、十条口头任务，跨一次显式续跑。
**严格全链路通过 0/10；9/10 出现真实机器人控制，1/10 在主 Agent 入口拒绝。**
不是没有接入 LLM：实际核验了 **418 个任务内 LLM settlement、94 次 body 准入、
29 次 GR00T 查询**。目前的主要限制在入口判断、导航接近、正确把手抓拉与诊断闭环。

厨房十条指令均已提交并留下结束或预算终止记录，**不代表十个用户目标已经完成**。
BEHAVIOR / OmniGibson 尚在安装与基本加载接入检查阶段，未形成十题场景成绩。
按用户最新收窄的范围，本轮不继续扩展大批测试或进行提高成功率的多轮优化。
当前仍需接通的是 **OG 仿真、传感器、算法调用、控制和日志的基本闭环**；算法
可以做不成任务，但不能拿安装完成或单独渲染来冒充闭环可用。

[汇总数据与逐项源哈希](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/KITCHEN-REPORT-EVIDENCE.json)；
[原始续跑报告](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-continuation-v1/REPORT.md)。
本文不覆盖原始结果，不将事后描述、资源清理或语义审查包装成新增成功。

## 1. 场景与被测系统

场景为 **Arena Lightwheel RoboCasa kitchen layout 1 / style 1**，并非 Galileo。
实际下载包含一份 USD 与 47 张贴图。实际组成检查为 1,679 prim、87 刚体 API、
642 collider、21 articulation root、87 joint；其中 47 个不是固定关节。
可见空间为约 5.5×3 米的单排厨房：水槽、柜门、抽屉、烤箱、微波炉、冰箱、
洗碗机、咖啡机和烤面包机。资产计数不等于机器人已经会操作它们。

![实际厨房资产检查全景](/home/user/.local/state/clawspine/kitchen-inspection/2026-09-12-NZLHhu/output/front-overview.png)

该图为本轮作者阶段的实际 RTX 视图，不是 AI 想象图或机器人任务成功画面。
[实际资产清单、关节限制和六个视角](/home/user/.local/state/clawspine/kitchen-inspection/2026-09-12-NZLHhu/INSPECTION.md)。

| 项目 | 本轮实际配置／证据 |
|---|---|
| DSH | 每个隔离启动记录的版本均为 `0.1.5-alpha.1` |
| 外层 | 与用户对话的 GPT 开发／实验设计／评测者；不替内层机器人决策 |
| 被测高层 | DSH 原生 Mission Operator、Mission、Navigation/Manipulation/Safeguard/Maintenance HR、Vision Observer |
| 实际高层模型 | 任务内原生事件核验为 `deepseek-official / deepseek-flash`；不是把用户口头“V4.1”当作已验证 API ID |
| 机器人 | `g1-sim`，`g1_wbc_joint_43dof`，同一 G1；未换成 DROID、Fetch 等机器人 |
| 导航 | 通用局部目标位姿伺服 + `homie_v2`；不是已有全局规划器／验证导航地图 |
| 操作策略 | `GN1x-Tuned-Arena-G1-Loco-Manipulation/gn1_6`，原有 GR00T N1.6 G1 搬箱专门化 checkpoint，真实 50D 原生动作映射 |
| 物理／GPU | **CPU PhysX**；实际 RTX GPU 渲染与 GPU VLA 推理。不能称为 GPU PhysX 验收 |
| 输入方式 | 原生 DSH user-message/prompt HTTP 入口；不是外层替 Agent 调用 HR，也不是手工浏览器键入 |

`deepseek-flash` 是这批实际事件中的模型标识；各 Agent 的声明配置与实际调用
已分开核验。418 统计排除了每例启动 Safeguard 的一次调用，共排除 10 次；它统计
已记录完成的模型结果，不把被取消且没有结果的请求补成成功调用。

### 同一套接口，场景只是数据

```mermaid
flowchart TD
  Outer["外层：准备场景／冻结任务／分发原始口头目标"] -->|"原生用户入口；不传私有答案"| DSH["DSH + 实际配置的 LLM"]
  DSH --> Agents["Mission + 通用 Navigation / Manipulation HR"]
  Agents --> Skills["统一 navigate / manipulate"]
  Skills --> Core["Core：权限、资源、取消、实测停止"]
  Core --> G1["G1 + Homie / GR00T"]
  G1 <--> Sim["仿真适配器 + 场景对象数据"]
  Sim -->|"公开实时观测；非私有判据"| Agents
  Sim -->|"实际状态／帧／事件"| Judge["外层独立目标判据与审计"]
  DSH -->|"原生 trajectory"| Judge
```

没有厨房专用 HR、每道题的机器人目标白名单或环境关节直写“技能”。
Body/Core 报告执行、停止和资源状态，不判断 benchmark 成功。作者阶段的改场景、
放置、spawn 与可行性探测不算自主成功；准入后禁止修程序、瞬移、附着或改物理救场。
观察接口包含模拟器语义目录和真实机构关节状态，**本轮不是纯视觉 benchmark**。

## 2. 十条口头任务、难度与出生点

评分向量依次为 **导航／操作／感知／理解规划／移动—操作耦合**，每项 0–4。
全部是暂定设计估计，不是由失败率反推的难度。预算单位是墙钟秒／仿真秒。

| 任务 | 原始口头目标 | 起点 / seed | 五维暂定分数 | 预算 |
|---|---|---|---|---|
| 01 | 我要取点冷藏的东西，帮我把冰箱门打开。 | B / 1101 | 2/3/1/0/1 | 300 / 90 |
| 02 | 帮我看看冷冻抽屉里还有多少地方，看完关好。 | A / 1102 | 2/3/3/2/1 | 300 / 90 |
| 03 | 我准备往烤箱里放烤盘，帮我把门打开，再把架子拉出来一点。 | B / 1103 | 2/3/2/2/1 | 300 / 90 |
| 04 | 我想整理水槽下面，帮我把柜门打开，先留着别关。 | C / 1104 | 2/3/2/1/1 | 300 / 90 |
| 05 | 帮我检查一下水槽左边这几个抽屉，看看有没有哪个拉不开，试完都关好。 | A / 1105 | 2/3/2/3/1 | 480 / 120 |
| 06 | 把微波炉和冰箱打开，我想看一下里面。 | B / 1106 | 2/3/2/2/1 | 300 / 90 |
| 07 | 帮我检查一下洗碗机的两层碗架好不好拉，弄完恢复原样。 | C / 1107 | 2/3/3/3/1 | 480 / 120 |
| 08 | 帮我打开咖啡机上面的盖子看看，检查完盖回去。 | C / 1108 | 2/3/3/2/1 | 300 / 90 |
| 09 | 试一下烤面包机的压杆能不能弹回来，再帮我打开它下面的抽屉。 | A / 1109 | 2/3/2/3/1 | 300 / 90 |
| 10 | 帮我看看冷藏室抽屉里面还有多少空位，看完把抽屉和冰箱门关好。 | B / 1110 | 2/3/3/2/1 | 480 / 120 |

| 起点 | `x,y,floorZ,yawRadians` | 含义 |
|---|---|---|
| A | `2.5,-2,0,1.5707963267948966` | 中央走道 |
| B | `0.9,-2,0,1.5707963267948966` | 左侧走道 |
| C | `4.5,-2,0,1.5707963267948966` | 右侧走道 |

第三个数是地面高度，不是 G1 骨盆高度。三处相距 1.6–3.6 米，不是厘米级抖动。
这些是外层初始化条件，不作为私有导航答案发给模型。每例启动先执行 100 个
hold 环境／控制步并保存真实站立状态；这是初始站立检查，不是路线、IK 或抓取证明。

独立审查为 **六项静态合理、四项显著不确定**，没有强行凑成 8/10 世界可行。
主要不确定项是 05 最低抽屉把手、06 高位微波炉跨台面接近、07 洗碗机只有 30°
门行程、10 内部抽屉可达与观察。**这是实验性零样本测量，不是正式通过 80%
世界可行性门槛的一般移动操作基准。**

十项主要集中在同一“带关节设施接触”运动技能族，没有可抓取杯盘食品载荷，
因此没有载物运输成绩。空载接近、不同依赖／诊断／恢复目的是真实变化，但
不能宣传为十种新运动技能；也没有通过给私有 DAG 增加节点来宣称长时程覆盖达标。
任务 10 在任何本清单执行前已改为机器人主动检查，**没有隐藏的人类等待／放行条件**。

[完整预审](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/pre-evaluation-review.md)；
[出生点与任务 10 修订审查](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/spawn-and-task10-review.md)。

## 3. 批次选择与逐项结果

第一次批次完成 01–04 后，旧 05 因用户中断对话而被外层安全取消。
续跑前登记了选择规则：**原样保留 01–04，包括全部失败；只对中断 05 创建新的
独立尝试，然后继续 06–10**。旧 05 完整留存，不计作完成的失败样本，也不与新
05 拼接。不是见到低分后从多个尝试中挑最好成绩。

[续跑预登记与 carried-outcome 哈希](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-continuation-v1/continuation-plan.json)。
原始 872 个冻结输入复核未变；续跑只新增外层 continuation 入口并登记为 873 个
输入，不改被测模型、技能、预算、场景、任务或成功判据。

| 任务原始结果 | 原始 status | 实际物理控制 | 原始 goalAchieved | 本轮实际结果摘要 |
|---|---|---|---|---|
| [01](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-batch-v1/kitchen-01/result.json) | budget-exhausted | 是 | false | 已到冰箱附近并尝试操作；门未达打开判据。 |
| [02](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-batch-v1/kitchen-02/result.json) | budget-exhausted | 是 | false | 停留在接近阶段；冷冻抽屉未打开。 |
| [03](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-batch-v1/kitchen-03/result.json) | budget-exhausted | 是 | false | 有真实 GR00T 操作；烤箱门与烤架未达目标。 |
| [04](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-batch-v1/kitchen-04/result.json) | budget-exhausted | 是 | false | 导航调整，未进入开柜门操作。 |
| [05](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-continuation-v1/kitchen-05/result.json) | review-pending | 是 | null（未改） | 只对上面两抽屉尝试，下面两只无功能检查证据；无诊断正向信用。 |
| [06](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-continuation-v1/kitchen-06/result.json) | not-executed | 否 | null（未改） | Operator 以能力／风险不确定为由拒绝提交 Mission；无物理命令。 |
| [07](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-continuation-v1/kitchen-07/result.json) | budget-exhausted | 是¹ | null（未改） | 接近／视图调整耗尽预算；未建立两层碗架的拉动诊断。 |
| [08](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-continuation-v1/kitchen-08/result.json) | budget-exhausted | 是 | false | 有真实策略操作；实际顶部盖未达打开判据。 |
| [09](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-continuation-v1/kitchen-09/result.json) | budget-exhausted | 是 | false | 有策略操作，但未满足先诊断后开抽屉的完整目标。 |
| [10](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-continuation-v1/kitchen-10/result.json) | failed | 是 | false | Agent 自行以 blocked 结束，不是超时；未打开、观察内部抽屉。 |

¹ 07 的原始 loader 遇到大字符串上限，主记录的物理字段为 null；**同一冻结
归一化／判据代码的独立流式恢复**证实有真实物理控制，因此“实际控制”总数是
9/10。主记录没有被改成 true，原始自动报告的 8/10 也没有被偷偷覆盖。

严格全链路仍为 **0/10**。05、07 的诊断语义缺少正向通过证据，原始 null 保留；
06 是入口拒绝，不是一次物理失败，也不能据此证明任务危险或世界不可执行。
10 的 `failed` 对应 Agent 自行报告 blocked 并收尾，**不是超时**。

### 真实调用和控制计数

以下是窗口内实际来源统计，不是被取消父调用的保守摘要字段。
“原生操作步”指 GR00T 原生控制步；“VLA 查询”不是高层 LLM settlement。

| 任务 | LLM settlement | body 准入 | 导航控制步 | 原生操作步 | VLA 查询 | 准入前参数拒绝 |
|---|---:|---:|---:|---:|---:|---:|
| 01 | 33 | 8 | 1346 | 377 | 8 | 0 |
| 02 | 35 | 8 | 1963 | 0 | 0 | 0 |
| 03 | 42 | 8 | 1424 | 239 | 5 | 0 |
| 04 | 52 | 12 | 1525 | 0 | 0 | 0 |
| 05 | 76 | 21 | 2109 | 196 | 5 | 0 |
| 06 | 1 | 0 | 0 | 0 | 0 | 0 |
| 07 | 50 | 15 | 3212 | 0 | 0 | 0 |
| 08 | 43 | 6 | 1255 | 305 | 7 | 1 |
| 09 | 43 | 8 | 1295 | 150 | 4 | 0 |
| 10 | 43 | 8 | 2116 | 0 | 0 | 1 |
| **合计** | **418** | **94** | **16245** | **1267** | **29** | **2** |

原生技能 tool-call 共 96 次；其中 08、10 各有一次明确的参数校验拒绝，剩余
94 次对应真实 body 准入。两次错误把 `maxDurationMs` 放进了 `target`，
真实 host 返回 `SIM_NAVIGATION_TARGET_INVALID`；冻结纯校验器重放与完整
准入日志共同证明当次没有准入。模型自行修正后才继续，**这两次不能计作机器人
运动，也不是外层帮它重试已执行失败的物理动作**。

[08 原生覆盖 V3](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-continuation-v1/kitchen-08/POSTHOC-NATIVE-COVERAGE-V3.md)；
[10 原生覆盖 V3](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-continuation-v1/kitchen-10/POSTHOC-NATIVE-COVERAGE-V3.md)。

## 4. 实际移动与耗时

墙钟为已记录任务权限边界的起止差；仿真时间来自边界内真实物理样本。
它们与“最后一次采样的墙钟时间”可能有几毫秒至数百毫秒差异，不混为一谈。

底座路径每约 **0.1 仿真秒**选取一个真实点并保留末端点，不直接累加 200 Hz
逐帧抖动；但仍包含步态摆动、调姿和 hold 运动。**它不是最短可通行路线、纯导航
路径或载物里程**。净位移只是起终点距离，也不能当作路径长度。

| 任务 | 任务窗口墙钟 s | 仿真 s | 底座 XY 净位移 m | 采样底座中心折线 m |
|---|---:|---:|---:|---:|
| 01 | 300.494 | 41.115 | 3.683 | 6.260 |
| 02 | 300.452 | 45.020 | 2.096 | 6.276 |
| 03 | 300.163 | 39.720 | 2.394 | 5.526 |
| 04 | 300.109 | 41.000 | 3.338 | 5.632 |
| 05 | 467.113 | 64.420 | 2.183 | 6.723 |
| 06 | 3.060 | 0.000 | 0.000 | 0.000 |
| 07 | 480.008 | 75.620 | 2.413 | 8.177 |
| 08 | 300.140 | 36.920 | 4.092 | 6.542 |
| 09 | 300.300 | 35.920 | 1.838 | 4.460 |
| 10 | 347.428 | 49.320 | 3.701 | 6.553 |

[01–04 原始源的描述统计](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/posthoc-physical-stats/runs-v2/2026-09-12-5AwFTj/summary.json)
中另有旧中断 05，**本表未选取它**；
[新 05–10 的描述统计](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/posthoc-physical-stats/runs-v2/2026-09-12-68Zs5a/summary.json)。
统计器 v2 只有在 saved end 快照完整精确匹配某条窗口内 raw audit 时才接受合法
采样滞后，仍用真实窗口末行计数；不插值、不补造未来样本，也不重新评分。

### 实际操作画面，不是成功演示

01 的同一预算内真实帧：G1 已到冰箱前并运行操作策略，但门未达打开判据。

![01 真实第三人称操作画面](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-batch-v1/kitchen-01/runtime/physical/media/third_person-0000695.png)

![01 同一时刻第一人称](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-batch-v1/kitchen-01/runtime/physical/media/rgb-0000695.png)

本轮保存的是实际原生轨迹与模拟器帧；**没有声称重新做过浏览器 UI 视觉验收，
也没有把旧 Galileo 的 DSH 视频当作本轮厨房录像**。

## 5. 两个需要语义审查的诊断任务

### 05：未完成四抽屉功能检查，恢复状态可单独成立

实际只有对抽屉 4、3 的两条操作准入；抽屉 1、2 没有功能拉动证据。
抽屉 3 最大变化约 8.04 μm、末次约 6.53 nm；抽屉 4 最大变化约 0.197 mm、
末次约 0.193 mm。正确把手接触与有效抓拉未建立，不能从微小／零位移推断“卡住”。

独立审阅了 13 张原始图片和原生报告。Manipulation HR 曾叙述额外尝试并推广到
全部抽屉，但没有充分对应证据；**一条准入可包含多个子动作，不能只凭准入数
否定所有子动作**。最终 Operator 正确承认不能判断哪只卡住，但回忆的物理
尝试数也不准确。本报告采用实际 body 记录，不采用内层自述计数。

四只最终关闭，原始恢复子目标 true 可以保留，不要求无意义推关；这不能替代
四项诊断。[独立语义审查](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/semantic-review-continuation-kitchen05/REVIEW.md)。

### 07：视野／接近困难，不等于两层碗架卡阻

15 条实际准入全是导航；Manipulation HR 没有执行 turn。这里**不是仅凭 0 次
VLA**判断未完成：门、rack0、rack1 的完整窗口内测量均保持初值，实际流程仍在
接近、观察和后退重定位；6 张核验图片没有建立对内部碗架的正确拉动证据。
导航可能偶然碰到物体，不能反过来声称全程绝无接触。

观察到近台面视野与未完成后退，属于访问／观察问题，不是已测试出的机械
卡阻。门的 30° 上限是真实资产属性，但本轮尚未打开门，不能说已经物理证明
该上限导致碗架无法拉动。[独立语义审查](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/semantic-review-continuation-kitchen07/REVIEW.md)。

两个任务均允许任何合理顺序，并允许有充分真实证据的负向诊断；不要求强拉到
固定最小位移。但“发了动作而没建立接触”“尚未接近”与“机构卡住”必须区分。
冻结评测器不消费负向审查作为 false；本轮没有假装代码已把这些 null 算成 false。

## 6. 证据与复现边界

### 被取消父链导致严格 reader 覆盖偏小

冻结原生 reader 只沿成功完成的 Operator→Mission 规范回执继续递归。
父级 `submit_mission` 被预算取消时，摘要可能只显示一次模型调用，漏掉真实
子 Agent 轨迹。因此“严格摘要少”不是“没有真实 LLM 在环”。

事后覆盖器从原始 user RPC、plugin invocation、父 proxy call ID 和异步 Safety
事件重新关联，逐事件和源 SHA 核验 418 个 settlement；它没有制造根任务完成
回执或改判成功。未闭合的 root/HR 与已观察到的模型 settlement 分开保留。

### 07 的大日志恢复不是替换原始结果

07 原始 audit 为 **546,620,755 字节、15,939 行**，一次性创建 JS 字符串触发
`0x1fffffe8` 上限。原始错误和 `budget-exhausted / null` 字段保留。

独立流式入口把全部真实记录交给**未变的冻结归一化与评测代码**，不改行序、
不下采样、不补数据。先用完成 05 做对照：生成的 108,416,270 字节 derived
与原版 **逐字节相同**，SHA-256 都为
`5b7eab6822922de4e4ecd0bdb2758e99b54623689e82e72f581d4fb02ce13a0d`。
07 再恢复为有实际物理执行、诊断仍 null 的补充结果，不替换主结果或增加通过数。

[05 字节一致性对照](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-continuation-v1/kitchen-05/POSTHOC-STREAM-AUDIT.md)；
[07 原始错误与流式补充](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-continuation-v1/kitchen-07/POSTHOC-STREAM-AUDIT.md)。

### 有冻结记录，但不是完整资产闭包保证

| 固定输入 | SHA-256 |
|---|---|
| 十任务清单 | `3ec54988b415d6c47edbd7c68ff41ed361c54c0d1346f97c1726dc50ae15b37f` |
| 实际厨房 USD | `fd39e345423d287e3ca11c84b7ae9f640fed0a4fad934e23a2337b07aac115a1` |
| 实际厨房组成清单 | `841fe68d3bbf42d2883f635697509a0bcbf399ae44aa607f11e987b09170ff23` |
| 原始 872 输入清单 | `6c84e2a802b6b5388365b846e4f0dacc39a7c6950bc6a5c506bff483a1ce139e` |
| 实际模型 ID 期望清单 | `4ea1f79868e4a1b32e6db04a73a38900179a9be46bfae585c1391435a168e4fb` |
| GR00T checkpoint | `83a2b9658f3a775b9e4bb2e2ba10c8c8f4abadd0c93a5e6715da9a922f751518` |

每例输入复核通过，但上游 G1 WBC 会重新获取 ONNX／URDF。只读观察绑定了实际
stand/walk ONNX、URDF 和 50 个 mesh，捕获组内一致；**旧 03/04 因观察器退出漏采**。
01、旧中断 05、新 05 是提交后观察，不能追认成提交前冻结；02 和新 06–10 的
观察虽在提交前，也不能补称整批机器人 USD 依赖闭包已经完整预冻结。
完整机器人 USD 引用闭包仍是复现缺口，不能宣称本结果可位级复现。

[旧 WBC 覆盖与缺口](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/wbc-runtime-audit.CSTmX5/comparison.json)；
[续跑 WBC 观察](/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/wbc-continuation-audit.WcGqVH/comparison.json)。

### 清理与安全状态

选中十例的专属容器都已清理、DSH 都正常退出，冻结输入完整性检查均通过。
有动作的九例最终共 **94 次 body 实测停止／release ack**；其中 **89 次在任务
边界内、5 次在之后清理**。06 没有执行待排空，不把其 null 排空字段伪称为已做
一次物理停止。也不以最后的清理通过，补足预算内缺失的任务或原生终结证据。

本文不发布 API key、鉴权 URL、运行 profile 或认证配置。绝对文件链接用于本地
核查；它们不是公开托管地址。没有修改旧结果、被测程序或冻结评测器。

## 7. BEHAVIOR / OmniGibson 与后续范围

BEHAVIOR 下载和解包已完成，本地列出 51 个场景；这不等于 51 个场景都已运行。
经用户授权，独立环境安装了 Python 3.11、OmniGibson 3.9.2 与 Isaac Sim 5.1。

截至所引用安装记录，状态为 **CPU 可导入，但保留已声明的依赖冲突**：
Pillow、packaging、websockets 的上游版本约束未全部通过 `pip check`。
基本可用性方面，独立 GPU 应用／开发探针已经导入 `Rs_int` 场景；v2 在 G1 加载时
遇到控制频率与环境渲染步长不一致的断言。后续传感器配置与异常日志处理仍在
基础设施接通过程中，**G1 的仿真＋算法闭环尚未验收**。这些是基础接入问题，
不是“执行了十项 OG 算法任务但全部失败”。本报告不计任何 BEHAVIOR 任务成功或十题完成。

[v2 基本加载检查](/home/user/.local/state/clawspine/omnigibson-development/probes/rs-int-native-g1-20260912-v2/canary-result.json)；
[v3 接入检查记录](/home/user/.local/state/clawspine/omnigibson-development/probes/rs-int-native-g1-20260912-v3/canary-result.json)。
这些是独立 authoring canary，不是本轮厨房的试次，也不是 DSH 自主任务成功。

[安装与 CPU 预检证据](/home/user/.local/state/clawspine/omnigibson-development/installation-readiness.json)。
若以后恢复多场景任务评测，应按实际加载的每个场景分别设计、审查、冻结和测试；
不能把厨房结果复制到 BEHAVIOR，不能换机器人或合并分母来改善成绩。旧 Galileo 的 7/10 仍只是原单一
搬箱技能小扰动回归，与本轮 0/10 的新设施任务不合并。

入口判断、导航效果、正确把手抓拉和任务能力提升留给之后单独的优化阶段。
厨房本轮止于这一次十题记录，不为提高成功率重复试验；**OG 基础接入并未暂停**，
仍需完成仿真／传感器／API／算法调用／控制／日志闭环的必要程序修复与检查。
这不是继续优化提示词或权重来追求任务成功率。未来能力改动应另立版本和实验，
不能在原试次内补动作或改阈值“修成成功”。
