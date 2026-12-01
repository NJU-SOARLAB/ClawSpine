# 共享树与新 Infra：DeepSeek V4.1 Flash 两小时短测

两小时短测已结束：北京时间 2026-09-29 **21:08:38 到期停止，21:08:49 完成最后一个本地进程的清理**。18 个真实云作业全部确认释放，运行状态 `finished`，无在途任务或未结束 attempt。树与原生并发链路已验证；两条工程缺项保留，相关修复进入未来新运行时。三天长测未启动，不能将本轮称为完整算法提升验证。

## 条件与版本

- 按用户要求先将此前工作提交并推送到 `main`：`d54afcd347af1356d1349e05c1aabe6586416952`，再从该提交创建 `tree_search`。
- 树与原生桥实现 `1a41221`，归档执行权限修复 `f2743c4`，收集/实施修复 `32c779e`，压缩路由与单题补缺 `f018c79`，恢复生命周期修复 `95f4bb7`。实现与边界见[实现记录](tree-search-implementation-20260929.md)，设计与论文见[统一算法树设计](tree-search-design-20260929.md)。
- 新运行 `tree-search-deepseek-2h-20260929`，北京时间 **19:08:39–21:08:38**；对应 UTC **11:08:39–13:08:38**。新数据库、会话及记忆库；不继承旧轮分数、冒烟或账单。
- 被测 actor 实际路由 `deepseek-direct`、API ID `deepseek-flash`，官方模型发现响应为 **DeepSeek-V4.1-Flash**；独立 DSH/Habitat 执行，thinking disabled。
- 外层 Owner 为 `gpt-6-sol/high`，研究 `gpt-6-sol/low`，恢复沿用 `qwen3.8-max/high`。前三个实施任务因 Worker 参数遗漏实际使用 Astra，真实模型及费用保留，显式模型传递已修复。
- 一份共同算法候选树，R2R-CE、RxR-CE 各冻结 **24 DEV + 12 selection**。冒烟单列、不计分；未测项不当成失败或成功。
- 用户 TOML 总卡数上限保留 **16**。公司 `md_ai_kit`、`baidu_bj_4090` 和共享 NAS；每作业卡数/批量由 Owner 在上限内安排。
- 本轮冻结 GPU foundation：`foundation-999aa66d010def9474fd`，source archive SHA-256 `a2de63ff7168ea3e83d0c37dbf6432b5b5980ba2fb59e0a732c596666578f161`。所有已准入导航 trial 都继续使用该版本。

原始工作目录：`/home/user/develop/ClawSpineEvolution/runs/tree-search-deepseek-2h-20260929/navigation`。`state.sqlite`、逐 attempt 的 `scheduler.json` / `remote-output`、`reports/short-test-summary.json` 是完整证据；本文件不替代原始台账。

## 已实际验证

研究提出不同机制，分别实施得到 `B0 → C1`、`B0 → C2`、`B0 → c-4bf5a3c39329439c`，未按 benchmark 分成两条算法路线。随后又提出以 C2 为父版本的提案；该次实施先因验证脚本可见性失败，修复后于 **20:55:19** 以真实 `gpt-6-sol/high` 启动第三次 attempt。它遇到流重连，并在截止时被取消，产物和原记录保留，没有登记为完成候选。已接受的一次持久树计划及各提案处置也保存在数据库中。

| 检查 | 实际证据 | 能说明什么 |
| --- | --- | --- |
| 单卡原生并发 | 正式批次中峰值 4 个独立 DSH/Habitat episode | 新 InfraScheduler 已连接完整原生执行 |
| 双卡原生并发 | jobs `59659`、`59660` 均峰值 6 episode；每卡 3 个 renderer | 两张真实分配 GPU 都被使用 |
| GPU 身份 | allocation UUID、GPU index、EGL→CUDA UUID 对应全部通过 | 未把主机可见卡当成任务专属卡 |
| 持续回传 | 作业仍运行时 evaluations 逐题入库 | 结果不等待整批结束才出现 |
| 双卡释放 | 上述两作业各 6/6 有效；native process 全部 released、provider active=0、无 quarantine | 完成与释放有各自事实 |
| Dashboard | 两端 8895/8908、桌面和 390px 检查；无 JS 错误或测试写请求 | 树、卡数、episode、费用及检测原界面保持可用 |

