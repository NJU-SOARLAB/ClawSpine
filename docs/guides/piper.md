# PiPER 与 RealSense D435

`dsh:piper` 启动普通 DSH 会话，加载 ClawSpine native runtime 和 PiPER 插件。驱动通过 AgileX `piper_sdk` 在 1 Mbit/s CAN 上读写。macOS 使用 candleLight USB-CAN，Linux 的关节驱动使用 SocketCAN。主相机使用 RealSense SDK 的 RGB8 和 Z16。macOS AVFoundation 另可读取红外强度图。

## 配置与启动

安装 Node 24、Corepack、uv 和 ffmpeg，然后在仓库目录执行：

```sh
corepack pnpm@11.7.0 install --frozen-lockfile
corepack pnpm@11.7.0 build
base="$HOME/.local/share/clawspine/piper"
uv venv --python 3.13 "$base/venv"
uv pip install --python "$base/venv/bin/python" -r playground/tools/piper/requirements.txt
"$base/venv/bin/python" playground/tools/piper/driver.py list
```

在 `$HOME/.local/share/clawspine/piper/hardware.json` 指定一个 CAN 通道和相机序列号。可通过 `PIPER_CONFIG` 指定其他配置文件。以下是 SDK 首次联调使用的模型示例。当前本机默认使用 Krill `gpt-6.2-astra` 的 `openai-responses` 路由，地址沿用本机 Krill 配置。`apiKeyEnv` 引用环境凭据。macOS 可在 `keychainCredentials` 中按环境变量名配置 `service` 和 `account`，启动时读取对应钥匙串条目。

```json
{
  "channel": "003000454548570220353731:0",
  "serial": "341323021846",
  "sdkSerial": "261322073726",
  "selection": {"provider": "openrouter", "model": "deepseek/deepseek-v4.1-flash-1017"},
  "providers": {"openrouter": {"apiKeyEnv": "OPENROUTER_API_KEY", "api": "openai-completions", "models": [{"id": "deepseek/deepseek-v4.1-flash-1017"}]}}
}
```

`selection` 和 `providers` 可省略以采用 DSH 配置。启动器默认将会话、附件和工作目录保存在 `$HOME/.local/share/clawspine/piper` 下。本机已安装独立 Node 24，使用下列命令打开 Web 界面，或运行只读 CLI 测试：

```sh
export PATH="$HOME/.local/share/clawspine/piper/node/node_modules/.bin:$PATH"
corepack pnpm@11.7.0 dsh:piper web
corepack pnpm@11.7.0 dsh:piper headless '通过 look 看一下主相机和当前两臂状态。'
```

### ClawSpine v2 运行形态（默认 `operate` 档）

`dsh:piper` 默认以 ClawSpine v2 **`operate`** 档启动（可通过环境变量 `PIPER_PROFILE=develop` 或 `PIPER_PROFILE=benchmark` 切换回模块研发或冻结评测模式）：

- **常驻 100 Hz Body Daemon**（`playground/tools/piper/daemon.py`）：单进程常驻持有 CAN 连接与官方 URDF 运动学，通过 Unix Domain Socket NDJSON 与 DSH 插件通信，彻底消除短命子进程带来的 USB-CAN 锁冲突。硬件未插线或断电时以 `FAULT (offline)` 优雅启动，并每 1.5s 自动探测热插拔重连（重连后推送 `hardware.connected` 事件并切回 `READY`）。
- **确定性 L1 安全包络**（`playground/tools/piper/kinematics.py`）：在硬件指令发出前按 100 Hz 强制过滤关节限位、速度斜率、桌面 Z 保护与双臂 3D 胶囊最小间隙；碰撞或越界时软保持（`HOLD`）而非触发硬件急停。
- **开箱即用极简工具面**（由通用 `mountBodyPlugin` 从 Daemon Manifest 动态生成）：
  - 感知与预演：`look`（相机画面 + 实时状态摘要）、`check`（IK 可达性与 L1 碰撞/桌面间隙零风险干跑）
  - 动作技能（有界等待 + 原子资源锁 `arm1_arm`/`arm2_arm`/`arm1_gripper`/`arm2_gripper`）：`move_to`（笛卡尔绝对/相对移动）、`grasp`（力矩限幅闭合 + 本地接触检测）、`release`（张开夹爪）、`move_until_contact`（受护线性接触探测）、`move_joints`（低层关节角逃生口）、`bimanual_trajectory`（100 Hz 同步双臂轨迹）
  - 事件驱动与四态恢复：`watch` / `unwatch`（100 Hz 本地表达式监控与 `<10ms` `hold`/`slow` 反射）、`cancel_goal`、`stop`（软保持 `HOLD`，实机允许模型自动恢复）、`wait`、`resume`（通道签发一次性人工授权令牌恢复 `PAUSED` 与低位安全态下的可清除 `armStatus=1`；硬件真故障绝不软件清除）。
