# GPT-6 Whole-body HR：绕过 VLA 的 G1 实验

> Historical optional composition. This document describes the earlier dedicated
> whole-body HR experiment. The current product entry uses a native DSH session
> without that mandatory HR; start with [the architecture](../migration/ARCHITECTURE.md)
> and [getting started](../guides/getting-started.md). Results below remain tied
> to their original versions, not the current runtime.

这是一个可选控制路径，保留原有 VLA 部署，不修改 DSH Core 的模型循环。
外层编码助手负责开发与测试；实际机器人决策来自 DSH 中配置的 GPT-6。

## 架构与适用范围

```mermaid
flowchart TD
  User[原生 DSH 用户会话] --> Mission[Mission Operator / Mission]
  Mission --> HR[Whole Body HR · GPT-6]
  HR --> Core[ClawSpine 调度 / 资源 / 取消]
  Core --> LR[Low Reflex · 短时关节位置与速度段]
  LR --> Upper[上肢：关节目标插值]
  LR --> Lower[下肢与腰：原生 Homie 平衡 / 速度控制]
  Upper --> G1[同一 G1 · Isaac / Arena]
  Lower --> G1
  G1 --> Obs[实际关节 / 姿态 / 第一与第三人称图像]
  Obs --> HR
  Safe[异步 Safeguard] --> Core
```

现有 Arena G1 全身控制器本来就接受上肢关节目标和机体速度，因此无需让
GPT-6 运行高频伺服循环。HR 根据新观测产生一个短动作段，Low Reflex 在50 Hz
控制循环中执行；段结束归零机体速度，实测停稳并释放资源后才能继续。
上肢和下肢同时运动可在同一段表达，不让两个控制器争抢同一身体。

这适合先实验移动、抬手、姿态调整和视觉反馈。直接给关节角不等于可靠抓取：
精确接触、遮挡下的手眼配合、碰撞理解和灵巧操作仍是模型/技能能力问题。
本路径没有隐藏IK轨迹、抓取脚本、物体关节写入、附着或传送，也不回退到GR00T。

## 可插拔边界

- Core / 传输只处理协议、权限、并发、取消、真实停止与资源释放；不写任务风险判定。
- 语义安全由Safeguard及后续演进的安全系统负责。当前小型Safety Kernel仍是原有占位，
  没有新增一个逐actuator判断的程序化安全内核。
- 可执行关节组从实际WBC控制器读取。机器人相关运动参数仅在Low Reflex中定义，
  向HR作为观测公布，不在通用HTTP、工具schema和提示词里重复硬编码。
- 插件默认低速实验参数可用`--whole-body-config /absolute/controller.json`替换；
  `maxJointSpeedRadps`、`maxTranslationMps`、`maxYawRateRadps`、`maxDurationMs`
  支持显式`null`表示不设相应实验限制。它们不是碰撞安全或实机安全保证。
- 当前机器人控制器仍沿用既有局部障碍停止逻辑；这是可替换控制器的行为，
  不是新加的通用任务风险规则，也不替代Safeguard或训练后的安全模型。
- 模型继续通过YAML角色配置。插件版本、模型路由、场景和试次记录属于外层复现信息，
  不应变成限制后续所有控制器实现的通用身份校验。

联合动作接口为`execute_whole_body({upperJointPositions, velocity, durationMs, maxDurationMs?})`。
关节使用名字和弧度；`velocity`是`{frame:"body", vx, vy, wz}`，单位m/s、m/s、rad/s。
`durationMs`为模拟时间；`maxDurationMs`是墙钟执行预算，二者不混用。
默认配置仍保留本次低速实验值；实际可用参数由`read_whole_body_state`提供。

## 模型与授权