以上不证明同任务吞吐提高了多少，也不证明导航策略已改善。不同固定前缀上的 1 卡/2 卡批次不是速度或成功率的同条件对照。本次没有启用完整仿真快照复用，使用独立原生进程驻留；provider 许可仍是每 allocation 范围。

## 冒烟与部分测量

| 统一候选 | R2R-CE 冒烟 | RxR-CE 冒烟 | 处置 |
| --- | --- | --- | --- |
| B0 | fail：取回转向后观测，未取回公开要求的初始观测 | pass | 保留失败及基线缺项 |
| C1 | fail：未实际调用 STOP | fail：未实际调用 STOP | 分支休眠，源码与失败可供后续参考 |
| C2 | pass | pass | 两域继续固定前缀 DEV |
| c-4bf5a3c39329439c | fail：未 STOP、未取回初始观测 | pass | 保留已得 RxR DEV，分支休眠 |

底层清理成功不替代公开任务要求的 STOP。job `SUCCEEDED` 不等于 actor 完成任务；被判 fail 的冒烟没有因重收文件而改成 pass。

| 候选 / 范围 | 有效 DEV / 固定 DEV | 成功 / 有效 DEV | 本次剩余情况 |
| --- | --- | --- | --- |
| C2 / R2R-CE | 23 / 24 | 5 / 23 | 1 条工程缺项 |
| C2 / RxR-CE | 23 / 24 | 0 / 23 | 1 条工程缺项 |
| c-4bf5a3c39329439c / RxR-CE | 6 / 24 | 0 / 6 | 已测前缀保留，分支休眠 |

本次正式提交九个六题批次，共 54 个 candidate×episode 单元，得到 **52 条有效 DEV 和 2 条工程缺项**；失败题没有评价行，不能伪造 `valid=false` 行，更不能填成有效失败/成功。其余候选范围和 selection 没有正式测量。没有完整基线、完整 selection 比较或已确认 champion，不能宣称算法提升。

缺项分别绑定原任务 `t-268177fbcd2d44f9`（R2R，episode `a56489fea6c56aa806a05538`）和 `t-bd4f5a397ef5403e`（RxR）。Dashboard 保持不完整覆盖及明确失败来源。未来 `tree-retry-missing` 仅允许同一冻结条件下的工程补缺，排除已有效及在途样本，保留原任务/预留；整批已有有效结果时不能直接 `resume` 重跑。本轮两处修复需要新 foundation，所以没有用它跨版本补出完整成绩。

## 故障及修复的证据边界

1. **实施模型和隔离路径。** Worker 现在向树实施任务传递明确模型；验证脚本须与加载版本 SHA 一致且在隔离区外可读。第二次定位补上真实 `SOURCE/tools/self_evolution` leaf workspace，新增实际 bwrap/Node 注册检查。已产出且独立验证通过的原源码可通过 `tree-adopt` 登记；原失败 attempt 不删除。
2. **SSH 与补收。** 并行文件交接出现 pre-auth KEX 关闭。北京时间 **20:23:04** 发布 host-only transport revision：私有连接复用、跨进程四个传输槽、有界握手重试；不改 DNS/IP，也不改 GPU trial。明确 `NOT_SUBMITTED` 的原任务新建 attempt；修复后已完成的 job 只补收原证据。早期 C3 冒烟因旧收集重试逻辑实际启动过第二个 body，两个 attempt 均保留。新收集恢复核对原 job/run、算法哈希及逐题/汇总一致，保留旧失败和计费用量身份。
3. **平台排队。** `reports/cluster-queue-evidence.json` 显示汇总 66 张 free 中 CI 专用池占 64，普通非 CI 组只有 2 张。普通 workload 日志记录 GPU 不足及 taint/selector 不匹配；不能据总空闲数断言卡死，也没有证据证明换单卡一定更快。Owner 已接收此事实，排队作业仍受原截止约束。
4. **清理取消归因。** job `59666` 的身体已经 timeout/released，但旧 v6 将末尾正常清理记为 `client_disconnected`，阻止了已有的终态判别路径，造成一条 RxR 缺项。后续 foundation 在正常清理前标记取消原因，保留此前真实断流/超时。该修复通过 CPU/真实 HTTP 回归，未回写本轮冻结 GPU foundation，也未重新解释本轮结果。
5. **费用。** 真实 DeepSeek 请求/缓存 token 已计量；新增官方直连 CNY 峰谷价格、折扣 1，避免错误套用百炼/GPT 折扣。两端费用页面已发布；缺失用量保留为空，已知小计不能冒称完整账单。
6. **自动压缩的本地拒绝。** job `59664` 的 120 次真实 actor 上游请求全部 HTTP 200；最后 prompt 为 150134 tokens。真实 GPU 归档中的 DSH `0.1.5-rc.2` 压缩直接调用 LLM 服务，未提供导航 hook 设置的 temperature。代理返回空 400，pi-ai `0.85.1` 的兼容判别又把空 400 映射为 `CONTEXT_WINDOW_EXCEEDED`。新代码给压缩明确的 provider alias/路径，补入该用途的冻结缺省参数，保留同模型、上游、凭据、许可和用量记录；主调用仍严格校验。本地拒绝有结构化正文及脱敏记录。未修改 262144 本地窗口、`.23/.08` 阈值，未将这次误报当成官方窗口限制。
7. **恢复中的提案状态。** 恢复原实施任务时，原 proposal 曾仍显示 blocked；现在在同事务按原 task/proposal/parent 身份转回 implementing，搜索待办也计入，原失败 attempt 不变。截止取消后正确回到未完成状态。

