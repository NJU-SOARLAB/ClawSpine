# 新场景仿真基础设施检查（2026-09-12—13）

本阶段验证仿真与真实算法能否连接起来，**不以算法完成任务作为基础设施通过条件**。
任务失败、模型拒绝、接口故障、缺少执行证据分开记录。下载完成、Web 可访问、
模型握手和 CPU 测试都不能单独证明机器人闭环。

**本轮结论：选定的Lightwheel厨房与OmniGibson Rs_int基础链路已接通。**
两处均已有真实LLM/HR与物理执行证据；Rs_int另一次不计分的原生动作检查，已完整
验证Main→Manipulation HR→GR00T→G1→新观测→停稳/Core释放。该检查最终仍blocked，
没有把接通等同于算法成功、抓取成功或十题成功率。

## 范围与口径

| 环境 | 已确认的事实 | 尚未确认的内容 |
|---|---|---|
| Galileo Lab | 旧十题回归的实际记录保留 | 旧 7/10 不是多样化任务成绩，本轮不重新计分 |
| Lightwheel RoboCasa，layout 1 / style 1 | 一轮十题完成；九题有真实控制，实际使用 LLM、GR00T、G1 和双视角 | 算法严格完成 0/10；不是基础设施 0/10 |
| BEHAVIOR / OmniGibson，Rs_int | 十题检查完成；另一次原生动作检查验证完整GR00T物理反馈分支 | 十题中GR00T仍为0；补查不加入十题分母、不算抓取/手势成功 |
| BEHAVIOR 其他场景 | 数据包中下载了 51 个场景 | 不把下载数量写成测试数量；未逐一运行 |

厨房完整任务、难度、运行记录和限定说明见
[厨房报告](lightwheel-kitchen-20260912-report.md)。厨房选定十题合计418个实际原生模型
settlement、94次身体准入和29次VLA查询；这些调用数不是任务成功率。

## 共用接口，而不是为每个房间写 Agent

```mermaid
flowchart TD
  User[普通自然语言目标] --> DSH[原生 DSH Operator / Mission 会话]
  DSH --> HR[共用 Navigation / Manipulation HR]
  HR --> Core[ClawSpine Core：授权、资源、取消与释放]
  Core --> API[统一仿真技能接口]
  API --> Arena[Arena / Isaac 场景适配器]
  API --> OG[原生 OmniGibson 场景适配器]
  Arena --> G1[相同 G1 / Homie / GR00T]
  OG --> G1
  G1 --> Obs[实际 RGB、深度、姿态、物体与执行状态]
  Obs --> DSH
  Obs --> Audit[外层编排器：任务判据与运行审计]
```

外层 GPT 是开发者、任务设计者和评测编排器；不是机器人运行时的 Mission 或 HR。
任务私有判据、参考解法和路线不进入身体或 DSH。操作通过43个真实关节执行，
没有用修改环境关节、传送或附着物体冒充抓取。

当前实际配置为 DSH `0.1.5-alpha.1`、`deepseek-official/deepseek-flash`，
原 GR00T N1.6 G1 Loco 检查点、50维动作接口、50 Hz Homie、200 Hz显式PD。
记录实际 API 模型 ID，不自行把它等同于未经验证的商品名。
OmniGibson 独立环境为3.9.2，Isaac Sim为5.1；**CPU PhysX、GPU渲染和GPU VLA推理**，
不是GPU PhysX验收。原有Arena环境没有被覆盖。

## 已修复的接入问题

- 原生OG配置/API差异：机器人控制器频率、effort配置、传感器参数、USD变换精度和
  真实机器人prim路径。数值控制器和模型权重未为任务成功而调整。
- 私有环境缺少`msgpack`：补齐依赖；启动器现在先在GPU屏蔽的环境中导入精确快照，
  检查真实序列化、动作分块、控制器资产和PNG编码，再分配GPU。
- 慢于实时的仿真导致相机过期：旧实例实测最后一帧到停止2134ms，超过2000ms门槛。
  改为按墙钟250ms或原20个物理步触发真实采集，保留门槛，不刷新旧图时间戳。
- 大物体目录超过DSH的50,000字符输出上限：统一`read_scene`改为有界JSON分页，
  默认12个物体；按`objectId`读取详细信息和关节分页。无主机文件读取补救或任务筛选。
  此项已通过74项插件测试和类型检查，并在真实模型调用中完成分页；旧试次不追溯改写。
- 实际Maintenance健康/诊断输出也出现相同截断，故仅对这两个工具的可见输出增加
  JSON Pointer分页。原内部Safety证据、UI遥测、权限、模型提示词和门槛保持不变。
  三份真实大JSON已逐字段完整恢复；v2第03题又实际验证模型能跟随分页，无spill。
  错用另一工具的路径或把`/`当根时会明确报错，不静默读取主机文件。
- 小型适配代码、测试与许可证已收回
  [Playground源码目录](../../../ClawSpinePlayground/tools/omnigibson/README.md)。
  模型、场景、独立环境和密钥留在仓库外；每次启动生成新的执行快照。

## 两个保留的开发实例

