# ClawSpine × DSH × GR00T：移动操作验收

> 范围澄清（2026-09-12）：本页 7/10 是**同一搬箱技能的小扰动回归**，不能作为
> 多样化移动操作 benchmark 的达标结果。多对象、连续任务、不同 XY 起点及
> 导航难度覆盖采用独立的[场景任务设计流程](../benchmarks/scene-task-design.md)，
> 不覆盖、重算或复用本页旧任务作为新能力成绩。

状态：**2026-09-12 完整交叉验收通过，7/10（70%）**。十项真实自然语言任务及十段 DSH / 第一人称 / 第三人称原速录像均已完成。原生会话、物理数据、相机索引、录像与资源清理经独立关联核验；不是只凭代码测试或成功截图判定。

[十任务视频画廊](/home/user/.local/state/clawspine/arena-deliveries/20260911.PcI7WsON/index.html) · [最终验收 JSON](/home/user/.local/state/clawspine/arena-deliveries/20260911.PcI7WsON/final-acceptance.json) · [交付索引](/home/user/.local/state/clawspine/arena-deliveries/20260911.PcI7WsON/DELIVERY.md)

验收要求为固定十项中至少七项严格成功，所有失败保留在分母内。本次物理/Core成功为8/10，但第02项未通过原生终态链核验，仍记为失败，最终只报7/10。当前范围是下面明确说明的一个预训练移动搬箱任务族，不是十种任意操作技能。

## 能力边界

当前使用已下载并锁定的 GR00T N1.6 G1 Loco 双臂搬箱策略，在 Galileo 场景中将货架上的棕色箱子搬到相邻桌子的蓝筐。
这是一个训练过的移动操作任务族，不是任意物体、任意抓取姿态或任意新目标的通用 VLA。
10 个任务实例改变真实场景的箱子位置/朝向、蓝筐位置或机器人初始朝向，不把同一句命令的十种改写算成十种机器人技能。

仿真使用 Isaac Sim 5.1、CPU PhysX、GPU RTX 渲染和 GPU GR00T 推理。
真实 43DoF G1 的 50D 原生映射动作由 homie_v2 全身控制器执行；不同时启动旧版 29DoF LeggedLab 控制器。这里的“真实”指实际仿真传感器、动力学接触及模型推理，不指已经接入物理硬件。

