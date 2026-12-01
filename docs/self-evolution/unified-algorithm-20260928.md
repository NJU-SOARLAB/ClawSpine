# 统一算法与跨 benchmark 验证

用户纠正了旧轮的核心偏差：目标是一套通用导航算法在不同benchmark上验证，只有必要动作/观测适配不同，不能按R2R、RxR分别维护候选算法。

根因有两层。旧Store要求candidate.scope等于task.scope，同一候选不能跨范围；搜索、研究输出与投影沿用这个假设。旧Dashboard还把无候选绑定的两项基础设施任务显示成“实现1/2”，将30个历史候选的16个冒烟通过显示成当前缺项。历史失败没有明确关闭/替代语义，既容易被遗忘，也会永久拖低累计完成数。

新模式配置 `algorithm.mode="shared"`，一个candidate只捕获一份源码和哈希、一个父节点；`candidate_benchmarks`记录该算法在每个必测scope的冻结条件。任务保留scope与各自分母，但必须匹配同一artifact和冻结的模型、执行器、cohort、公共运行时。动作/观测适配差异单独记入条件；运行条件变化不通过复制相同源码、另起算法ID来冒充进化。

`candidate --id ID --artifact PATH`在共享模式省略scope，登记一次即建立全部必测范围关联；重复源码别名及单scope候选被拒绝。`native-tools select-version --candidate ID --reason ...`记录当前版本；`evaluate-version --candidate ID --key ...`一次登记所有范围的smoke、DEV和selection，selection依赖本范围DEV完成。重复同一冻结计划即使换key也复用原任务，不自动重试历史失败。

当前版本的覆盖表分别显示R2R/RxR的同版本冒烟、24 DEV、12 selection、缺项和所需动作。有效模型失败算已测，基础设施失败不算；某一scope完成不能代表该算法完成。主Controller诊断未测义务并安排有界修复，或明确 `close-version --disposition rejected|superseded --reason ...`。关闭只取消该版本尚未开始的任务，保留已测分数和原失败；仍在运行时先完成或明确取消并释放。研究角色提出一个通用机制及全部benchmark验证，不再各scope各提算法。

按用户明确选择，旧run停止并保留所有记录。作业58533先完成，其余58529/30/31/32/34停止，六个scheduler均确认released；中断episode不冒称正常结束。旧run最终581条有效记录仍属旧条件，不导入新分数。

新run `navigation-unified-algorithm-20260928` 位于 `/home/user/develop/ClawSpineEvolution/unified-navigation-20260928/navigation`。B0来自原始共同seed，源码hash `7e1a988dae097c5e91b238e616c118b0d85fe068b2e9956a0a6d31b2b9f18540`。公共runtime统一为已验的v9 `62823f834dc948c843f3af09511fd955e51c41daf013c506a3b071cf5d9f524e`；两边输入/评分/任务各自冻结，继续使用同一qwen3.8-flash。

截止仍为北京时间2026-09-29 04:12:00，不重置预算窗口、不延长时间。新基线为两套各24 DEV+12 selection，共72条；场景、原始自然语言任务和单trial限制沿用，仍属于本地固定描述性对照，不称官方完整split或封存集。主Controller Sol/high、研究Sol/low、恢复Qwenmax/high均从统一私有TOML读取，新owner使用新SID。Hindsight历史经验保留但旧分叉结论只是带来源的历史素材，用量从新独占journal边界归属。

444项运行测试通过；第一次测试使用系统Node22导致两项DSH检查不可用，改用项目声明Node24后全量通过。真实源码捕获、两个scope所有批次的启动绑定和原生模块注册预检通过；这不等于GPU smoke或导航成绩已通过。停止、发布与实际运行证据在旧run父目录 `verification/unified-algorithm-restart-20260928/` 和新run `preparation/`。

新运行代码 `5016a352297fc59c5a9e-86cb39de` 已加载，owner新SID `01a0e400-0161-7fa2-be10-ad1d37608d2b`，实际Sol/high。两个新预检通过；R2R smoke作业58563、RxR smoke作业58564均是新执行，旧score/smoke没有复制。RxR外层冒烟已通过；R2R body完成释放，但原生评审再次CODEX_POLICY_BLOCK，原结果uncertain保留，已将明确的同body窄范围补评审请求交接当前owner，不重跑body、不预设通过。当前尚无新基线测量，不报告导航改进。

后续当前owner已直接查看R2R保存的图片/动作/空间记忆/停止证据，按原八项登记pass，`body_reexecuted=false`；两侧DEV均已实际派发，新B0不是延续旧轮成绩。R2R原policy错误继续保留。还发现saved-smoke恢复只放开已done直接依赖，会遗漏等待DEV的零attempt selection；新增幂等依赖闭包恢复仅恢复同候选/范围/模型、从未执行的DEPENDENCY_UNAVAILABLE后继，ready仍等待原前置，不重跑任何已测。当前两selection已回ready；后续自动闭包修复31项测试通过，按运行作业排空发布。

当前提供方明确不支持hosted web_search；主/研究路由新增可关闭此参数的配置，研究普通联网访问论文原文/作者API保留。修正与依赖闭包一同排队发布，不为发布中断运行中的新测评。

用户确认基线测量与候选测量可以并行。Dashboard改为初始接入后分成“对照线”和“迭代线”，再汇合证据形成比较；移除基线→研究的串行依赖暗示，实际调度不改。“本版方案评审”只采用候选记录中的明确研究来源（支持结构字段，以及历史登记说明中可核验的研究task ID）；未关联时明确待关联，不借最近研究推定通过。B1引用的`t-e3769e55b0314be8`已完成，后续研究独立显示于结果分析，不再把全轮研究2/3当成本版前置进度。累计次数移入详情，基线准备阶段的新方案研究仍可同时活动。

该显示修复发布 `c742ff6c2deb5a431b2dae67fb4f1bdd27bcfc8f4b250c8a2e370ebebc9e1063`，496项测试通过；两站API健康，真实桌面/390px验证当前B1方案来源、无2/3计数和两条并行路径，原主页架构保留。证据 `unified-navigation-20260928/verification/parallel-workflow-20260928/`。

页面已切新run，只有一个B0/一条谱系，双范围矩阵各24/12。主流程只计当前版本，历史默认折叠；B0当前时仅初始冒烟高亮，后续候选循环显示“待首个新版本”，避免同一任务双重高亮。Dashboard491项测试和桌面/390px实际核验通过；最后页面版本 `6fec411768c3d94203eb4012913ac45a59389a447d29c426bf9107241f6226fa`。主库Node24 `pnpm check`通过。Hindsight新独占记账从journal offset48699开始，旧异步写入已终结，旧调用归属结清。
