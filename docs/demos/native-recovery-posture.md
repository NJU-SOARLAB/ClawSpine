# 原生 DSH：恢复、仿真重启、姿态与 Ultra 修复

日期：2026-09-13。保留此前任务失败与录像；本轮是基础接口修复，不是新的抓取成功实验。
用户正在运行的 `run.rkfap8` / 8889 没有被停止、重启或加载新模块；新代码在下次启动生效。

## 为什么没有下蹲，为什么锁死

当前 Galileo 的真实控制器是 Arena **Homie V2**，不是 SONIC。原生 50D action 的
46 位本来就是 `base_height_command`，47–49 位是 `torso_orientation_rpy_cmd`；此前
whole-body / Python reflex 包装只开放上肢关节与底盘速度，把这些输入覆盖为
0.75 / 0 / 0 / 0。公开描述也写成固定高度，此外身体停止判断把低于 0.45 m 当跌倒。
所以模型的“固定高度手臂不可达”推理基于我们给它的残缺能力接口，不能简单归因于模型
不知道下蹲。SONIC 的下蹲能力并不能证明本次已部署 SONIC；不能只换一个 API 名称。

原生 Core 没有“掉箱即 ESTOP”的语义规则。旧 `emergency_stop` 工具把模型的停止
与人按 Stop 合并成同一个不可解除的锁存；又没有恢复/重启工具，导致任务失败成为死路。
本轮不增加箱子识别判据、固定重试次数或专用恢复 HR；计划与故障分析仍属于原生主 Agent。

## 新接口

| 入口 | 行为与边界 |
|---|---|
| `robot_runtime_info` | 明确 `environment=simulation/real/unknown`、停止来源、恢复/重启可用性；未配置环境不冒充仿真 |
| `idle_robot` | 停止当前段并等待实际排空，不锁存；掉落、抓取失败等普通任务反馈优先用此路径观察/恢复 |
| `emergency_stop` | 危险或无效控制时锁存模型来源停止；响应人类停止要求时设置 `humanRequested:true` |
| `recover_robot({reason})` | 仿真中允许解除模型来源停止；不重置场景、不重放动作、不解除人工停止；排空后回 BOOTING，实际健康检查再到 ACTIVE |
| Dashboard `Resume robot` | 通过同一原生认证 RPC 明确解除人工停止并重新检查；没有第二套账号或聊天逻辑 |
| `restart_simulation({reason})` | 仅明确配置的仿真：重启当前启动器拥有的身体容器，保留原生 Session、源码和此前证据；新场景是新尝试，不是完成任务 |
| `execute_whole_body` / Python Low Reflex 输出 | 增加可选 `bodyPosture.pelvisHeightM` 与 `bodyPosture.torsoOrientationRpy`（roll/pitch/yaw，rad） |
| `read_whole_body_state` | 同时返回实际测得的骨盆高度与控制器实际消费的姿态目标；目标值不是达成值 |

姿态输入经过当前 Homie 学习控制器，不写 root pose、不直接写场景关节、不瞬移、不附着箱子。
省略姿态时保留最后实际施加的目标；跨段/导航/取消不会无故回到 0.75 m 站立。上肢正常段末
保持与取消后的实测保持语义继续保留。VLA 模式原 `hold_action` 未替换。

控制器 JSON 可配置 `maxPelvisSpeedMps`（默认 0.2）、`maxTorsoSpeedRadps`（0.5）、
`maxBaseTiltRad`（1.3）；设 null 关闭对应实验限制。固定站高跌倒阈值改为身体倾斜与
实际低于支撑地面检查，不把正常降低骨盆或箱子落地当作同一故障。没有伪造“已验证下蹲范围”。

示例只说明参数结构，**不是已实测的姿态或地面拾取方案**：

```json
{
  "upperJointPositions": {},
  "velocity": {"frame": "body", "vx": 0, "vy": 0, "wz": 0},
  "bodyPosture": {"pelvisHeightM": 0.60, "torsoOrientationRpy": {"roll": 0, "pitch": 0, "yaw": 0}},
  "durationMs": 2000,
  "maxDurationMs": 60000
}
```

模型上下文要求：失败后观察实际状态、考虑可用全身姿态、修改策略或模块、记录简洁故障
教训；只有证据支持无法继续物理恢复或仿真不可用时才重启。重启后重新读取状态并注册
Python reflex；磁盘源码仍在，但容器内存注册表不在。不宣称这已训练出可靠恢复策略。

## 仿真生命周期

启动器提供随机端口的 **loopback-only** 生命周期服务，DSH 使用该运行专属 capability。
只重建匹配当前 run 标签的身体容器，不开放 Docker 管理 API、不重启 DSH、不改变机器人身份。
身体继续只监听本机。平台在操作期间暂停准入、先尝试排空并在重建后显式重连 description/clock、
清除旧相机与观测缓存，再做已有健康检查。人工停止如果在恢复过程中到达，仍然优先，
不会被完成回调覆盖。此前动作的资源回执不能靠超时伪造。任意同进程代码仍不是硬化沙盒：
公开工具的停止来源规则和人类指令不等于面对恶意模块的操作系统级隔离。

