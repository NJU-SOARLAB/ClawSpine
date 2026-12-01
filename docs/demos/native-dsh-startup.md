# 原生 DSH：根地址启动、机器人发现与内网访问

2026-09-13。此次修复针对接入遗漏；用户此前停止服务是主动操作，未按崩溃归因。

同日后续新增的自动打开、恢复/重启、姿态与 Ultra 修复，见
[接口与手动测试说明](native-recovery-posture.md)。下文旧 GPU 烟测不代表新增能力已完成物理验收。

## 启动

```bash
cd /home/user/develop/ClawSpineDev/ClawSpine
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_rsi.mjs
```

一个命令构建并启动 DSH 与完整 Isaac headless / Galileo 单箱 / G1 环境。使用既有
镜像、资产和已经授权的 GPT-6 订阅插件；没有新账号、验证码或逐次操作审批。
不自动派发任务、不启动抓取或 30 分钟实验。保持启动终端；Ctrl-C 正常停止本次服务。

在本机图形桌面终端启动时，会在**真实机器人与默认原生 Session 就绪后**自动打开带
首次认证链接的 Dashboard。Linux 检测 `DISPLAY` / `WAYLAND_DISPLAY`；SSH 和无图形
会话默认只打印链接，避免在服务器桌面误开浏览器。`--no-open` 关闭自动打开；`--open`
显式调用本机桌面浏览器。浏览器启动失败不关闭 DSH，仍可使用终端中的链接。

默认端口 **8889**，原生入口默认 `--web-access lan`。终端在原生会话就绪后直接打印：

- 每个地址的首次认证链接：`http://地址:8889/?token=本次原生DSH令牌`
- 认证后可收藏的根地址：`http://地址:8889/`

首次点击对应地址的认证链接，DSH 自动 303 跳回干净根地址；随后可以直接打开根地址
或刷新。**不需要读取 run.json，不需要拼接 clawspine-session / clawspine-robot。**
未认证的全新浏览器直接请求根地址返回原生 401，这是保留的首次链接认证，不是机器人
断连。Cookie 按 host:port 绑定，换用另一个地址需使用那个地址的首次认证链接。
新建隔离部署可能需要重新交换该部署的链接；不承诺跨 profile 共用 Cookie。

当前主机地址：

| 用途 | 认证后根地址 | 已验证范围 |
|---|---|---|
| 本机 | http://127.0.0.1:8889/ | 本机实际浏览器 |
| 局域网 eth0 | http://172.31.1.47:8889/ | 本机浏览器通过该 HTTP Origin |
| Tailscale | http://198.51.100.76:8889/ | 本机浏览器通过该 HTTP Origin |

另一台设备应先获得终端打印的对应认证链接，再使用上表根地址。**尚未从第二台设备
验证路由、Tailscale ACL 或防火墙。** 同机访问本机 Tailscale IP 不能证明跨设备链路。
`robot.tail.example` 虽由 Tailscale 宣告，本机尚未解析成功，因此没有作为已验证
入口；自动启动信息只列可解析的 MagicDNS 名称。其它 VPN 接口地址按接口名标注，
本次未验证其跨设备可达性。

仅允许本机访问时：

```bash
ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_rsi.mjs --web-access local
```

如已有可用的内网 DNS，可增加 `--trusted-host your-hostname`。这是精确 Host 白名单，
不是配置 DNS；不接受通配符或指向其他端口的地址。通常不需要添加，启动器会发现
本机私有 IPv4 和 Tailscale 地址，不把 Docker bridge 或任意公网 IP 自动加入白名单。

## 修复方式

机器人目录来自平台的 `robots/list` / `robots/watch`，Connected 根据
`telemetryAvailable && synchronized` 判断。旧 Agent directory 仅用于兼容 HR 会话
展示，`runtimeAvailable=false, agents=[]` 不再被当作机器人掉线。Safety 状态独立展示，
人工停止后遥测仍在线时，应该显示 Connected + ESTOP，而非假报断连。