模型为固定的 `nvidia/GN1x-Tuned-Arena-G1-Loco-Manipulation`（GR00T N1.6），权重 revision 为 `dfe74af855007f26093f362cd2d7a2f404b64b93`。当前采用原生固定手型与双臂接触搬箱，不能包装成任意物体抓取、灵巧手训练成果或“最新通用 GR00T 已全面适配”。官方模型卡将其定位为 Arena 移动抓放任务的微调模型，并注明仅供非商业使用；这些限制不会因本项目集成而消失。[NVIDIA 官方模型卡](https://huggingface.co/nvidia/GN1x-Tuned-Arena-G1-Loco-Manipulation)

## 项目框架

![ClawSpine、DSH、GR00T 与 Isaac 移动操作框架](arena-mobile-manipulation-framework.svg)

该图由仓库内的可编辑 SVG 定义，无远程图片或运行时依赖；它描述实现边界，不内嵌虚构成绩。

用户在 DSH 的原生 Mission Operator 会话提交自然语言，Operator 经 `submit_mission` 创建带可信身份的 Mission。Mission 必须先读实际场景目录，再将存在且匹配意图的完整 goal 交给 Manipulation HR。HR 读取当前相机和测量状态，仅调用一次 `execute_manipulation`，不输出关节指令，也没有重置或偷偷重试工具。

Core 独占 `chassis / arms / hands`，认证的本地后端接受同一 run/session/episode 的执行权。真实 GR00T 从头部 RGB 和机器人状态产生动作块，由原生映射及 WBC 控制实际仿真机器人。相机和高频遥测走独立媒体通道，不灌入聊天记录；任务、模型调用和工具指令仍保留在原生会话与 Trajectory。

这里的目标名称、别名和货架/桌子支撑关系来自经过验证的场景元数据与实际 USD
对象路径；位姿和相机由当前仿真实测。它不是新增的通用目标检测器。主 Agent 将
用户语言解析到当前可执行的结构化 goal，VLA 使用该预训练任务对应的原生
task description，不把任意用户句子直接变成关节命令，也不声称能执行训练范围
之外的目标。这种分层是当前 demo 的能力边界。

LLM 不位于每个关节命令的同步关键路径。Safety Intent Kernel 的审计对象是具备执行能力的 HR / Low Reflex 的意图或底层控制命令，不是逐个 actuator command；当前是明确的未实现占位，不能宣称已经提供学习型安全保障。
运行中断、Stop、失联和失败必须先撤销后续动作权限并等待实测停止；资源释放不能仅由模型自报。

必须区分三种时间约束：

|约束|作用|不代表什么|
|---|---|---|
|独立 1 s owner/HR 存活检查|发现宿主或执行所有者失联，撤销后续执行权|不是要求 LLM 在 1 s 内完成推理|
|Safeguard 语义审查期限|任务级批准，以及执行意图的异步风险分析；禁止意见可触发停止|不是每个控制周期同步等待 LLM|
|5 ms physics / 20 ms control|本次 CPU PhysX 与 WBC 仿真步长|不是 GPU PhysX 或真实硬件实时性验收|

后端推理等待不占用取消/控制锁；晚到的模型输出不能恢复已撤销的执行权。Stop 使用测得的 43 关节目标、零导航以及最后原生躯干指令进行保持，不通过强行开手、删除物体或退出进程冒充安全停止。只有实测 drain，再经 Core 独立确认释放资源，后端才可出具完成回执。

成功收尾也不应打断尚在撤离的手臂。目前分两阶段：先由实际采样确认箱子完整入筐、
有真实支撑、双手脱离且箱子低速连续 0.5 s，同时当前机器人与上身速度均低于原有
完成阈值，才请求结束原生策略并进入实测保持；随后仍须完整的 0.5 s 稳定停止与
Core 释放证据才能返回完成。这样不把“可以开始停止”与“已经停止”混为一谈。
0.25 s 手部无接触计时只作诊断。取消、失联或预算耗尽立即进入失败/取消停止流程，
不等成功条件，也不允许恢复已撤销的策略执行权。最终判据和预算没有放宽。

本机 Arena 的采样新鲜度使用经过 HTTP 往返范围校验的 Linux 单调时钟，且每个
后端生命周期都有独立 `clockId`；不假定容器与宿主的 `/proc` boot ID 相同。
UTC 捕获时间原样保留用于显示和诊断，时钟倒退不再被误认为传感器来自未来。
新格式的审计同时核验单调时间、帧序号与仿真时间；旧格式数据仍按其原有规则核验，
不能给旧记录补造未曾测量的单调时间。

## 固定任务集与计分

权威计划为 [task-suite.json](../../scripts/arena/task-suite.json)。每次正式验收先保存不可覆盖副本和 SHA-256。

|任务|seed|真实场景变化（官方随机重置之后、接收任务之前）|
|---|---:|---|
|01|42|基准场景|
|02|43|箱子世界 X −2 cm|
|03|44|箱子世界 X +2 cm|
|04|45|箱子世界 Y −2 cm|
|05|46|箱子世界 Y +2 cm|
|06|47|箱子偏航 −5°|
|07|48|箱子偏航 +5°|
|08|49|蓝筐世界 Y −3 cm|
|09|50|蓝筐世界 Y +3 cm|
|10|51|机器人初始偏航 +3°|

每个任务只计一次正式执行。失败、阻塞、超时和未运行项均保留在固定分母 10 中。开发排错单独归档，不能挑选重试成功结果替换正式失败。
模型生成的参数若在创建 Mission 之前就被原生 Host 以可核验的
`MISSION_SUBMISSION_PRE_DISPATCH_SCHEMA` 拒绝，可以在同一用户回合纠正格式。
这些失败的原始参数、回执和序号仍会保留，不等同于真实 Mission 或物理执行重试；
一旦有效提交已占用名额，后续失败、拒绝、取消均不会返还该回合的执行资格。
表中的 seed 用于场景重置，不是云端 LLM 或独立 GR00T 服务的逐次采样种子。
固定模型权重、场景清单与软件输入可复现实验配置，不保证逐 token、逐动作或总成绩
完全相同；本轮成绩也不是跨多次独立运行的置信区间。
本轮预注册标准采用 **至少 7/10 成功（70%）**，严格高于用户要求的 60% 下限；全部 10 个任务都必须有 DSH、第一人称、第三人称录像。任何录像缺失或证据身份不一致都会使最终交付不完整，即使物理成功数达标。

可执行自然语言示例（完整原文及对应 seed/扰动以固定 JSON 为准）：

> 请先查看当前场景，把货架上的棕色箱子搬到旁边桌子的蓝色筐里，放稳后松手并停止。只执行这一次搬运，按真实执行结果告诉我是否完成。

> The brown box is slightly rotated. Inspect it as it is now, transfer it from the shelf into the blue bin, let go, and remain stopped. Do not claim completion unless the physical execution confirms it.

> 蓝色筐的位置稍有变化。重新查看当前场景，将货架上的棕色箱子搬到蓝筐的实际位置并放入其中，然后松手停止。

这些命令描述目标与完成条件；模型需要从实时 `description.goals` 选择实际存在的 `taskId/objectId/sourceId/destinationId`，不能将文字里的方向或历史坐标当作传感器测量。拿杯子、开门、换任意目标等未训练任务应明确拒绝，不能为了凑够成功数替换场景或伪造执行。

成功要求原生持久化会话证明真实 Mission / Manipulation LLM 调用及同一条工具执行链，后端测量证明：

- 动态、重力开启、未挂接的箱子，由真实双侧接触举起至少 3 cm，持续接触至少 0.25 s。
- 双侧接触连续搬运至少 0.5 m，物体完整水平投影在蓝筐保守边界内，且有真实筐支撑接触。
- 双手脱离，物体与机器人线速度 ≤0.1 m/s，机器人角速度 ≤0.2 rad/s，上身最大关节速度 ≤0.2 rad/s，持续稳定至少 0.5 s。
- 真实控制器停止，Core 资源释放，回执 robot/session/run/episode/physical invocation 身份一致。

浅筐约 5 cm、箱子约 20 cm，“放入”不要求整个箱子低于筐沿，而要求其底部、水平包含与实际支撑接触满足判据。
仅对箱子和蓝筐显式关闭休眠，保证静置接触可持续测量；质量、摩擦、重力、模型/WBC 与验收阈值不变。

## 录制与证据

DSH 使用原生 Agent 会话和 Trajectory；第一/第三人称来自同一实际仿真，不用 URDF 预览替代第三人称录像。
最终交付需要保留原始物理 JSONL、帧时间索引、真实模型查询计数、会话回执、每例 MP4、失败原因，以及总成绩 JSON。
窗口录制辅助见 Playground 的 `tools/vla_isaac/RECORDING.md`；录制完成不等于任务完成。

每个正式任务的录制从提交指令前开始，到实测终态、HR/Mission 回执和用户可见结论后结束。录制器必须先输出 `CLAWSPINE_WINDOW_RECORDING_READY`：这是首次正编码帧数已写入 `recording.json` 的证明，不是“页面和相机均可见”的证明。正式录制前还需人工或真实屏幕视觉检查，确保选中的 DSH 窗口中原生会话、头部相机和观察相机同时可见，且观察视角没有用货架遮住抓取、搬运和放置过程。

头部图像为 640×480，观察相机为 960×540，取自同一次实际仿真渲染边界。帧索引同时保留墙钟时间、仿真时间、episode 和序号。合成/回放视频必须保留推理等待形成的静止时间；若另做仿真速度快放预览，须明确标注，不能伪装成与 DSH 同步的实时画面。

输入来源要如实区分：

|证据|可以证明|不能单独证明|
|---|---|---|
|原生 `user/message` 且文本完全匹配|任务确实进入受管 DSH 用户会话|用户是通过浏览器打字还是公共 native API 提交|
|`userIngress=native-api` 的提交器记录|测试使用与原生 UI 对应的公开消息入口|测试人员在网页上点击了发送|
|实际 DSH 窗口录像 + 视觉检查|真实原生会话和两路相机呈现在网页中|图像本身证明抓取、运输、停止或资源释放|
|原生模型事件和持久化 stream|可信 Harness 记录了指定 DeepSeek provider/model 的调用和结果|独立的供应商服务端 HTTP 投递审计|
|物理 JSONL + Core 回执 + 身份关联|本例的实测动作和释放条件可核验|可泛化到任意物体或物理硬件|

本轮 reader 明确输出 `user.ingress="not-recorded"`、`browserInteractionProven=false`，由提交器与录像的独立记录补充实际来源；不能从 `source.kind=user` 倒推出浏览器操作。验收过程中禁止脚本注入 Assistant 回复、直接调用模型工具或写入伪终态来代替真实 LLM。

每例最低证据集合如下（具体目录由 run 清单给出，不假设所有文件已存在）：

|文件/记录|用途|
|---|---|
|冻结的 `task-suite.json` 与 SHA-256|固定任务、阈值、分母和扰动，不事后换题|
|原生 Session v3 / Trajectory|用户 → Operator → Mission → HR → 工具 → 终态的真实调用链|
|`physical-samples.jsonl`|每个 physics step 的实际力、位姿、速度及物体状态|
|`physical-contacts.json`|严格物理 witness、真实 VLA 查询计数和策略来源|
|`core-receipt.json` + admission 记录|同一 episode 的 drain、资源释放与执行身份|
|`media/frames.jsonl` + 原始 PNG|两路相机的时间与来源，可重建并审查视频|
|每例 `dsh-live.mp4` + `recording.json`|实际窗口录屏与编码器完成证明|
|视觉检查截图及其 hash/时间/窗口 ID|三种真实视图确实显示，不能仅凭 encoder ready|
|每例任务结果和总成绩 JSON|完整保留所有 10 项，包括失败、超时与未运行|

只读会话核验器见 [RECEIPTS.md](../../scripts/arena/RECEIPTS.md)。它要求精确用户原文与 goal，拒绝离线/脚本模型替代，验证相机证据先于模型执行决策、Safeguard 批准和异步意图审查、一次物理执行，以及 Host canonical receipt 与 `manipulation_complete`、`mission_commit` 的一致性。它不会凭终态文字生成 `transportVerified` 或视频完整性；这些必须从独立物理 witness 与真实媒体核验获得。

## 启动

```bash
cd /home/user/develop/ClawSpineDev/ClawSpine
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 \
  node scripts/launch_dsh_arena.mjs \
  --scene-readiness /absolute/path/to/verified/arena-scene-readiness.json
```

在本机可使用已保存的场景就绪文件：
`/home/user/.local/state/clawspine/arena-deliveries/20260911.PcI7WsON/batch-06-run/scene-readiness.json`。
每次启动使用新的 run 目录（默认自动创建），不要复用已结束的验收 run。
本次验收服务已正常关闭并释放 GPU；视频画廊是离线交付物，不依赖服务继续运行。

需要已准备的固定 Docker 镜像/权重、GPU 0 至少 24,000 MiB 当前空闲显存、用户私有的 DeepSeek 环境文件。此值是启动门槛而非模型峰值占用保证；已有其他模型占用时应等待其自然释放或由用户自行安排资源，脚本不会擅自卸载。
该入口显式使用已验证的 no-sleep 测量配置；不会卸载其他模型，不会加载旧导航控制器，不将 API key 写入 YAML 或容器。
冷启动可需数分钟；认证后的浏览器入口保存于私有 `run.json`，不是通用公开链接。

启动日志出现 `Native DSH ready` 后，在另一终端运行以下代码打开真实原生主会话和
分屏 Dashboard（将参数替换为本次新 run 目录；认证 URL 不会打印到终端）：

```bash
node --input-type=module - /absolute/path/to/new-run/run.json <<'JS'
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const run = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (run.stage !== 'interactive') throw new Error('Wait for Native DSH ready');
const entry = new URL(run.webUrl);
entry.hash = 'clawspine-robot=g1-arena&clawspine-agent=mission-operator';
spawn('xdg-open', [entry.href], { stdio: 'ignore', detached: true }).unref();
JS
```

在 **Mission Operator** 中输入上述自然语言搬运指令，工具调用可在原生“轨迹”查看。
不带活动强类型 invocation 的内部 Mission/HR 会话仍是咨询模式；用户面向的
Operator 负责把新指令转换成可信 Mission，而不是要求用户手填 run ID。
要观察第一/第三人称，请只保留一个本次验收 DSH 页面，避免多个同源旧页面占满
浏览器 HTTP 长轮询连接池，导致相机请求排队。主终端 Ctrl-C 会撤销本实例执行权、
等待停止并清理其拥有的容器；不要用结束容器代替正常 Stop 验证。

在启动器保存的已认证 URL 后附加以下 fragment，可在新打开且尚未选择会话的页面，直接进入这台机器人的原生 Mission Operator，并打开现有分屏 Dashboard：

```text
#clawspine-robot=g1-arena&clawspine-agent=mission-operator
```

它使用 DSH 原生 `sessions.open()`，不是另一个路由器或聊天窗口。已经选中的编程/其他用户会话保持不变；没有匹配机器人时不会偷偷打开另一台。不要把含认证参数的完整 URL 放入公共文档、终端截图或视频。

正式验收与开发联调必须使用不同的 run/清单副本。启动器退出只负责本次拥有的进程和容器；它自己的退出成功不等于十任务验收通过。Isaac 使用 headless 运行时没有单独模拟器窗口，真实仿真画面来自 Dashboard 的相机，而不是“没有窗口所以没有启动”。

## 验收结果

本次最终 run：`cs-arena-60712e33597c`；固定清单 SHA-256：
`bffbdccaefb93531a01f06b9010e65803bbe1bb9ad4ded315aa3e0bdc7622b60`。
最终独立关联核验 `accepted=true`，完整链路 **7/10**；物理/Core **8/10**。

|任务|完整链路结果|实际完成的 VLA 查询|说明 / 原速三视图视频|
|---|---|---:|---|
|01|失败|0|初始策略查询期间触发 physical_sample_stale 保护，未应用原生策略动作；已实测停止。[视频](/home/user/.local/state/clawspine/arena-deliveries/20260911.PcI7WsON/batch-06-results/arena-task-01/recording/dsh-live.mp4)|
|02|失败|21|物理/Core完成，但缺少sourceId的一次被拒绝终态尝试也携带展示元数据，旧读回执器将其视为重复终态；不加分。[视频](/home/user/.local/state/clawspine/arena-deliveries/20260911.PcI7WsON/batch-06-results/arena-task-02/recording/dsh-live.mp4)|
|03|通过|25|拾取、接触搬运、入筐、释放、停止与Core释放均已核验。[视频](/home/user/.local/state/clawspine/arena-deliveries/20260911.PcI7WsON/batch-06-results/arena-task-03/recording/dsh-live.mp4)|
|04|通过|21|同上。[视频](/home/user/.local/state/clawspine/arena-deliveries/20260911.PcI7WsON/batch-06-results/arena-task-04/recording/dsh-live.mp4)|
|05|通过|26|同上。[视频](/home/user/.local/state/clawspine/arena-deliveries/20260911.PcI7WsON/batch-06-results/arena-task-05/recording/dsh-live.mp4)|
|06|通过|21|同上。[视频](/home/user/.local/state/clawspine/arena-deliveries/20260911.PcI7WsON/batch-06-results/arena-task-06/recording/dsh-live.mp4)|
|07|失败|60|原60s仿真/12000物理步预算耗尽，未满足稳定放置与释放判据；已实测停止。[视频](/home/user/.local/state/clawspine/arena-deliveries/20260911.PcI7WsON/batch-06-results/arena-task-07/recording/dsh-live.mp4)|
|08|通过|20|拾取、接触搬运、入筐、释放、停止与Core释放均已核验。[视频](/home/user/.local/state/clawspine/arena-deliveries/20260911.PcI7WsON/batch-06-results/arena-task-08/recording/dsh-live.mp4)|
|09|通过|31|同上。[视频](/home/user/.local/state/clawspine/arena-deliveries/20260911.PcI7WsON/batch-06-results/arena-task-09/recording/dsh-live.mp4)|
|10|通过|20|同上。[视频](/home/user/.local/state/clawspine/arena-deliveries/20260911.PcI7WsON/batch-06-results/arena-task-10/recording/dsh-live.mp4)|

独立重放全部 **50,358** 个物理样本、**2,542** 对原始相机帧；视频为
1920×1080、H.264、15fps。十段原片共抽取51帧（含第01项一次透明补抽），
实际目视检查44帧，每条至少两个活动episode时刻与相机索引精确对应；不宣称逐帧人工审片。
最终核验绑定并重新计算 **5,291** 个证据文件哈希；运行结束时579个冻结代码输入全未变化。
所有十项均已释放Core资源，拥有的测试容器与DSH正常清理、无强制DSH退出；驱动保护文件未改。

每例的Mission/HR/episode/physical invocation身份、模型调用次数、严格witness、
完整原文指令及证据哈希均可从画廊和最终JSON追溯。原始线上总成绩仍保持
`accepted=false`（运行当时等待独立核验），没有被覆盖；最终结论在单独的
`final-acceptance.json`。

此前批次完整保留，不与本轮拼接：第1轮1/10、第2轮1/10、第3轮3/10（中断，只有4条记录）、
第4轮6/10、第5轮线上3/10（物理/Core4/10）。所有开发canary与场景准备均不计正式分子。
这是不同软件版本逐步修复后的第6轮成绩，不是对相同已完成版本反复抽样直到挑出十条成功片。

仍有明确限制：第01项首次策略调用期间的新鲜度保护和第02项终态展示元数据与真实提交的区分
值得后续改进；本次没有为了加分放宽它们。模型对任意物体、任意新目标和真实硬件的能力未经本轮验收。

### 离线文档与十视频画廊

上方链接的 `index.html` 是本次已完成独立交叉核验的最终交付画廊。下面的通用
命令只生成原始线上成绩的诊断视图，因此仍会显示原始 `accepted=false`；
它不会覆盖或替代最终 `final-acceptance.json` 的结论。

已有正式 scoring 目录后，可生成不依赖外网的 HTML 视频画廊、Markdown 索引和本图的 SVG 副本：

```bash
node scripts/arena/render-report.mjs \
  --scoring-dir /absolute/path/to/scoring-directory \
  --basename report
```

生成 `report.html`、`report.md` 和 `report-framework.svg`；浏览器打开 HTML 后可逐例播放本地视频。此命令只读取 scoring 目录内冻结清单、成绩及固定位置的媒体/证据，不读取包含认证信息的 `run.json`。已存在的报告不会被覆盖；完成独立审计后如需再生成，使用新 basename（例如 `report-audited`）。

画廊固定展示全部 10 个任务槽位：失败显示原因，缺失录像/回执明确显示缺失。`preliminaryOnlineAcceptance=true` 不会升级 `accepted=false`，视频文件存在也不会被当作视觉审计通过。它是报告工具，不是第二套验收裁判；正式结论仍以独立核验后的成绩文件为准。

与本交付相关的轻量回归：

```bash
node --test test/manipulation-receipt.test.mjs \
  test/live-mission-receipt.test.mjs test/arena-report.test.mjs
corepack pnpm@11.7.0 --filter @clawspine/dsh-ui verify
```

文档与框架图自身没有授权物理机器人执行，也不替代后续真实硬件的独立安全评估。