新状态写入 `physical/restarts/<generation>`，每次重启保留
`simulation-restarts/attempt-N.json`。原始场景和物理日志不覆盖。
首次启动等待最多 900 s；重启等待身体就绪 240 s，工具 HTTP 超时 300 s。
若在途执行无法取得实际排空，5 s 宽限到期不会伪造排空。明确仿真 reset 可以终止本次
身体容器：只有启动器证明旧进程已经终止，才使旧执行以“仿真重置中断”退场并释放 Core
资源；不伪造 measured drain / stopped / ACK，不向新仿真发送旧心跳或动作。
新身体启动失败也保留该终止事实和失败回执，可再次明确重试；没有终止证明时不解锁。
`restart_simulation` 不是任意操作系统进程管理工具，也不是现实机器人逃过排空的后门。

## Ultra

真实最小请求已复现订阅插件 0.9.0 的 HTTP 400：它把 UI 的 `ultra` 直接发为
`reasoning.effort`，服务端只接受到 `max`。
[GPT-6 API 官方参数](https://developers.openai.com/api/docs/models/gpt-6-astra)
列出 low/medium/high/xhigh/max；[Codex 官方模式](https://learn.chatgpt.com/docs/models)
把 Ultra 描述为最高推理配合自动委派。

新增可移除的普通 Cordis 兼容模块：保留 UI 的 Ultra 选择，在公开 `agent/request`
hook 将有效请求转换为 max，向原生上下文注入自主委派说明。原生 request/header 和
context trajectory 记录实际生效值。非 Ultra/非 Codex 请求不变，不创建固定 HR。
这是 **DSH 中的 max + 原生委派指导**，不是声称复刻 Codex 内部 Ultra 调度器。
OpenAI Docs 的核对决定了这一兼容语义；没有改动供应商包源码或静默换模型。

## 启动与手动验证

先在原终端正常结束旧启动器，然后：

```bash
cd /home/user/develop/ClawSpineDev/ClawSpine
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_rsi.mjs
```

首次使用新代码不要加 `--skip-build`。图形桌面下在原生 Session / Dashboard 就绪后
自动打开本机认证根地址。SSH/headless 只打印链接；`--open` 强制尝试打开，`--no-open`
关闭此行为。网页端口仍是 8889，内网/Tailscale 与首次链接认证方式不变。

恢复一个已关闭实例的原生会话时，显式提供旧 DSH home、原会话 UUID 和原机器人工作区：

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_rsi.mjs \
  --robot-workspace /path/to/old-run/agent-workspace \
  --resume-dsh-home /path/to/old-run/dsh-home \
  --resume-session-id 00000000-0000-4000-8000-000000000000
```

启动器把指定会话日志及旧 DSH home 的内容寻址附件复制到新的隔离 DSH home，再由
原生 session/create 幂等接管同一 UUID。附件必须随日志恢复；否则切换到会读取完整
视觉上下文的模型时会在请求前得到 `Attachment object is missing`。源 run 保持只读，
新仿真使用新容器、token、clock 和证据目录。

建议在原生会话分开检查：

1. 询问当前是仿真还是现实、真实控制器名称、姿态与恢复工具；检查 tool trajectory。
2. 选择 Ultra 做普通简短问答；检查有效 request effort=max 与兼容上下文。
3. 让模型观察实际姿态，尝试小幅降低骨盆并报告实测高度与双相机变化，不抓取。
4. 空闲时测试模型 emergency → recover；再按人工 Stop，确认模型不能解除，自己点击 Resume。
5. 明确要求一次仿真重置，检查 DSH 对话不消失、相机重连、generation 增加及旧记录保留。

## 本轮验证边界

最终回归：运行时 75、UI 111、平台 94、启动/网络/打开辅助 26、Python 控制基础 76
项通过；订阅/provider/canary/profile 脚本 21 项通过（其中含与启动测试重复的 5 项）。
平台包含 4 项真实原生 DSH/Core + 合成 HTTP 身体的恢复/重启集成，以及旧执行中断、
迟到消息隔离与停止证明的回归。两工作区构建和针对性类型检查通过。

已构建两个工作区并进行针对性类型、协议、姿态映射/保持、原生恢复和 Ultra request
回归；真实 Ultra 拒绝请求为单独无机器人工具的文本 canary。没有向正在运行的机器人
发动作，没有重启该实例，也没有新增 30 分钟实验。桌面实际自动打开、GPU 下蹲稳定性、
掉箱后的地面拾取成功率、真实 GPU 容器重启闭环与修复后的实时 Ultra 调用留给用户测试。
此前根地址/双相机烟测不是这些新能力的实测证明。
