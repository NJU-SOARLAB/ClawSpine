# 原生 DSH / Thin RSI 第一阶段：实现与单任务实测

2026-09-13，Asia/Shanghai。**完整抓取搬运任务未通过，不能交付为成功 demo。**
原生 GPT-6 已自行生成并运行控制模块，真实双手夹持并短暂抬箱约 8.55 cm；未把箱子
送入蓝筐。实验也发现了两项基础设施缺陷，不能把失败全部归因于算法。

设计先于施工落盘，文献、工程讨论和判断见
[Thin RSI 设计](../migration/THIN_RSI_STAGE1.md)。它取代专门的 Whole-body GPT HR
作为本轮新入口；历史 HR 部署保留兼容，不是新路径的依赖。

## 1. 这轮采取的架构判断

**保留自然语言职责与人类规则，取消 HR 的特殊运行身份。** “HR 定义”可以是一份
skill，由主 Agent 按需要实现成普通 DSH 工具、插件、子 Agent 或本地 Low Reflex。
不预设额外 Whole-body Agent，不要求固定的 Mission→HR 转述链。技能定义本身不是
守护进程，也不能仅因模型读过规则就宣称系统安全。

人类规则始终进入上下文；独立的人类 Stop robot 和外层截止负责停止。实现模块可变，
人类停止和本次实验边界不能由模块自行删除。Core 保留资源、取消与真实停稳交接，
不负责判任务是否成功，也不添加抓取对象/任务风险白名单。这是受信代码仿真实验，
**不是任意代码安全沙盒或实机安全认证**。本轮没有部署新的常驻 LLM Safeguard；
以后它可由相同职责定义生成普通后台模块。

```mermaid
flowchart LR
  H[人类目标 / 规则 skill] --> A[DSH 原生 GPT-6]
  A --> T[直接工具 / Code Mode]
  A --> M[模型自建插件 / 子 Agent / LR]
  T --> S[薄 robot service]
  M --> S
  S --> C[资源 / 取消 / 停稳交接]
  C --> B[G1 本地上肢位置 + Homie 下肢速度]
  B --> W[真实 Isaac / Galileo]
  W --> O[ego / 第三人称 / 本体与接触观测]
  O --> A
  H --> Stop[独立人工停止]
  Stop --> C
  E[外层只读证据与截止] -.-> W
  E -. 录制实际网页 .-> A
```

主要实现：

- `@clawspine/dsh-runtime/native`：普通 Session 可用的机器人服务；真实父调用上下文、
  原生 Code Mode 子调用 trajectory；文件 `.mjs` 插件加载/更新/卸载及源码 SHA。
- `@clawspine/platform-g1-arena-dsh/native`：共用机器人观测、导航、上肢关节/机体速度、
  Python LR 注册与执行。新入口不实例化旧 HR Supervisor 或固定七 Agent。
- 模型工作区含接口源码、无动作示例、`skills/rules-to-module/SKILL.md` 和人类规则，
  **不含外层编写的 IK、抓取轨迹或任务解法**。写源码不等于生效，须实际加载/注册。
- LR 的 `step(observation, elapsed_s, parameters)` 在实际 50 Hz 控制边界执行；动作
  绑定注册版本。普通工具、Code Mode、模块均经同一服务，不伪造 Session/执行身份。
- 原生 Chat/Trajectory 旁分屏显示真实 ego/第三人称相机；修复空白原生 Session 不能
  激活输入区域的问题。无独立 HR 聊天程序，加入实际可用的 Stop robot。

## 2. 环境、模型和任务

任务只派发自然语言目标：

> 把货架上的小棕色箱子搬到旁边桌上的蓝色筐里。

场景是 **Isaac Arena 的 Galileo Lab / `galileo_locomanip` 背景**，用数据配置
`ClawSpinePlayground/tools/vla_isaac/scenes/galileo-single-box.json` 装配小箱与蓝筐。
没有切换到厨房或 OmniGibson，没有任务中物体附着、传送或环境关节写入。
G1 保持原 43 关节 embodiment，Homie V2 负责下肢平衡；没有调用 GR00T/VLA。

