# 从三维场景设计移动操作任务

本流程用于建立**多任务 benchmark**，与原先 Galileo 搬箱策略的十项小扰动回归分开。
旧结果保留，但不能用来证明新任务或通用操作能力。

## 谁在开发，谁在被测试

当前与用户对话的 **GPT-6 编码助手是外部开发者 / 任务设计者 / 评测者**，负责
场景检查、测试分发、程序修改和独立核验。**DSH + DeepSeek V4.1 或明确配置的
其他模型，以及 ClawSpine 的 Mission / HR / 机器人策略，是被演进的具身 Harness。**
实际 API 模型 ID 必须单独记录，不根据产品名称猜测。

```text
外部 GPT-6 开发 / 评测者
  ├─ 隔离 Isaac 场景：观察、布置、初始站位、物理探针
  ├─ 任务设计 Skill：口头目标 + 目标判据 / 非强制参考方案
  ├─ 难度与可执行度审查 → 冻结版本和输入
  └─ 只通过原生用户入口分发公开任务
                         ↓
        DSH + 被测 LLM + ClawSpine Mission / HR
                         ↓
              导航 / 操作策略 → 仿真机器人
                         ↓
           独立记录和任务判据 → 成绩 / 缺陷
                         ↓
         下一开发版本；不修补正在计分的试验
```

设计者可以在 authoring 阶段使用场景真值，但不能在正式执行时把私有答案、
参考路线或解决方案喂给被测模型，或者直接替它调用 HR / 控制机器人。正常公开
传感器和已声明的场景目录仍允许使用；必须记录该观察接口。安全停止可以发生，
但要留在结果中，不能隐藏为正常完成。

## 可复用 Skill

仓库入口：[design-scene-tasks](../../skills/design-scene-tasks/SKILL.md)。
本机通过 `~/.codex/skills/design-scene-tasks` 的符号链接发现，权威文本保存在 Git
工作区。可以用 `$design-scene-tasks` 调用；新会话的自动发现取决于客户端加载。
不需要把该 skill 装到 DSH 的机器人 Agent 上。

### 默认生成口头目标，不生成操作说明书

被测模型应自己观察、识别任务范围、选择操作对象和顺序。例如：

> 帮我把工作台腾出点地方，等会儿要用。

> 帮我把两个小箱子在货架上收好。碍事的东西可以先挪开，弄完记得归位。

不再统一附加完整物体清单、初始近远身份定义、专用缓冲区、逐步动作或“放稳松手
返回停止”等测试语言。确有必要的用户偏好可以自然表达；正常操作边界由被测
模型结合观察和常识判断。影响目标含义的重要歧义可通过原生对话澄清，不要求
每一次普通放置或顺序选择都向用户请示。

**不是仅把长指令缩短，同时保留隐藏步骤。** 对第二个例子，汤罐可以不动，
已经放好的箱子可以不动，模型可以选择不同的顺序或临时存放处。只有真正临时
挪动过的东西才需要按用户意图恢复。不能仍用旧的“挪罐头→搬两箱→恢复罐头”
作为唯一答案。判据需要接受符合目标的不同方案，不考模型是否猜中作者的计划。

示例请求：

> 使用 $design-scene-tasks，保持 Galileo Lab 和 G1 不变，检查实际场景，设计
> 30 个不同难度的移动操作任务。至少 60% 包含三个以上有意义的任务阶段，覆盖
> 多对象取送、归位、临时移物后恢复等任务。最多 20% 保留明确的不确定探索项。
> 公开任务像人类口头交代，通常一两句，不给步骤和对象边界清单；允许模型自己
> 理解、规划及必要的澄清，不用私有参考方案限制合理解法。
> 对五个维度评分，分别审查场景合理性与当前 Harness 技能支持度；先交付候选集，
> 未通过可执行度和评测器审查前不要运行正式 benchmark。

Skill 不通过机械改写把一项任务变成几十项。可规模化生成的单位是**不同的状态
转换、依赖关系、对象 / 目的地组合和路线条件**；语言改写、种子与小扰动另作变体。