最终 `95f4bb7` 的 Node 24 全量 `pnpm check` 通过，含 535 项编排回归、37 项 Infra 回归及全部 package 检查；随后一处结束态文案修正也通过两端构建和浏览器检查。压缩修复的 57 项 Node/Python 定向回归包含实际安装的 DSH summarizer → llm-pi-ai adapter → 本地 HTTP/SSE provider fixture，验证 alias、实际参数、共享许可、用量以及主调用仍拒绝错误参数；没有为这些回归启动 GPU 或请求官方模型。缺项恢复、旧路径兼容、等待重算及生命周期也有真实 Store/Controller 回归。实际 UI 证据在 run 上级 `verification/ui/final-acceptance/`、`verification/ui/closeout/`，最终日志 `/tmp/tree-short-closeout-check.log`。

## 终态与费用快照

`reports/short-test-infra-closeout.json` 对全部 **18 个真实 job** 做最终普通用户 detail 核对：run_id 匹配，cloud terminal 与 native release 都确认。12 个单卡作业、6 个双卡作业，16 个 scheduler SUCCEEDED、2 个 FAILED；这些是执行状态，不能替代上述导航结果。最后一个本地实施进程于 **21:08:49** 释放；没有截止后启动的新作业。

两端 Dashboard 收尾快照显示 `finished`、allocated/reserved/pending GPU 均为 0、active episode/task 为 0、champion 为空。统一入口 `doctor` 和新运行的 `assert_quiescent` 通过；旧辅助进程按同一入口重启后绑定一致。

收尾已知模型费用小计约 **¥44.22**，其中 DeepSeek 官方直连约 **¥36.99**；仍有 54 条用量未知记录，故为部分小计，不是完整结算。缺少准确 allocation 起止时，精确 GPU 小时保持未知，不把排队、初始化或上界时间当实际 GPU 账单。

## 下一轮准备

最终未来版本为 `foundation-613934334e1ef4855f64`，source archive SHA-256 `994f762e507009e439574556e6e3fbf3c39ae21677871a126b35f4470114b42e`，对应代码 `95f4bb7`。两域各 36 个输入只读预检首次通过；v6 和早期 future-v1/v2 均保留且原文件哈希未变。它包含本轮后续修复，但不能称这些修复已在本轮旧 foundation 上通过 GPU 测试。

模板位置：`/home/user/develop/ClawSpineEvolution/tree-search-20260929/preparation-future3d-v3/template`。确认当前运行已静止后，站点 TOML 只将 `fresh.template` 指向该模板，当前 active run、16 卡上限及其他字段均保持不变。没有继承截止时间、数据库、会话、分数或费用，未创建三天运行。

手动长测从新预检/冒烟开始，包含修复的运行时仍需在新轮次积累真实 GPU 证据。在本仓库 `tree_search` 工作目录中，可使用一行命令创建独立三天运行：

```bash
./scripts/evolution start --fresh --name "tree-search-deepseek-3d-$(date +%Y%m%d-%H%M%S)" --deadline "$(date -Iseconds -d '+3 days')"
```

该命令仅供用户手动执行，本次没有执行。不能通过延长本轮截止，把新 foundation 的结果拼到旧条件的两条缺项中。