DSH `0.1.5-alpha.1`，V1ki `dsh-plugin-subscriptions@0.9.0`，真实模型事件均记录
`codex/gpt-6-astra`，主会话选择 High。用户已授权的订阅登录被复用，没有外层 Codex
代替被测模型输出机器人动作。DSH 始终使用 **8889**。

该实例为**真实 CPU PhysX + GPU 渲染**，不是 GPU PhysX 吞吐验收。控制周期 20 ms，
物理子步 5 ms；仿真在工具之间暂停。本次总计推进 126.62 仿真秒，远小于 30 分钟
墙钟时间，不能称为实机实时闭环。相机之外还公开物体/本体几何、实际 Jacobian 和
接触信息，故也不是仅凭 RGB 的泛化评测。

## 3. 30 分钟如何使用

| 记录 | 本地开始—结束 | 模型窗口 | 结果 |
|---|---|---:|---|
| 第一段 `run.etJig5` | 03:41:10—03:59:01 | 1071.286 s | 自编控制器；发现观测参考点问题后停止 |
| 剩余预算续测 `run.bdkA7r` | 04:18:04—04:30:12 | 728.362 s | 双侧夹持、短暂抬起；随后掉落，未入筐 |
| 合计 | 两段独立记录 | **1799.648 s** | **任务未完成** |

中间约 19 分钟用于终止旧实例、修复基础设施、验证观测并重新装载同一初始场景。
因此这是**约 30 分钟累计模型任务窗口、约 49 分钟首尾跨度**，不是连续 30 分钟。
第二段只分配剩余 728 秒，没有再开一个 30 分钟。该分段与场景重置使它不是严格冻结
软件版本的 benchmark；它是基础设施修复后续测的开发记录，不能合并成一次成功率样本。
第二段触发独立墙钟截止；没有第三段模型任务。

续测只告知修复事实与剩余预算，没有给出抓取方案。模型先前生成的四个 Python 文件
原样保留，旧状态移入 `previous-attempt/`，要求重新获取实时观测。
独立的只读 LLM preflight 不计入任务窗口或下面的任务调用统计。

## 4. 实际验证了什么

| 能力 | 证据 / 边界 |
|---|---|
| 原生主 Agent 直接调用机器人 | 实际 whole-body 与导航执行；DSH 原生记录 |
| 编码组合工具 | 主 Agent 实际使用 Code Mode，含真实嵌套调用 |
| 自主选择子 Agent | 第一段自行 fork 1 个子 Agent 编写数值 IK 模块 |
| 自编并注册本地 LR | `palm_servo.py` 实际注册；两段共 **2640 控制 tick** |
| 反馈驱动开发 | 生成 FK/Jacobian 检查代码、测试，识别观测不一致并停止 |
| `.mjs` Cordis 插件热加载/更新 | 真实 registry 的组件测试通过；**被测任务没有选择这条路径** |
| ClawSpine Core 任意热替换 / 完整 RSI | **未实现验收**；无进程状态迁移、并行沙盒、自复制测试 |
| VLA 固化、持续学习、未见任务迁移 | **本轮未做** |
| 完整抓取、携带、入筐释放 | **未通过** |

两段共 25 次物理准入，25 次停稳、25 次完整身份 Core 释放 ACK；真实物理子步 25,324。
模型原生响应共 133 条，另有 5 条失败 attempt 记录；不同于 138 次成功模型响应。
VLA 查询为 **0**。停稳和资源释放成立，不代表夹持得到维持或物理任务成功。

模型生成的 `palm_servo.py` 两段 SHA256 相同：
`d0e1006fdde9d9407606015a52367db9b0e5089a99a0cd10676621e0a6570ced`。
源码、副本哈希、原生 journal 地址和逐段数据见交付目录的 `evidence.json`。

## 5. 两项基础设施问题及责任边界

### A. Jacobian 的参考点声明错误：段间已修复并核验

