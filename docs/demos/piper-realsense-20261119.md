# 2026-11-19 PiPER 与 RealSense 本机实测

测试使用 macOS、AgileX piper_sdk 0.6.2、python-can 4.6.1 和 python-can-candle 1.2.4。识别到两个 CAN 适配器。运动使用 `003000454548570220353731:0`。对另一个通道 `004900264548570220353731:0` 只读状态。D435 序列号为 `341323021846`。

首先用 SDK 直接测试。初步夹爪测试未测得位移，单独使能腕部也未取得运动回执。随后以六轴反馈姿态作为初始目标、全臂使能，发送 3% 速度、第六关节正向 1.8° 的往返。编码器读数依次为 −50.671°、−49.065°、−50.492°。失能待机后读数为 −50.638°。

之后启动 DSH 0.2.2-rc.5、Cordis 4.1.0 原生 headless 会话，配置 OpenRouter `deepseek/deepseek-v4.1-flash-1017`。模型调用已注册工具，驱动读取真机反馈。以下是三个独立会话的结果。

| 会话 | 操作 | 观测 |
| --- | --- | --- |
| `session-550e050b-ece1-49ae-b49c-4ea55a1cf41b` | 读取关节 | J6 −50.655°，六轴均失能，故障码 0 |
| `session-9ee30ab7-7823-4ad7-873a-1497ce51d5e7` | 1 次 J6 往返 | 起始 −50.655°，向外 −48.954°，返回 −50.586°，失能后 −50.646°。最终六轴失能，控制模式 0，故障码 0 |
| `session-a6b1b23b-5a33-4b55-a905-82ec5ec5017c` | 主相机取帧 1 次 | D435 640×480 JPEG，模型报告看到桌面上的两套机械臂。原生附件 SHA-256 `c4baa12556d9101cceca8c2d8e403ce5514f0fa8cfd2f51e86d4455111dffe4d` |

往返时全臂使能，J2、J3 在使能过程中靠近零位，J5 从起始 30.210° 到失能后 26.978°。macOS 本次成功打开的是 D435 的红外 UVC 端点。独立 RGB 和有尺度的深度流尚未验证。只实测了腕部小幅运动，绝对六轴定位、夹爪抓取和视觉引导抓取均无成功测量。

本机 `$HOME/.local/share/clawspine/piper/evidence/2026-11-19/` 保存 `read.jsonl`、`motion.jsonl`、`camera.jsonl` 和 `main-realsense.jpg`。对应 DSH v4 原生日志和附件保存在相邻的 `dsh-home` 中。

切换 Krill `gpt-6.2-astra` 后，原生会话 `session-25217c4d-7341-478d-b3ab-2b69711860ef` 调用 `read_joint_state` 一次，返回 J6 −50.646°、六轴失能和故障码 0。随后在 Chrome 中验证 DSH 原生 Robot Dashboard 已显示六轴角度及 640×480 D435 红外图像。本机证据目录另存 `astra-read.jsonl` 和 `astra-dashboard.png`。

双臂扩展后，Krill Astra 6.2 的原生会话 `session-5c3f1858-a5c4-4896-8240-0967e80ac1e4` 读取两台机械臂，arm1 第一次读取遇到通道锁，重试成功。仅 arm2 执行一次 J6 往返，编码器读数 0° → 1.713° → 0°，独立复读六轴均失能、故障码 0。Chrome 中两台 AgileX URDF 均渲染，12/12 个关节匹配真机反馈。证据为 `astra-arm2.jsonl` 和 `dual-urdf.png`。基座间距尚未实测。RGB-D 流代码支持 Z16 和 RGB8；截至此轮记录，实际验证仅取得红外图，普通用户的 libusb 采集被 macOS USB 权限拒绝。

随后按 SDK 序列号 `261322073726` 选择同一台 D435，USB 序列号继续用于匹配红外端点。Chrome 实际切换到 RGB 和 Depth，各自解码为 640×480。保存帧 `base-spacing.npz` 约 89.9% 像素有有效深度。基座立柱靠近底部的可见参考点 (93,288)、(534,285) 的三维距离为 0.626 m。面板采用约 0.63 m 的粗估间距，双臂朝向未标定。本机证据为 `rgb-dashboard.png`、`depth-dashboard.png` 和同一帧的 `d435-rgb.jpg`、`d435-depth.png`。

Astra 6.2 在会话 `session-0c802f35-590a-4705-8dd0-48927e83cdcc` 调用 `set_drive_enabled` 使能 arm1。独立复读 CAN 模式 1、六轴使能、故障码 0。上电后 J2 从 −2.874° 到 0°，J3 从 2.577° 到 0°，模型暂停使能 arm2；arm2 复读为待机失能、故障码 0。未执行比心。证据为 `astra-enable.jsonl`。

DSH Web 原生机器人会话使用 Krill Astra 6.2 自行使能 arm2，读取 D435 彩色与深度，并实际执行 12 次关节定位。两臂末端向内下弯、中央留有小间隙，两侧肘部超出画面。最终保持使能，两臂最近定位回执均已到位且故障码为 0。记录 `heart-native.jsonl`、实拍 `heart-final.jpg`。