采用用户指定的[V1ki订阅插件](https://github.com/V1ki/dsh-plugin-subscriptions)，
当前安装版本`0.9.0`，保留DSH `0.1.5-alpha.1`。
Mission / Vision / Whole-body角色为`codex/gpt-6-astra`；Safeguard和Maintenance
保留原有`deepseek-official/deepseek-flash`。没有用外层编码助手代替内部模型。
模型与工具调用接口先按[官方GPT-6文档](https://developers.openai.com/api/docs/models/gpt-6-astra)
核对，再通过上述插件的Responses路径实测；没有将官方API目录等同于订阅账号授权。

用户已在插件自己的OAuth页面登录。每次仿真实例有独立`DSH_HOME`与会话，
只链接该插件的私有授权目录，不复制令牌、不读取Codex app凭据。
登录实例需先停止，避免多个宿主同时刷新同一授权。

独立原生文本canary已通过：请求上下文为`codex/gpt-6-astra`，实际流式ACK和用量
均在持久日志中；约4.38秒包括会话准备，不是TTFT，也不代表机器人控制延迟。
[本机canary记录](/home/user/.local/state/clawspine/dsh-subscriptions-login/native-gpt6-canary.json)
只证明文本模型接通，图片、工具和物理动作由单独仿真试次验证。

## 基本测试

在已安装场景、Docker运行环境、DeepSeek凭据和上述订阅授权的本机：

```bash
cd /home/user/develop/ClawSpineDev/ClawSpine
corepack pnpm@11.7.0 build
corepack pnpm@11.7.0 --dir ../ClawSpinePlayground build
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 \
  node scripts/scene-bench/run-whole-body-smoke.mjs
```

只发送一次普通用户目标：

> 往前走一小段，停下来抬起右手打个招呼，再把手放下。

默认选Lightwheel RoboCasa厨房layout1/style1，同一已验证出生位。
固定600秒墙钟、120秒模拟时间上限，不在运行中补关节角或改程序。
这是基础可用性试次，不是多任务benchmark，不给复杂移动操作成功率。
物理事实与模型自述分别记录；若实际用旧`navigate`走路，不能冒充已验证
GPT-6直接生成非零速度段。

仿真使用CPU PhysX和GPU渲染；不启动VLA容器或占用其检查点显存。
当前继承的仿真在技能之间暂停物理推进；本测试不是实机高频实时性认证。
如需保留界面并自行下达指令，使用交互版：

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 \
  node scripts/launch_dsh_sim.mjs --control-mode whole_body \
  --scene-usd /home/user/.cache/clawspine/scene-assets/lightwheel/robocasa-kitchen-layout1-style1/robocasakitchen-1-1/scene.usd \
  --scene-id lightwheel-robocasa-kitchen-layout1-style1 \
  --spawn '2.5,-2,0,1.5707963267948966' \
  --observer-eye '2.75,-4.4,2.2' --observer-target '2.75,-0.4,1.2'
```

就绪后打开本次私有`run.json`里的认证Web地址，进入G1的**Mission Operator**
主会话发目标；原生HR会话、插话和trajectory复用既有界面。Ctrl-C停止并清理该实例。
如果需要重新登录，先停机器人实例，再启动本机已准备的登录profile：

```bash
DSH_HOME=/home/user/.local/state/clawspine/dsh-subscriptions-login/dsh-home \
  corepack pnpm@11.7.0 exec dsh --profile web \
  --patch /home/user/.local/state/clawspine/dsh-subscriptions-login/login.patch.json \
  --port 37928 --no-open
```

## 本轮记录

首次启动`run.4efkoZ`加载了真实G1和双相机，但DSH因禁用HR产生空ACL项而退出，
没有提交用户任务。该装配错误已定位，原始记录保留；唯一所属容器已清理。
该启动记录不计为一次机器人任务失败或成功。

简化后的版本于`run.t5A02R`完成一次真实自然语言试次，未由外层重发任务、补关节角
或改动运行中程序。它没有加入任何旧benchmark分母。

| 项目 | 实际结果 |
|---|---|
| 用户入口 | 1条原生Mission Operator消息，368.076秒后自然结束，未超时 |
| 模型 | Operator 2、Mission 5、Whole-body 35条GPT-6 settlement；Safeguard 10条DeepSeek settlement |
| 模型错误 | 上述52条中50条响应、2条网络失败attempt，由DSH自动恢复；不是零底层重试 |
| 身体执行 | 9次真实`execute_whole_body`，旧`navigate`与VLA操作均未调用 |
| 下肢速度 | GPT-6自行生成两段`vx=0.15 m/s`，持续1.6与1.4模拟秒 |
| 实测移动 | 沿初始朝向前进0.276 m，平面净位移0.280 m，侧向漂移约0.045 m |
| 上肢 | 右肩/肘分段抬起，右腕roll实际约+0.269→−0.159 rad，随后手臂放下 |
| 动作与物理 | 690个whole-body控制步（13.8模拟秒），327个保持步，共4068个真实物理子步 |
| VLA | 查询0，客户端未实例化，没有VLA容器或检查点显存分配 |
| 结束 | 9次实测停稳与9次Core ACK；最终线速度0.00196 m/s、角速度0.00355 rad/s、稳定0.505秒 |
| 清理 | 所属DSH/身体服务均退出，容器删除，无强杀；试次期间输入未改变 |

原生读图工具成功返回第一人称、深度和第三人称观测，GPT-6随后根据新观测继续控制。
真实图像和关节序列支持“短距离前进、抬右臂示意、放下”的基本动作结果。
Mission的`completed`是模型自己的评估；外层结果仍保留`semanticGoalJudgment=null`，
没有宣称通过正式自动语义判据、完整挥手风格评分或复杂移动操作benchmark。
放下不是精确关节复位：右肘最终约0.255 rad，初始约0.0835 rad，残差约0.172 rad。

性能需区分：681个同一次执行、连续物理序号的活跃whole-body区间，
13.62模拟秒消耗67.268墙钟秒，约**0.202倍实时**；包含物理、渲染和记录，
排除跨段的LLM等待。它明显快于上一轮Rs_int所测约0.025倍，但场景与负载不同，
不是严格同条件引擎比较。整条自然语言闭环约6分8秒，不能称为实时连续操作。

沿用的终止计数器在一个`env.step`中途进入terminal后不再累计该步剩余子步，
因此9份终止记录的`physicsSteps`相加是4049；逐控制事件与原始物理序号对应的
真实数量是4068。原记录保持不变，不用计数口径差异伪造丢步或补步。

本机证据：

- [原始试次结果](/home/user/.local/state/clawspine/whole-body-smoke/run.t5A02R/result.json)
- [原生模型与工具链](/home/user/.local/state/clawspine/whole-body-smoke/run.t5A02R/native-private/native-evidence.json)
- [实际关节、移动和控制计数](/home/user/.local/state/clawspine/whole-body-smoke/run.t5A02R/physical-facts.json)
- [原生链只读复核](/home/user/.local/state/clawspine/whole-body-smoke/run.t5A02R/native-review.json)
- [物理与影像只读复核](/home/user/.local/state/clawspine/whole-body-smoke/run.t5A02R/physical-review.json)

本次没有生成`physical/backend-final.json`，未补造该文件；结论依据实际
`ready.json`、`events.jsonl`、`audit.jsonl`及原生回执，具体来源哈希见上述复核。

以下为实际渲染帧，不是AI生成示意图。相机本轮偏上，适合看上肢，但不能从裁掉的
腿部画面单独认证步态；移动结果来自实际根位姿记录。

![右臂抬起后的实际第三人称帧456](/home/user/.local/state/clawspine/whole-body-smoke/run.t5A02R/runtime/physical/media/third_person-0000456.png)

![右臂放下后的实际第三人称帧706](/home/user/.local/state/clawspine/whole-body-smoke/run.t5A02R/runtime/physical/media/third_person-0000706.png)

当前交付是可配置Low Reflex、原生Whole-body HR、订阅模型接入与一次基础闭环实测。
后续连续动作队列、更好的手眼/接触技能、Safety Kernel训练与算法演进可分别作为插件
推进；本轮不继续增加任务轮次或调优成功率。