原始 PhysX Jacobian 是世界系、link **质心**处的空间速度映射，却被接口声明为
link origin。被测模型自行用 FK 差分发现约 0.06214 m/rad 的线速度映射偏差，并停止。
外层核对真实 COM 数据及
[NVIDIA PhysX Articulations 文档](https://nvidia-omniverse.github.io/PhysX/physx/5.5.0/docs/Articulations.html#jacobian)，
修正观测换算 `Jv_origin = Jv_COM + skew(COM-origin) @ Jw`，不写死偏移，也没有修模型 IK。

非零 COM 的回归测试通过。第二段真正 ready 状态上的检查结果：左右最大线性误差
分别 `1.96e-7`、`1.76e-7 m/rad`，角速度映射误差不超过 `4.85e-7`。
FK 检查器由被测模型编写；外层补充 API 语义和非零 COM 解析测试，不声称另写了一套
独立 FK。原错误状态、源码快照和第一段失败录像未修改。

### B. 正常完成时的实测角度 hold 破坏夹持：录像后发现

第二段执行 `1a1075f9-9f25-4b53-b627-57de5cac4cb3` 的原始物理数据：

| 仿真时刻 | 控制状态 | 箱子中心 z | 左/右接触力 | 现象 |
|---|---|---:|---:|---|
| 40.920 s | 模型 LR active | 0.17485 m | 22.23 / 25.07 N | 箱底离初始支持面 **0.08548 m** |
| 40.925 s | 正常完成 → measured-hold | 0.17458 m | 6.23 / 6.00 N | 目标角被替换为实测角 |
| 41.005 s | measured-hold | 0.13962 m | 0 / 0 N | 竖直速度 −0.797 m/s，箱子下落 |

这不是用户急停触发的放手。旧 `hold_action()` 用实测角覆盖位置目标，会消除接触时
依靠位置误差建立的预压力；时间序列与实现强烈支持这一机制，但本轮没有受控反事实
物理实验，不能声称更换 hold 后一定完成搬运。之后的动作把箱子推到货架后方地面。
最终箱中心 `(1.14956, -0.00810, -0.69500)`，远在蓝筐 XY 范围之外。

被测模型自己的 `continuation-report.md` 漏报了短暂双侧抬起、也只估计了任务时长。
该自述原样保留；这里采用外层物理审计，不能用模型自述替代测量。

本问题暴露了初始环境未达到“无初始 bug”的要求。**源码中的后续 hold 修复属于
试验后版本，不在这些视频中**：正常完成保留最后实际施加的上肢目标并清零底盘速度，
下一段继承目标；错误/取消仍采用实测保持，能覆盖正在进行的正常完成 drain。
其验证限定为带跟踪误差的 CPU 控制循环回归，不追加模型时间，也不声称已经重新完成
物理抓取。模型要如何维持/解除夹持仍属于可演进控制器，不加入箱子专用门禁。

## 6. 完整原始视频与证据

两段均为实际独立 Chrome 窗口 X11 录制，2560×1440、15 fps、H.264，无音频。
内置 Browser 初始化失败后使用本机独立 Chrome/Xvfb，没有重建聊天页面或回放日志
制造视频。两相机、原生 Chat/Trajectory、工具参数/结果及 Stop robot 同屏可见。
画面上的 `CAMERA PAIR UNVERIFIED` 保留：它们是真实帧，但 UI 未完成严格配对验证，
不能以同屏显示推断精确同步。完整 journal 可查看没有在视频滚动区域展开的全部调用。

- [第一段完整录像（17:51.73，33.3 MB）](/home/user/.local/state/clawspine/rsi-deliveries/stage1-20260913.gnDFjh/part-1/dsh-live.mp4)
- [第二段完整录像（12:09.20，26.0 MB）](/home/user/.local/state/clawspine/rsi-deliveries/stage1-20260913.gnDFjh/part-2/dsh-live.mp4)
- [完整统计 / 原始记录索引](/home/user/.local/state/clawspine/rsi-deliveries/stage1-20260913.gnDFjh/summary.json)
- [抬起→保持→掉落的逐子步数据](/home/user/.local/state/clawspine/rsi-deliveries/stage1-20260913.gnDFjh/part-2/hold-transition.json)
- [段间真实状态 Jacobian 核验](/home/user/.local/state/clawspine/unified-runs/run.bdkA7r/kinematics-verification/result.json)

第二段约 **08:26** 附近可看双手抬箱及随后的掉落；这是按采集墙钟估计的视频位置，
网页相机存在刷新延迟，不把播放器秒数当精确物理时刻。下图直接抽自该完整录像：

![真实 DSH 原生 trajectory 与双相机](/home/user/.local/state/clawspine/rsi-deliveries/stage1-20260913.gnDFjh/part-2/video-08m26s.png)

原始 run 目录分别为 `~/.local/state/clawspine/unified-runs/run.etJig5`、`run.bdkA7r`。
其中 `physical/audit.jsonl`、`events.jsonl`、`media/frames.jsonl`、`snapshot/`、
`experiment/`、原生 `session.v3.jsonl.zstd` 均保留。交付目录包含视频、模型代码副本和
索引，**不是复制全部约 17 GB 相机原帧的便携归档**。不要删除原 run 目录；不要公开
整个 DSH home，其中有私有认证引用。视频 SHA 和 journal SHA 在逐段 evidence 中。

## 7. 重新启动环境（不自动派任务）

后续启动体验修复：当前版本会直接打印认证入口，根地址自动发现机器人和默认会话，
无需手工读取 run.json。最新内网/Tailscale命令与验证边界见
[原生 DSH 启动说明](native-dsh-startup.md)；下文保留本次历史试验的操作说明。

```bash
cd /home/user/develop/ClawSpineDev/ClawSpine
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_rsi.mjs
```

前提为本机已有的镜像/场景和已完成的订阅登录；先停止占用 8889 的旧 DSH，启动器
不终止别人的服务，也不换端口。默认构建当前版本，不建议修改源码后使用 `--skip-build`。
等待 native session ready，再访问 `http://127.0.0.1:8889`；认证 URL 在终端提示的
私有 run 目录 `run.json` 的 `webUrl` 中，不要提交或公开。新入口无 Mission Operator
步骤，直接使用已创建的普通 GPT-6 会话；右侧 Dashboard 可分屏监看。Ctrl-C 清理本次
拥有的服务。该交互启动器不会自动派发任务，也没有自行启动 30 分钟实验计时器。

要在**后续独立实验**使用同样的完整录屏与截止，保留启动终端，另开终端：

```bash
node scripts/rsi/record-task.mjs --run-dir /absolute/path/to/the/new/run
```

它先生成 `experiment/browser/before-task.png`，人工查看真实双相机与原生会话后在该
终端输入 `start`，才派发本报告的任务并启动 1800 秒截止。`stop` 提前停止，
`chat` / `trajectory` 只切换显示。不要指向本次已完成的两个 run；脚本拒绝覆盖。

## 8. 验证边界与收尾

运行时、UI、平台、录屏和机器人数据转换的针对性测试已执行；具体最终回归结果见
交付目录 `checks.md`。这些测试不等价于抓取成功，试验后的 hold 改动也没有追加 GPU
任务验收。本轮源码未自动 Git 提交/推送，已有 dsh 分支及无关 iPlanner 改动保留。

两个实际模型窗口结束后均完成停稳/Core 释放；拥有的 DSH、仿真容器、录屏与独立
Chrome 已停止，未终止其它用户工作负载。**重置卡使用 0 张**。

下一次最有价值的验证不是扩大任务集，而是在明示的新预算下确认接触时跨片段保持
正确，再检验同一简单搬运目标。本轮支持“薄服务允许模型自编控制模块”的可行性，
**尚不支持“模型已通过 RSI 学会完成搬运”或“第一阶段支架已无缺陷”的结论。**