## 设计与审查约定

五维评分每项 0–4，保留分量和证据，不只给平均总分：

|维度|关注点|
|---|---|
|导航|实际可通行距离、转弯、绕障、通道、接近位姿|
|操作|抓放约束、双臂、精度、开合 / 接触方式|
|感知|遮挡、相似目标、主动观察 / 搜索|
|理解与规划|指代、条件、顺序依赖、多个目标|
|移动—操作耦合|载物行走、转向、多个操作点、重新抓持|

完整等级锚点和审查清单在
[difficulty-and-feasibility.md](../../skills/design-scene-tasks/references/difficulty-and-feasibility.md)。
未经测量的评分标为 provisional。导航要分别记录空载与载物距离，不以直线穿过
家具的距离代替可通行最短路径，也不通过绕圈堆里程。

默认设计目标可以在任务集内明确调整：至少 80% 有证据支持的 world-plausible
任务，最多 20% exploratory 不确定任务，至少 60% 连续任务，多个实质任务族。
这是设计审查目标，**不是承诺 80% 的机器人成功率**。

|状态|含义|不能据此声称|
|---|---|---|
|场景合理 / plausible|具体对象、初始状态、路径和目标有证据支持可行性判断|当前模型一定会做|
|当前策略支持 / supported|所需技能与接口已有相应验证证据|本次任务已经成功|
|实际完成 / succeeded|冻结被测系统在本次试验中通过独立判据|任意对象 / 场景都能完成|

允许少量不确定探索任务，不把已知缺少物体、无关节柜门、完全封闭路线混入普通
完成率分母。已知不可完成请求可作为单独的拒绝 / 澄清负例。正式开始以后不能
因失败而偷偷删除题目；任务缺陷和按预注册规则的复核结果单独报告。

连续任务由目标和场景所需的工作产生，不靠把一次搬运拆成“看、抓、走、放、
检查”或私下强制返程凑阶段。简短目标可能需要多次取送，几个独立目标也未必
有唯一顺序。参考计划的长度不计入长任务覆盖；已经满足的条件和可选临时挪动
不计为必做步骤。简化目标后旧覆盖率可能下降，应如实报告，不补回人为步骤。

## 实际操作 Isaac 场景

使用 Playground 的隔离 authoring 工具，不复用计分中的后端：

```bash
node playground/tools/vla_isaac/author_scene.mjs --help
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node playground/tools/vla_isaac/author_scene.mjs --request /absolute/authoring-request.json
```

它面向外部设计者，运行 pinned Arena Docker，保存请求、实际物体状态、多个
相机视角、碰撞 / 空间探针。场景初始布置和机器人 XY / 朝向可以显式修改；
不会请求 GR00T、DSH 或实际机器人。有限 standing / geometry 探针不能冒充
载物步行、抓取、松手和任务完成的验证。所有修改只作用于新建隔离实例。

操作说明见 [scene-authoring.md](../../skills/design-scene-tasks/references/scene-authoring.md)。
初始站位应先排查地面支撑、碰撞及操作接近条件，不能在含远景的 USD 全局
包围盒里均匀随机出生。新增物体必须保留真实碰撞 / 重力并验证其支撑位置。

本轮实际检查了三个隔离实例，均已清理其拥有的仿真容器：

|实例|实际布置 / 检查|证据|
|---|---|---|
|基准|原始场景；25个standing控制步，8张有效图像|[结果](/home/user/.local/state/clawspine/scene-authoring/2026-09-12-ObuUyx/output/scene-authoring-result.json)|
|扩展A|机器人XY `[-0.5,-0.5]`、yaw0°；新增箱子与汤罐；75步，10张图像|[结果](/home/user/.local/state/clawspine/scene-authoring/2026-09-12-POtmxY/output/scene-authoring-result.json)|
|扩展B|机器人XY `[1.5,-2.5]`、yaw90°；相同新增物体；75步，10张图像|[结果](/home/user/.local/state/clawspine/scene-authoring/2026-09-12-BMUTHU/output/scene-authoring-result.json)|