启动器在 profile 生成前分配默认原生 Session ID，随后创建同一个普通 DSH Session。
原生服务通过 `getSessionBinding()` 提供只读展示绑定，Host 将它附在机器人目录的
`nativeSessions` 中。没有增加新 HR、新模型循环、额外聊天逻辑或展示权限身份。

浏览器等待真实机器人与原生 Session 同步后，只进行一次默认打开，激活原生输入区和
Dashboard 分屏。手动换会话、New Session 或关闭分屏后不抢回；刷新后也保留用户选择。
原生对话、Trajectory、第一/第三人称相机与 Stop robot 沿用同一工作面。旧 fragment
深链接仍兼容，但不是普通启动的前置条件。

## 仿真身份与重启边界

原生 profile 显式声明 `environment: simulation`，不靠机器人名称猜测虚实。启动器为
本次仿真提供一个随机端口、仅监听 `127.0.0.1`、独立私有令牌保护的生命周期服务，
由原生 `restart_simulation` 工具调用。此服务不是额外的外网身体控制入口，不接受
任意场景修改、任意 Docker 容器或 shell 命令。

重启是**明确请求的世界状态重置**，而不是箱子坠落时自动重启：原生平台先暂停新动作
并短暂尝试排空控制器。若机器人跌倒或模拟器失去响应导致无法获得排空回执，不会
无限等待或伪造安全停止；启动器核对本次 run 标签并实际停止、移除它拥有的 body，
再启动新一代。`previousBodyTerminated: true` 只在原进程已被验证停止并移除后出具；
`drainObserved` 仍诚实记录为 `false` / `null`，它与物理排空是不同的证据。
新仿真启动失败也返回旧进程已结束的部分回执，但保持 `ready: false`；不能称为重启
成功或任务完成。已经退出的本次 body 同样可以重新启动。模型进程、原生会话、
工作区和已有生成代码保留；旧物理记录不覆盖，新一代记录写入
`physical/restarts/<generation>`，每次尝试有独立 `simulation-restarts/attempt-N.json`。
新仿真的 Low Reflex 内存注册表需重新注册，文件仍在工作区。人工 Stop 的解除仍由
原生运行时区分来源处理，生命周期服务自身不清除人类停止要求。

重试保留上一轮已验证的终止证据。如果新启动在容器创建前失败，回执明确标注复用
旧证据；如果 Docker 创建容器后才报错，下一轮仍追踪并核验这个准确名字与 run 标签。
查询确认未创建的尝试记录为 `attempted-container-verified-absent`，不冒充又杀死了进程。

本节描述新增实现；下面 `run.dmDD5S` 是**此前的根页面烟测**，不能视为已经验证本次
仿真重启或自动打开浏览器。新辅助回归覆盖桌面/SSH 打开策略、真实 loopback HTTP
认证、显式重启理由、并发重启互斥、未排空进程重置和失败后的部分回执；实际 GPU
重启结果应以最新报告为准。

## 实际 DSH 网络契约

核查对象是本机安装的 **DSH 0.1.5-alpha.1**，不是根据旧版本或转发可达性推断：

- `dsh-web-app/lib/startup.js` 拒绝 CLI `--host 0.0.0.0`。启动命令不传这个参数。
- `dsh-host-webserver/lib/index.js` 的公开 Config 支持 `127.0.0.1 | 0.0.0.0`。
  启动器用普通 Cordis profile 的 `webserver` 行配置真实监听，并配置
  `connection.trustedHosts`。没有反向代理或端口转发。
- `dsh-client-connection/lib/index.js` 的公开 `requestRejection(req)` 校验 Host、
  同 host:port Origin、跨站请求以及原生浏览器 Cookie。不可信 Host/Origin 返回 403，
  缺少有效 Cookie 返回 401。Cookie 为 HttpOnly / SameSite=Strict，原生默认 30 天。
- `/clawspine/media` 和 `/clawspine/model` 是插件独立路由，不会自动继承 `/api` 认证。
  现在显式复用同一个 `requestRejection`，不通过虚假的 TLS/external-auth 声明放行。
