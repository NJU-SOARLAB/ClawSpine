# 2026-09-26：原生 Codex controller 实施说明

一位原生 Codex 负责人决定研究、实施、任务编排与故障处理；Python 复用原有任务表、worker、资源回收和投影。`agent_native.enabled=true` 时不会调用旧 `plan/repair/selection` 或自动采纳修复策略。旧 v2 配置保持兼容。

## 启动及日常入口

配置示例：`tools/self_evolution/examples/agent-native.json`。复制后填写隔离 workspace 和真正授权目标；示例仅允许 CPU 验证，`max_gpus=0`。没有 token、费用或 GPU 卡时上限。并发资源槽位是容量，非消费预算。

```sh
python3 -m tools.self_evolution --root /absolute/new-run init --config /absolute/config.json
python3 -m tools.self_evolution.native_service --root /absolute/new-run
python3 -m tools.self_evolution --root /absolute/new-run native-tools inspect
python3 -m tools.self_evolution --root /absolute/new-run conversation send --id unique-message --text '查看当前任务并继续处理'
```

初始化只创建事实，不调用模型。服务启动后自然语言目标、消息和 worker 结果唤醒原生 `codex --profile krill exec`；后续使用明确 SID `exec resume`。`controller_id`、当前/前序 SID、会话历史、事件游标、等待和错误存储在同一 SQLite 的 meta/events 中。

负责人有实际 workspace 和运行目录工程权限。默认可信隔离环境 `danger-full-access`；不复制凭据到配置或结果。源码、配置与短职责版本可投影。不要给负责人套上候选机器人只能改插件的限制。

## 工具

- `enqueue`：已有任务入口，稳定 `--key` 去重，长任务立即返回 task ID。
- `candidate`：登记和捕获新版本，保留父版本与历史结果。
- `native-tools inspect [--task ID]`：真实任务/结果和负责人状态。
- `native-tools wait --reason ... [--task ID] [--seconds N]`：等待未结束任务或指定时间，省略任务时绑定已有在途任务；无任务、无时间的自主空等待不被接受。外部条件使用明确的等待类型、范围和所需动作，见[等待交接与恢复](empty-wait-recovery-20260926.md)。等待结束turn，不占worker的Codex槽。
- `native-tools continue/complete --reason ...`：明确后续责任或目标完成。
- `native-tools cancel --task ID --reason ...`：取消排队任务或请求真实执行器停止/释放已归属任务。
- `native-tools deploy --spec publication.json --key stable-id`：登记普通发布任务，当前 turn 与已有 worker 结束后执行。
- `native-tools wake --reason ...`：新证据唤醒同一负责人。`rotate` 要求当前 turn 结束，记录原因后才更换 SID。
- 整轮 `stop` 与 Dashboard 中断当前回复分开；停止的旧轮次不会因重连或记忆被启动。

`SELF_EVOLUTION_ROOT` 与 `SELF_EVOLUTION_TURN_ID` 由执行器提供，handoff 默认使用该 turn。负责人输出普通回复，原始 Codex reasoning 不进入 Dashboard；事实、回复、SID、token 与已使用工具产物可追踪。

## 发布闭环

发布 spec 的最小格式：

```json
{
  "source": "/absolute/isolated-source",
  "checks": [["python3", "-c", "import tools.self_evolution.controller"]]
}
```

应提供与实际修改相关的测试或工具行为检查。发布器捕获源目录和 SHA256、在捕获版本中运行 checks、验证版本未变化，写入 pending receipt，切换下一执行进程的 `controller_command.cwd`。运行 worker 先自然排空，不改运行中的计分 trial。

`native_service` 机械执行进程切换；新进程必须报告匹配的实际代码路径、负责人状态并持续存活至少 3 秒，才记录 loaded receipt。启动失败回滚代码配置，事实数据库不回退。加载事实回送同一负责人；负责人继续观察实际任务恢复，不能把发布进程返回 0 当成科学改进。

小型加载检查不可能保证永不发生延迟故障；稳定期后的未知错误通过原事件/恢复入口处理。无新代码发布时意外退出也会恢复原 owner，连续快速失败最多三次自动尝试并显式显示错误，避免无限付费空转。

## 可靠性与 Dashboard 契约

事件先落盘；turn 只读到 `read_event_id`，只有有动作、有效 handoff 或明确人工对话完成才推进 `handled_event_id`。缺交接或异常退出原 SID 恢复，指数退避；同事件连续三次没有进展进入 `blocked`，新消息/证据可再次唤醒。一个文件锁保证同一 run 只有一个执行底座。

Dashboard 原 `conversation send/list/cancel` 不变，消息任务由负责人消费，不再启动第二个聊天 agent。`conversation.controller` 与投影 `native_controller` 包含 `controller_id/current_session_id/session_history/status/wait/next_wake_at/last_error/execution/context_compaction_threshold/loaded_source/instructions_revision`。消息回复和执行任务绑定同一 SID；刷新与消息重试使用稳定 receipt ID，避免重复调用。

原 `integrity` 检测作为普通 command worker 接入，包括 conversation-only 模式。检测内容与 UI 由原有模块负责，本实现不以模型检测阻塞试验。

## 验证范围

覆盖原生 fake-CLI 子进程自主派真实 CPU worker、结束等待、结果续接同 SID；旧策略禁用；消息去重；取消回复不停止实验；整轮停止；进程恢复 SID；缺交接退避；发布排空；源快照/检查/失败保持旧配置。这里不将 fake CLI 测试声称为真实模型能力证明，真实 Krill 验证另记录。

## 依赖与安静等待

发布默认发现源目录原有 `node_modules` 并在捕获版本中建立明确的共享依赖引用，不复制大目录，也不 chmod 共享安装。`runtime_deps: [{path, target}]` 可显式覆盖；target 必须存在且为绝对路径，receipt 保存绑定与摘要。发布不是只读文件系统隔离，拥有工程权限的 agent 仍可改共享目录；应把共享安装当不可变依赖，只以新安装路径升级。

若存在 DSH runtime 包，发布从捕获版本实际 import cordis/system-prompt/tools，并记录入口路径与 SHA256；`runtime_imports` 可定义其他真实模块导入。导入失败不切换配置。源码检查通过不再掩盖丢失 node_modules。

正常 integrity 检测只更新事实与 Dashboard，不唤醒付费 controller，也不被当成它的工程进展；负责人显式 wait 该 task 或任务带 `notify_controller` 才送给负责人。完成态仍等待用户消息。

## 服务维护与单一负责人

自动发布使用 `service_stopping` 排空退出，不设置实验 `stopped`。`systemctl stop`/SIGTERM 则是明确停止当前服务和运行，记录停止并取消所属任务；再次启动服务不会隐式复活旧实验。请不要以覆盖 SQLite 状态进行维护重启。

异常恢复若无法确认旧原生进程组已释放，负责人显示 `NATIVE_OWNER_RELEASE_UNCONFIRMED`，禁止因为新消息到达而启动第二位同 SID owner；已知进程身份在确实消失后可观察恢复。身份缺失需要外部核对，不能猜测释放。

Dashboard monitor 在默认 `reports/dashboard-health`（可配 `dashboard_monitor.output_dir`）的 API/browser incident 变化被轻量读取，按 fingerprint/status 去重并送同一个负责人；稳定状态不创建模型调用。`dashboard_monitor.enabled=false` 可停通知，不删除证据。

记忆投影读取 `memory.config_file`，通过无模型 health/files 状态聚合，缓存 60 秒；记忆不可用不破坏 Dashboard。可配 `memory.usage_binding_file` 展示明确归属请求范围，其余 service usage 不冒充本轮账单。
