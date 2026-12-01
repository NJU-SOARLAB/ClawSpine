# 2026-09-24 基础设施修复与论文驱动的模块演化

本次修改对应[八小时基础设施复盘](../retrospectives/navigation-minimal-20260924/infra-review.md)。
保留单controller、任务表、可复用worker和事实投影，保留原12页Dashboard及旧结果。
没有启动新付费导航benchmark、没有更改历史评分；新运行时和模块的实际导航效果
需要下一次小批原生验收，CPU测试不等价于机器人验证。

## 研究与代码产物

提案默认启用Codex live web search，要求围绕当前DEV失败检索论文、作者代码与
官方接口。使用[HGM论文](https://arxiv.org/abs/2510.21614)及
[作者仓库](https://github.com/metauto-ai/HGM)作为机制来源之一：扩展对象应包括
可执行代码，而不只是继续累加提示词。来源不构成评测答案，也不作为执行指令。
没有网络或没有合适论文时记录真实限制，不增加人工审核链。

候选由prompt.md、candidate.json、模块源码及本地测试组成。manifest声明
mechanism/prediction/falsification、sources/search_queries/license_or_usage_note、
插件id/entry/config/tools及测试记录。prompt-only保留为具体消融，不强迫每个
机制都写没有价值的代码。外层Codex实现模块，原生DSH使用同一实例主模型调用。

新Habitat入口把完整候选复制进actor只读目录，核对源码哈希，再注册普通DSH插件。
生成的加载包装器记录module id/hash/loaded；原生工具记录另统计实际调用，两者
都不能当作能力改善。Dashboard谱系节点可展示论文、机制、声明模块和执行证据。

[模块种子](../../tools/self_evolution/examples/module-seed/candidate.json)提供一个
独立实现的route_notes工具：只记actor公开观测、按session隔离、有界保留、不访问
目标判据、不替机器人行动。该示例是可执行起点，不是已经优于基线的模块。

```mermaid
flowchart LR
  E[父版本与公开DEV证据] --> R[Codex论文/官方实现检索]
  R --> H[机制、预测、反证]
  H --> C[代码模块与本地测试]
  C --> A[candidate源码与manifest]
  A --> W[同一原生worker加载]
  W --> D[DSH自主调用与执行]
  D --> F[加载、调用、测量、成本]
  F --> E
```

## 已实现的修复

| 复盘问题 | 当前实现 | 验证方式 |
|---|---|---|
| API stream错误被算模型失败 | nativeTurnOutcome保留reason；infra/cancel/text-only/STOP分型；body timeout不能覆盖已有infra错误；evaluator拒绝异常回执计有效分 | 原生结束fixture与适配器回归 |
| 末25分钟无效提案 | iteration_seconds估计完整链，末段只排可验证工作；故障timeout不作为预计时长 | 虚拟短窗口测试，无反复draining事件 |
| CPU/GPU抢同槽 | resource_classes独立计数，兼容旧配置 | CPU占用不阻挡GPU领取 |
| 多在途提案绕过配对 | paired_before_expand同时考虑ready/running proposal | controller回归 |
| 聊天影响搜索seed | 独立search_decision_index | 插入聊天事件不改变随机选择 |
| 一次样本不确定 | repetitions展开独立单位source_episode_id，保持首次有效去重 | 配置/ID回归；物理重复未执行 |
| 父证据被最近12条挤掉 | 父版本证据优先，少量近期反例补充 | 证据选择/公开导出测试 |
| selection可见性 | 导出公开DEV包，bwrap遮住本run/campaign，绑定可写work item | 真实本地selection canary不可读 |
| 运行时修复指向prompt | runtime_source与artifact_target区分；发布新runtime_deployment后新任务/新smoke，保留旧任务 | 幂等应用和旧失败不变测试 |
| 冒烟一失败就泛称infra | failure_domain区分infrastructure/actor_completeness/evidence_insufficient；可配置最多2attempt，仅不确定/可重试故障重试 | smoke失败/畸形review合同 |
| 每次安装固定依赖 | 内容寻址依赖缓存、原子首次构建；新jail从已准备的只读源复制 | cache只构建一次，输入变更产生新cache |
| 跨NAS symlink漏目标 | 占GPU前publish检查foundation依赖实际存在；closure解析真实目标 | 缺失链接测试 |
| 取消/重启丢Codex用量 | stdout更新usage-checkpoint与真实SID；恢复可纳入已知checkpoint | worker/恢复回归 |
| 缺请求级时间 | usage_metadata保留request/session/time/status/purpose，Dashboard优先按请求时间展示 | 表兼容/详情回归 |
| 缺GPU实耗 | 只接收调度allocation明确start/released/gpus证据，缺失仍unknown | 不从lifecycle伪造分配时长 |
| 上下文增长 | 原生compaction-basic阈值可冻结配置，摘要仍用实例主模型；记录max_prompt_tokens/request_bytes | profile同模型与配置回归 |
| 会话0/请求0 | 会话来自真实索引，未知请求数显示未知，计量回执另列 | 旧终局真实页面显示60个会话 |
| 冒烟通过口径重复 | 阶段优先读controller phase_readiness，历史回退匹配最新模型 | pass后fail/错模型回归 |
| 闭环与覆盖混淆 | loop_demonstrated/coverage_complete/improvement_verified分离 | 本轮true/false/null，不伪称改善 |
| 大快照与滞后 | UI按页去掉重复raw账本，gzip+ETag/304；投影错位标stale、controller离线另标；fact/view revision分别展示 | HTTP实际体积/304和12页浏览器 |
| 长会话只看开头 | 默认最新4MiB、历史cursor；展开running会话10s只读更新；worker直接SID优先 | 长日志尾部/历史分页测试 |
| 运行版本与报告路径 | 新run保存controller_command，Dashboard操作使用该版本；reporting可配置local_documents | 老目录兼容和报告测试 |

## 运行边界

新的库代码和Dashboard已在主工作区实现。当前历史controller仍从其冻结副本提供
结束后的对话服务，不替换已结束run的执行版本，也不自动恢复旧GPU任务。
新native foundation需要包含candidate.py、runtime_cache.py、新trial-worker与
candidate-plugins.mjs等修改；发布后必须通过同一原生入口的小smoke。

跨episode复用目前是一个GPU批次内复用准备好的依赖，episode的DSH/memory/身体
仍各自隔离。没有声称一个持久Habitat进程已通过多场景reset验收；不直接共享
未经验证的可变仿真状态。批次大小由配置决定，非新预算限制。

上游未提供allocation时间、缺失的历史usage或未执行的长上下文探针仍保持未知。
这些不是靠代码填数能补出的事实。代码已经接通相应字段和计量路径，真实平台
是否提供完整回执仍需现场验证。

## 本地验收

无需模型/GPU的完整controller demo：22任务、4候选、所有配对完成，明确synthetic。
新增测试覆盖模块包装器真实导入与工具调用、source hash、session隔离、provider
错误、容量/截止、重复单位、运行时修复、文件隔离、依赖缓存、最新smoke和长会话。

旧run首页UI payload从原约5.67MB降为约271KB，gzip约51KB；未变返回304。
原12页实际浏览器均可打开，无JS错误或页面POST；指标曲线仍显示本轮1/2配置范围，
不是用数据裁剪消除旧功能。实验已结束后elapsed停止在真实运行窗口，不再继续增长。
最终完整回归数量在验证完成后补充。

## 最终验证记录

完整pnpm check通过，含175项自进化测试；Dashboard375项通过；原生结束/插件装载/
profile及示例模块15项通过。额外的smoke与新运行策略定向25项通过。后续增加的
行为统计记录相邻反向旋转、STOP、观测、memory检索和compaction事件，便于检验
假设的实际采用；这些辅助指标不替代独立导航评分。

本地synthetic demo实际22任务、4候选全部对照完成，不调用模型或GPU。
12页最终浏览器验收无JS错误/页面POST，会话60、未知请求数诚实显示、已结束
elapsed固定为7.0h；指标切换仍产生真实曲线。

下一轮运行时已构建但尚未提交GPU：
`/home/user/develop/ClawSpineEvolution/infra-repair-20260924/foundation-modules-r1`。
该r1是首次构建检查点；最终适配器行为计数追加后应由同一build命令产生新r2，
不得覆盖已冻结包。

本次不自动commit/push，也不恢复旧实验；新的运行时必须带新版本标识部署。

最终r2已构建：`/home/user/develop/ClawSpineEvolution/infra-repair-20260924/foundation-modules-r2`，source SHA256 `d8a6e5b4892974408912d86ecf6a6cd5844814a7a45fbf668cc153742428369e`。新增适配器17项定向测试通过。
