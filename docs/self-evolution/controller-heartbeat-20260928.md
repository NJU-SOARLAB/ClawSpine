# 主 Controller 半小时心跳

用户在2026-09-28明确要求每半小时唤醒主Controller检查状态，替代普通外部等待可能永久静止的行为。底层已有15秒调度循环继续负责机械派单；新增systemd用户timer只投递持久化 `native_heartbeat` 事件，不另起模型或第二调度器。

运行在每小时00、30分触发，具有Persistent补触发；停机期间错过多次不会补出多个模型回合。统一私有TOML的 `[controller_heartbeat]` 保存enabled和interval_seconds=1800；提示词在[heartbeat_prompt.md](../../tools/self_evolution/heartbeat_prompt.md)。修改间隔时同步timer日历频率与TOML间隔，避免二者口径不同。

职责：检查所有benchmark、当前同一算法版本、最近有效测量、排队/运行、未测依赖和资源释放；重新核实每项外部等待的证据、观察者和复查方式；有可推进的工作就实施并验证，科学研究交给独立方案agent。额度错误仅证明当时不可用，按既有授权进行必要的有界可用性检查，不猜reset、不重跑有效失败、不绕过提供方限制。无新方案本身不能被写成用户负责的外部依赖。

健康或没有有意义变化时只保存正常交接并返回 `HEARTBEAT_OK`，不重复报告、不发送外部消息。有新进展、完成、故障、恢复或需要用户动作才报告证据与下一步。

执行语义：

- 原主Controller SID/模型继续；有正在执行或已排队的owner时跳过本次，不打断或堆积心跳。
- 同时间段去重，未消费事件跨时间段合并；事件不是用户消息，不借此绕过暂停/停止/截止或provider refusal。
- 投递和消费时都核对enabled、活跃目标、停止、截止及恢复接管。主模型真实限制仍由已有有限恢复机制处理，心跳不会重置重试计数。
- 外部等待会被心跳事件重新唤醒；routine integrity完成不是主Controller心跳。
- meta及投影 `controller_heartbeat` 保存最近触发、事件ID、主回合、SID、交接与quiet回执，区别服务心跳和实际模型执行。

本机运行单元为 `clawspine-controller-heartbeat.timer` 和同名 `.service`，根目录绑定当前统一算法run。可用 `systemctl --user start clawspine-controller-heartbeat.service` 进行同入口测试，重复运行不会重复调用主模型。停止timer只取消定时唤醒，不取消已经启动的独立实验。

测试覆盖普通外部等待真实转owner任务、原SID恢复、同时间段去重、跨期合并、忙碌跳过、停止/禁用二次检查、主模型限制不触发自动重试、quiet交接和私有TOML读取。真实调用与timer回执另存当前run父目录 `verification/controller-heartbeat-20260928/`，不把CPU测试当真实模型执行。

已部署版本 `4dc99b80735f2826b1c3-86cb39de`，100项发布检查通过，主库406项Python回归通过。systemd service真实测试于北京时间13:12:48投递事件487，新owner回合`t-418012b7e4224bd6`使用原SID `01a0e400-0161-7fa2-be10-ad1d37608d2b`、Sol/high，无伪装用户消息。13:13:31重复触发返回owner_busy，未启动第二回合。

13:18:33该心跳回合正常完成并有acknowledged wait交接：核对到历史QUOTA之后仍有同提供方/模型成功请求，形成有来源报告；同时派发新的有界公开DEV配对反例诊断`t-c5d5c63a7e284470`，没有重跑导航任务或宣称额度现在恢复。等待该研究或下一心跳，原无限外部等待已实际被解除。timer enabled/active，正常日历为每小时00/30分，首次计划13:30。
