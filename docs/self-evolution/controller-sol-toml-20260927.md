# 主 Controller 切换 Sol/max 与统一 TOML

用户为降低成本指定主 Controller 使用 `gpt-6-sol / max`，并要求配置集中为TOML。唯一AI配置入口为 `~/.config/clawspine/ai-routes.toml`（0600），包含主Controller、恢复诊断、导航模型声明、Token Plan双key列表和优先级。可复制的无密钥示例见 `tools/self_evolution/examples/ai-routes.example.toml`。

启动和配置重载时，Controller从该文件读取外层controller/recovery路由，覆盖旧的冗余字段。运行的 `evolution.json` 只保留该文件引用，不再维护两组外层模型声明。恢复profile也指向该TOML；Codex transport profile保留端点协议、模型目录等接入信息。实际key不会复制到公开run配置或模型消息。

原生owner启动参数、执行记录、费用归属、对话以及故障后恢复接续都跟随配置。`max`作为合法推理档位透传；不改变普通科学评审或已冻结导航作业。已排队/运行的JobSpec保持原绑定，新回合采用新配置。修改TOML后用既有配置重载入口应用到未来任务，或在下一次启动时生效；错误配置不会静默回退模型。

恢复诊断保持 `bailian-token-plan / qwen3.8-max / high`，Token Plan顺序仍为key-2优先、key-1备用；当前导航按已记录额度错误使用key-1，救场选择key-2。导航TOML声明不能热改冻结测评条件，凭据仍在任务启动前物化。

[官方模型文档](https://developers.openai.com/api/docs/models/gpt-6-sol)明确支持max。实际原生Codex探针已经成功返回，执行回执为 `krill / gpt-6-sol / max`，SID `01a0e38f-3041-72a3-87c2-021bdf265953`，输入14986、输出6tokens；此前一次探针遗漏本地run_root，未启动进程，失败记录保留。没有据此宣称导航任务成功或固定百分比成本下降。

验证覆盖TOML读写、重载、双key顺序、脱敏、实际子进程argv、同SID恢复、旧JobSpec不改、恢复诊断/owner独立和对话读取统一配置。Dashboard现有动态模型展示已验证支持Sol/max，无需发布UI。运行发布、加载和owner接续证据在 `verification/controller-sol-toml-20260927/`。

发布任务 `t-a060356416da4916` 已完成，运行版本 `8ff3c7d703a784c18ac2-86cb39de` 已加载，138项发布检查通过。原会话 `01a0e1a5-5bfd-7ef0-afb8-22cfd4d4115b` 的新回合 `t-f5e713db01914878` 启动记录确认Sol/max。发布等待原冒烟58495按原时限退出与释放；该作业GPU容量不足及结果采集失败记录保留，没有为切换模型重提原试验。

旧私有JSON改名为 `.json.bak` 留作迁移备份；当前run和恢复profile均只引用TOML。主模型与恢复路由在公开run配置中只保留引用，读取后仅投影不含密钥的元数据。文件读回与公开源码/证据扫描通过。

为避免Sol调用显示未定价，增加独立的2026-09-27 Sol价格卡，旧Astra卡不改。输入/缓存读/缓存写/输出为2/0.2/2.5/10美元每百万tokens，保留长上下文规则；Krill沿用用户已有换算系数，仍标为估算而非账单。Dashboard483项测试和构建通过，发布 `dd470455ed873fca04cac098022af22fbd80af9dd4b2b36c360d79914c010e45`；8895/8908健康，API均返回Sol/max主模型和独立Qwen/high恢复模型。