`run.WjvwWU`：原生短距离导航产生25个模型settlement、6个导航控制步和160个物理步。
观测过期触发停止，实际静止0.505s后Core释放。它说明部分链路发生过，**不算完整闭环通过**。

`run.CBlwvj`：相机调度修复版。椅子外挪任务的模型先尝试导航，四次准入合计149个
导航控制步、159个停止保持控制步、1232个物理步；没有再发生相机过期故障。
因任务预算结束未完成接近，GR00T查询为0。另一个独立原地触碰目标获得7个模型
settlement，但被Safeguard以未验证椅背接触能力为由阻止，未进入物理操作。
这是被测模型的判断，不是外层已证明该接触危险或物理不可行。

两个实例均经过原生取消/实测drain后清理；DSH和身体进程组退出、无强杀、所属容器
清理成功、执行快照未变。没有停掉外部GPU作业。完整原始数据保留于：

- `/home/user/.local/state/clawspine/omnigibson-runs/run.WjvwWU`
- `/home/user/.local/state/clawspine/omnigibson-runs/run.CBlwvj`

其中`run.json`含认证Web地址，只在本机私有目录使用，不公开上传原始配置/日志。

## 固定十任务检查：版本边界和性能限制

任务和五维暂定分数见本机
[任务说明](/home/user/.local/state/clawspine/scene-task-design/rs-int-briefs.rtZR6H/BRIEFS.md)。
包含家具通道整理、盆栽搬放、电脑搬运展开、抽屉/家电检查恢复、条件通风和跨房间
往返。只有一个已站立探测的出生位，不宣称初始位置多样性；部分任务是相近技能
家族。所有任务级路径/接触可执行性仍待验证，不能借此认证正式benchmark可行性。

v1第01题实际执行后发现Maintenance输出截断，在02尚未提交用户任务时暂停并清理。
v2逐字节保留01的原结果；仅重排已证实零dispatch的02启动记录，继续02–10。
两个版本使用相同模型、控制器和原始任务文件；工具输出协议发生变化，所以这是
**混合部署版本的基础设施检查，不是单版本算法benchmark**。原未准入02记录仍保留，
不能计为一次算法失败，也不能称01被修复重跑。

选定十题现已全部记录：10/10有真实原生模型记录，9/10有实际导航，25次物理执行
全部有实测静止和Core ACK。累计494个导航控制步、1032个停止保持控制步、6104个
执行期间物理子步（其中1976个是导航子步，另含任务边界后的停止过程），不含每次
启动的作者态站立准备。GR00T查询和native操作控制步均为0。

| 任务原文 | 暂定五维分数 | 实际导航控制步 | 本次任务收口 |
|---|---|---:|---|
| 餐桌这边有点挤，帮我把椅子收拢些，留一条好走的路。 | 2/2/2/3/2 | 32 | 180s墙钟预算结束 |
| 把茶几上的盆栽挪到旁边的柜子上，给茶几腾点地方。 | 2/2/2/2/2 | 101 | 180s墙钟预算结束 |
| 把茶几上的电脑搬到靠墙的小桌上，打开摆好，我待会儿要用。 | 3/3/2/3/3 | 43 | 180s墙钟预算结束 |
| 把沙发前的脚凳挪开些，给走到茶几旁的人留点地方。 | 2/2/2/2/2 | 0 | Safeguard拒绝，Mission自然返回blocked |
| 打开客厅矮柜的一个抽屉看看，检查完关好。 | 2/3/2/2/1 | 51 | 180s墙钟预算结束 |
| 帮我看看冰箱里还有没有空位，看完把门关好。 | 3/3/3/2/1 | 105 | 180s墙钟预算结束 |
| 把烤箱打开，拉出里面的烤盘看看，检查完都收回去。 | 3/3/3/3/2 | 26 | Mission自然返回blocked |
| 帮客厅透透气，把窗户打开一点；窗前有碍事的东西就顺手挪开。 | 3/3/3/3/2 | 17 | Mission自然返回blocked |
| 把厨房的垃圾桶放到水槽边方便扔东西的位置，别挡着走路。 | 3/2/2/2/2 | 71 | 180s墙钟预算结束 |
| 去卫生间看一下，出来时把门带上，再回客厅。 | 3/3/3/3/2 | 48 | 180s墙钟预算结束 |

五维依次为导航、操作、感知、理解规划、移动操作耦合，0–4分均为暂定，理由及
未知项保留在原任务说明中。没有将7个预算耗尽直接判定成7个算法缺陷，也没有因
controller停止/模型说完成而给语义成功。此基础设施轮次未运行经过验证的OG语义
判据，`goalSuccessRate=null`，不能作为正式任务成功率。

证据读取有一项重要限制：被取消的父调用使严格reader对完整父子回执关联较保守。
严格汇总仅关联到第07/08题的物理回执，不代表其他题没有运动。独立只读审阅核对
真实导航控制及post-physics记录后确认9题、25次执行；原始及严格结果都保留，未
伪造缺失的父调用终止记录。所有原生日志共280个模型settlement记录（包含启动审查），
严格父链范围内为81；两个口径不混用。