![实际扩展Galileo场景：原箱子、第二只箱子、汤罐、蓝筐、电钻和不同站位的G1](/home/user/.local/state/clawspine/scene-authoring/2026-09-12-POtmxY/output/after-workstations.png)

这里是实际仿真图片，不是UI想象图。新增物体放置依据实测桌面碰撞多边形；汤罐
实际侧卧，不能声称它已经直立或机器人会抓它。每次记录192个向上支撑面和81个
PhysX采样点，但这些并不是完整可导航地图或抓取/载物通过证明。场景大地平面
会让墙外点也有floor hit，任务生成不能选最远clear cell来虚增导航难度。

可重放请求：Playground的
`tools/vla_isaac/authoring_examples/galileo-enriched-start-a.json` 和
`galileo-enriched-start-b.json`。重放authoring仍不算被测Harness执行任务。

## 任务合约、审查和冻结

[机器合约](../../scripts/scene-bench/CONTRACT.md)包括：场景证据清单、实体与区域、
路线、初始条件、目标语义、参考方案、五维难度、可行性审查及正 / 负 / 时序判据。
口头目标使用 `interpretation` 合约：由被测Harness解决范围，私有计划非强制，
每条有效判据都有用户目标、公开可观察语境、已记录澄清或共同协议作为依据。
单纯改短文本而没有完成语义审查，不能获得正式准入。

```bash
node scripts/scene-bench/cli.mjs audit --scene /absolute/scene.json --suite /absolute/tasks.json
node scripts/scene-bench/cli.mjs audit --scene /absolute/scene.json --suite /absolute/tasks.json --require-ready
node scripts/scene-bench/cli.mjs freeze --scene /absolute/scene.json --suite /absolute/tasks.json --output /absolute/new-freeze-directory
```

`valid` 是结构与引用是否合法；`readyForEvaluation` 是能否准入正式测试。
候选集可以 valid 但 not-ready。未知路线、没有物理证据、任务族单一或没有验证过
的新判据适配器会阻止准入。不要为了通过检查降低难度或伪造 evidence。

口头任务还必须审查合理替代结果：换一种合法顺序、留着已归位的物品、选择另一个
合适空位，不应因与参考方案不同而失败。需要澄清时，预先规定人类或模拟用户的
答复策略并记录真实问答；只能解释意图/偏好，不能发送参考动作、隐藏坐标或工具
调用。询问本身既不是物理失败，也不是任务成功，不能由评测者偷偷回答。

冻结产物把公开任务和私有判据分开。旧的箱子入蓝筐判定器不能直接用于工具归位、
多步往返、条件或开门任务。新增判据应在真实正 / 负样本上测试后才能标为 verified。
冻结也不自动证明策略支持；故意测试能力缺口时仍必须把这些任务保留在既定分母。
这里的freeze工具冻结任务设计及其证据；正式runner还需要记录被测Harness的
代码、模型配置和观察接口版本，不能只拿任务freeze代替整个实验的版本清单。

离线工具回归：`pnpm test:scene-design`。Isaac实际场景探针另在容器中运行，
不混入离线测试，也不使用mock测试通过来替代场景加载与物理检查。

### 当前口头目标候选

[新版12条口头任务](/home/user/.local/state/clawspine/scene-task-design/20260912.spoken.dwubmoTt/candidates-final/CANDIDATES.md)
通常只有一两句话。不再输出物体清单前言、初始近远规则、完整步骤和通用收尾口令。
私有部分也删除了旧的必做动作链与专用缓冲位，只保留有语义来源的目标结果和
真正属于用户要求的条件/先后关系。可选挪动不是必做步骤，已经收好的东西可不动。

这次修改会改变任务实质，不能把上一版的3–4个强制步骤或100%长任务比例原样搬来。
新包对长任务复杂度、合理解空间、可观察边界和澄清协议保持待审查；不是只用更短
提示词重跑同一个隐藏脚本，也不代表已实现新的机器人能力。