- 身体 HTTP 服务仍绑定 **127.0.0.1:28561**。Docker host networking 不改变这一绑定；
  只把 Web UI 改成网络监听。通过已认证 DSH 使用机器人工具仍是预期控制路径。

内网 HTTP 是明文，Tailscale 的跨设备传输由其隧道加密。`0.0.0.0` 是所有 IPv4
接口监听，**不等于已配置防火墙限制或“公网绝对不可达”**；本次没有更改防火墙、
Tailscale ACL 或路由。认证链接具有编码/机器人会话访问能力，只分享给可信使用者。

## 短烟测结果

实例：`run.dmDD5S`。使用真实 Isaac headless，未派发 LLM prompt、导航、抓取或其他
机器人动作；物理事件中没有任务准入。Browser 技能的连接初始化失败后，改用独立
Chrome/Xvfb 测试窗口，未读取或操作用户的浏览器配置。

| 检查 | 结果 |
|---|---|
| 三个地址的原生首次认证 → 根地址 | 全部通过，地址中无特殊 fragment |
| 真遥测、默认原生会话、分屏、双相机 | 全部通过；640×480 ego，960×540 第三人称 |
| 普通根地址再次访问及刷新重连 | 三个 Origin 均通过 |
| New Session 后等待、刷新、不强制跳回 | 实际本机浏览器通过；手动点击 Native session 可返回 |
| 旧 HR runtimeAvailable=false、agents=[] | 与真实 Connected 并存，不再显示旧错误文案 |
| 原生 Trajectory | 实际点击通过；本轮没有任务，因此没有新机器人 tool trajectory |
| 原生人工 Stop | 空闲状态实际点击通过，锁定 ESTOP，机器人连接仍显示 Connected |
| 相机 HTTP | 认证后 200；无 Cookie 401；错误 Origin 403 |
| API、机器人目录、模型资源的错误 Origin | 403 |
| 显式发送非可信 HTTP Host | 内网和 Tailscale 地址均返回 403 |
| 从内网/Tailscale地址连身体后端 28561 | 均 ECONNREFUSED；监听检查确认为 127.0.0.1 |
| 第二台设备 / MagicDNS | 未验证，不宣称通过 |

新版原生插件设置、日志采样及深度/点云说明见 [native-plugin-settings.md](native-plugin-settings.md)。
下面的验收记录属于此前版本，不用于证明新版设置已完成同一次验收。

完整浏览器轮次为 17.8 秒，另有短的 Trajectory/空闲 Stop 检查；只启动了一次真实仿真。
首次 UI 驱动因“新会话”按钮与同名会话行的选择歧义中止，修正测试定位后通过，记录
保留。另一次 Node fetch 伪造 Host 的检查被客户端改写，改用实际 HTTP 请求头后确认
403；不是以首次 401 当作 Host 校验通过。均未派发机器人任务或归因为服务崩溃。

- [通过的根页面烟测记录](/home/user/.local/state/clawspine/unified-runs/run.dmDD5S/root-entry-smoke.LgDZny/result.json)
- [实际人工停止与 Trajectory 记录](/home/user/.local/state/clawspine/unified-runs/run.dmDD5S/controls-smoke/result.json)
- [内网根页面截图](/home/user/.local/state/clawspine/unified-runs/run.dmDD5S/root-entry-smoke.LgDZny/browser-1/root.png)
- [Tailscale Origin 刷新截图](/home/user/.local/state/clawspine/unified-runs/run.dmDD5S/root-entry-smoke.LgDZny/browser-2/refreshed.png)

回归：运行时 70 项、UI 111 项、启动/网络/窗口辅助 26 项通过；类型检查、两工作区
实际启动构建、ABI/依赖边界和明文凭据扫描通过。没有宣称动作中取消、抓取算法、
跨设备链路或完整 RSI 在本次被重新验证。

烟测完成后主动正常停止本次服务，保留全部记录；没有自动提交 Git、覆盖历史产物或
改动无关 iPlanner 子模块。再次启动使用上面的单条命令。