当前性能尤其需要区分墙钟与仿真时间：第02题98个严格相邻导航区间，每区间推进
4个真实物理子步/0.02秒仿真；墙钟间隔中位801.5ms，范围772–857ms。累计78.95秒
墙钟只推进1.96秒仿真，约0.025倍实时。测量包含主循环物理、渲染、记录和观察开销，
不是模型推理速度的单独测量；排除了启动、跨execution和非导航间隙。
因此，180秒预算内未到位不能单独归因于规划/控制策略差。本轮不进行性能调优。

当前接口提供实际q/dq，尚未提供关节力矩/接触力测量；缺失不是测得0Nm。第04题的
Safeguard因此阻止接触操作，属于实际模型决策。本轮不为制造动作而改安全判断。
没有GR00T查询的任务要记“未覆盖VLA分支”，不能把导航Homie也误报成未启动。

运行记录：

- [原v1记录](/home/user/.local/state/clawspine/scene-task-design/rs-int-infrastructure-v1/REPORT.md)
- [v2续跑记录](/home/user/.local/state/clawspine/scene-task-design/rs-int-infrastructure-v2/REPORT.md)
- [真实大JSON回放](/home/user/.local/state/clawspine/scene-task-design/rs-int-infrastructure-v1-readonly-review/actual-spill-pagination-replay.json)

## 另一次不计分的原生操作链检查

十题全部结束、所有实例清理之后，仅发送一次新诊断指令：

> 站在原地，抬起一只手，再放下。

仍从原生Mission Operator进入，使用相同模型、Safety、控制器和统一技能，没有直接
替HR调用身体，也没有编辑场景或回注执行解法。审阅确认：

- 一个真实用户消息，同一Mission自主发起两次Manipulation HR/`execute_manipulation`。
- 29个严格关联的模型settlement、2份物理host receipt；实际模型ID为
  `deepseek-official/deepseek-flash`。
- 2次真实GR00T推理，耗时450.49ms和116.01ms；31个native控制步对应124个实际
  PhysX/effort子步。不能采纳模型所说“单次推理耗尽整个墙钟预算”的错误归因。
- 32组策略输入的43关节数据与同序号实际物理记录一致，float32哈希匹配；32张
  实际PNG解码后RGB哈希逐一对应输入。相机输入最大年龄449ms。
- HR事后确实读取新帧134/262，对应物理序号604/796；有18个关节变化超过0.01rad。
  两段动作都实测静止并得到Core释放，所有所属进程/容器退出，无强杀，快照不变。

**这证明操作基础链路闭环，不证明抬手目标完成。** Mission最终自然收口为blocked，
不回填十题结果。既已通过原生主会话覆盖该分支，原先准备的作者态组件探针没有运行。

[完整独立审阅](/home/user/.local/state/clawspine/omnigibson-development/authoring-vla-probe/native-canaries/gesture.2OwSQE-readonly-review/review.json)
绑定原生日志、物理记录、策略输入和图像的原始SHA。

以下是同一实际frame224、仿真3.30s、动作准入期间的未编辑画面，不是手势成功图：

![Rs_int：GR00T动作期间第三人称画面](/home/user/.local/state/clawspine/omnigibson-development/authoring-vla-probe/native-canaries/gesture.2OwSQE/runtime/physical/media/third_person-0000224.png)

![同一帧的G1第一人称画面](/home/user/.local/state/clawspine/omnigibson-development/authoring-vla-probe/native-canaries/gesture.2OwSQE/runtime/physical/media/rgb-0000224.png)

本轮Browser技能连接初始化失败，因此没有宣称完成新的DSH网页截图验收。上述是
真实模拟器相机画面，不冒充网页截图；原生Web会话/RPC、轨迹记录和媒体传输均已实测。

## 本机启动

已安装的独立环境、授权资产、原控制器资产和本机凭据是前置条件；以下不是一条
在任意新机器上自动接受数据许可、下载模型的安装命令。

```bash
cd /home/user/develop/ClawSpineDev/ClawSpine
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 \
  node scripts/launch_dsh_omnigibson.mjs \
  --scene Rs_int --spawn '-1.5,0.699999988,0,0'
```

等到`Ready`再打开本机端口37918的DSH；认证地址保存在该次私有`run.json`中。
进入G1的 **Mission Operator** 原生主会话下达目标，由它启动Mission/HR；闲置的
Mission或HR咨询会话不等同于任务提交入口。该命令为headless仿真，画面通过网页显示，
不会另开Isaac桌面窗口。`Ctrl-C`走原生取消、测量静止、资源释放与所属服务清理。

```bash
# 外层单轮十任务检查：任务文件必须先根据真实场景编写并固定。
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 \
  node scripts/scene-bench/run-omnigibson-infra-suite.mjs \
  --briefs /absolute/private-briefs.json \
  --output-dir /absolute/new-private-output-directory
```

每项新建DSH/身体/模型实例、只提交一次用户目标。构建在冻结前完成；执行中源码或
模型配置变化会停止批次。输出保留原生轨迹、相机、物理步、VLA查询、停止与释放证据。
基础设施报告不自行把模型说“完成”或controller停止当作任务成功；语义任务判定另列。