- **`operate` 默认收敛**：自动关闭 DSH 内置的 `tool-goal` / `goal-round-driver` / `tool-todo` / `tool-workflow` / `tool-agent-team` / `tool-web` / `tool-subagent`，避免多轮循环空转与无效子代理开销；RSI 模块开发工具默认隐藏（`PIPER_PROFILE=develop` 时开启）。

OS/宿主平台差异（macOS Keychain、AVFoundation/V4L2 回退采集、candleLight/SocketCAN 默认后端、RealSense `sudo` 提权）统一收口在 `playground/tools/piper/host_platform/` 下。底层单次 CLI 诊断脚本（`driver.py`、`move_pair.py`、`gripper.py`）继续保留用于独立硬件排障。

[本机实测记录](../demos/piper-realsense-20261119.md)

Web 启动器加载 `@clawspine/dsh-ui`，打开原生机器人会话的 Robot Dashboard。左侧 **ROBOTS → Native session** 可重新进入。面板轮询真机 CAN 状态和 D435 图像，角度按度显示。

### 双臂和 D435 RGB-D

`hardware.json` 的 `arms` 将 `arm1`、`arm2` 映射到不同的 CAN 通道。保留 `channel` 作为主会话的稳定标识。多臂配置中 `read_joint_state`、`move_joints` 和 `exercise_joint` 都要求指定 `arm`。当前运动工具逐次执行。

`serial` 是 USB 序列号，`sdkSerial` 是 RealSense SDK 枚举的设备序列号；本机两者不同。

运行跨平台脚本 `playground/tools/piper/start-realsense.sh`（macOS 也可双击薄封装 `playground/tools/piper/start-realsense.command`）。macOS 需安装 Homebrew `librealsense` 且 USB 接口捕获要求系统授权；Linux 通过 `pkg-config librealsense2` 编译并以 udev 普通用户权限直接采集。相机进程通过 SDK 获取同帧组 RGB8 和 Z16，深度对齐到 RGB。DSH 与图像处理使用普通用户权限。保持采集终端开启。面板主图下拉菜单选择 RGB、Depth 或当前可用的 IR；`read_camera` 的 `stream` 可选 `main`、`rgb`、`depth`。RGB-D 采集尚未运行时，自动主视图回退到明确标记的 UVC 红外图。

`~/.local/share/clawspine/piper/realsense/<serial>/aligned.npz` 保存最近一组彩色图、对齐的 16 位深度、米制比例及相机内参。复制一帧，查看该帧的 RGB，选取两处可见基座中心参考点的像素，然后用 `estimate-spacing.py <帧文件> u1 v1 u2 v2` 计算两点的三维距离。该值取决于选点和局部有效深度，不能单独确定两个基座的朝向。

本机使用 AgileX `piper_ros` 的 `piper_description`，版本 `ac41fcbcdda598f01b51cf6175ed9a24d0dacadc`。在本地缓存运行 `prepare-model.py <piper_description目录> <hardware.json> <模型输出目录>`，将配置项 `modelDir` 指向输出目录。模型用每个臂的编码器驱动关节。在配置 `mounts.<arm>.xyz` 和 `rpy`（米、弧度）并重新生成模型前，基座采用示意布局。