### 上一版脚本式候选（历史保留）

[12项候选任务、评分和审查状态](/home/user/.local/state/clawspine/scene-task-design/20260912.wiE3c4fu/candidates-v6/CANDIDATES.md)
已基于上述A/B实际布置生成。分为多次取送、三物体分类、暂存恢复、经缓冲区换位、
中间站释放再抓取、带先决条件的整理等6类；每项3–4个有意义目标里程碑。
11个操作图指纹只是去重诊断，不是11种技能。动作类型仍主要是移动、抓放和重新
抓持，没有把“整理”文字包装成已经训练了开门或工具使用。

两个出生准备位有实际站稳证据，但**全部12项仍保持world=unknown、policy=
unsupported，尚未达到80%合理性准入目标**。这不代表已证明它们不可能，而是尚无
完整的路径/载物扫掠、抓取、自由放置空间和新时序判据证据。不能将这批候选直接
交给旧搬箱策略后声称获得了多任务成绩。

当前生成器已切换为口头目标；以下命令生成新版本，不重现或覆盖旧脚本式候选：

```bash
node scripts/scene-bench/galileo-candidates.mjs \
  --inspection-dir /home/user/.local/state/clawspine/scene-authoring/2026-09-12-POtmxY/output \
  --alternate-inspection-dir /home/user/.local/state/clawspine/scene-authoring/2026-09-12-BMUTHU/output \
  --output-dir /absolute/new-candidate-directory
```

独立审查找出并修正了隐藏的箱子操作顺序、缓冲位置未公开、背景箱子引起的指代
歧义、过高的临时评分，以及恢复任务把中间位置当最终位置的判据问题。
公开任务和私有判据分别保存；候选v1–v5是保留的设计修订，不是机器人试验或重试。
最后一次修订补全了双臂箱体操作的评分依据，并将没有充分遮挡证据的交换任务
感知评分保持为2。这批候选难度集中在中等段，尚不能声称覆盖所有难度等级。

## 后续场景资源

下载工具与运行中状态：

```bash
python3 scripts/scene-assets/download.py status
python3 scripts/scene-assets/download.py verify
python3 scripts/scene-assets/download.py download --background
```

资源位于 `~/.cache/clawspine/scene-assets`，与当前 Galileo pinned runtime 分离。
下载清单记录来源、版本、字节数、SHA-256 和未完成状态；不把源码下载等同于
整个数据集或 G1 仿真已经可用。

- Arena Lightwheel RoboCasa：先固定一个厨房 layout / style，下载实际 USD 和
  依赖资源。DROID / GR1 的官方任务不是现成 G1 策略；后续另做接入验证。
- BEHAVIOR-1K / OmniGibson：用户于 2026-09-12 确认其为纯学术研究并允许继续。
  遵守官方数据许可，仅在 OmniGibson 中使用，不将受限资产提取进 Arena 或再分发。
  本地下载 / 完整性校验与安装 / 解密 / 启动验证分别报告。

官方来源：[Arena 厨房目录](https://isaac-sim.github.io/IsaacLab-Arena/main/pages/example_workflows/kitchen_bench_catalog.html)、
[BEHAVIOR 安装与数据流程](https://behavior.stanford.edu/getting_started/installation.html)。

## 渐进扩建顺序

1. 在 Galileo 中确认多工位、多个可交互对象、多个初始站位及路线证据，生成并
   独立审查候选任务；保留旧十项为单技能回归。
2. 根据候选任务暴露的缺口扩展导航、物体抓取、载物移动及新终态判据。开发试验
   与正式测试分开；更换机器人、策略或辅助控制器必须披露。
3. 通过准入后冻结第一版多任务 benchmark，再通过原生 DSH 会话运行。
4. 用同一设计 / 评测角色边界逐步接入固定厨房和 OmniGibson 场景；不同场景、
   机器人与技能覆盖分别报告，不跨场景挑选成功项拼成一个成绩。
