# 2026-09-26：Agent-native实施与首周运行

实现目录：`/home/user/develop/ClawSpineEvolution/agent-native-20260926/source`。
从主库`44d1a66`及现有84项改动创建隔离worktree；新增实现按基线hash检查后安全
归入主库，保留原有不相关工作。01:30时尚未提交；随后用户授权将本版整理并推送
Git，发布核查见下节。旧实验保持停止，旧成绩未导入。

## 01:55 发布核查快照

本轮已经出现实际的自主恢复：负责人在同一Codex SID中定位R2R的本地
`MODEL_CALL_LIMIT`被误报为上游`RATE_LIMIT`，修复终态分类并发布v2。旧失败保留；
新R2R/RxR冒烟均经外层Codex核验画面、动作、记忆检索、STOP和资源释放后通过。
详见[首周测量与修复记录](../benchmarks/navigation-week-20260926.md)。

RxR首批DEV有3条有效测量，成功0/3，均到达冻结的300秒任务时限。两个4090作业
57754/57755正在并行执行各3条DEV，尚无完整基线、selection或导航提升结论。
这次Git快照纳入已完成的v2修复，不停止或改动正在运行的试验。

Dashboard最近API巡检14/14通过，12页、图片及浏览器脚本检查通过。01:50时视频
检查因无已索引视频为证据不足；负责人随后生成7段观测帧回放，并发现生成脚本
缺少worker结构化回执，正在自行修复。这些回放不称为连续仿真录屏，尚不将新轮
视频播放记为验证通过。原有真实历史视频播放/跳转验证仍单独保留。

本次主库发布快照的`pnpm check`完整通过（包含252项self-evolution Python测试），
Dashboard独立386项测试及构建通过；密钥扫描与196个维护文档本地链接检查通过。
这些检查使用本地测试，不调用付费模型或提交GPU。此前隔离worktree的全量检查曾
遇到未复现的heartbeat异常，其原记录保留；本次主库完整运行没有出现该异常。

## 已实现和实测

| 部分 | 已实现 | 实证与边界 |
|---|---|---|
| 原生Codex负责人 | agent_native模式关闭Python自主plan/repair/selection；一个owner、原生exec/resume、真实权限、worker控制、事件与短交接 | 合成CPU故障由实际Krill/Astra high自行发现、修复、复测、记忆并发布；部署后同SID继续验证。不是机器人导航成绩 |
| 异步与恢复 | 同owner续接、异常退避、已读/已处理游标、等待释放槽、旧owner释放不明不双开 | CPU/fakeCLI与真实进程测试；当前轮次未人为制造所有灾难场景 |
| 自我发布 | 普通部署任务在turn/worker结束后捕获新版本、跑检查、保留依赖引用；启动检查与失败回滚 | 首次源码变化导致发布拒绝保留；后续由负责人自己固定快照并成功切换，不由本线程涂改状态 |
| Hindsight | 0.10.1自托管，PostgreSQL18.1+pgvector0.8.5；云生成/云768维embedding、rrf，无本地ML模型 | 5项真实协议/来源场景通过，API/PG重启后原operation恢复；备份restore到独立数据库24表成功 |
| 记忆工具 | retain/recall/reflect/get/operation_status/correct/supersede，来源卡、明确降级和不可变事件 | 默认Qwen抽取曾改名/猜缩写；verbatim窄对照2/2保持正文，正式bank未来写入改verbatim、停自动归纳；reflect仍属未验证综合 |
| 记忆计量 | request级provider/model/purpose用量，明确服务owner及字节区间，跨attempt去重，60秒同步 | 首73个实现阶段请求归CPU验证；新导航按后续offset单列，不重导历史；未知费用不填0 |
| Dashboard | 保留12页和现有UI，无登录，0.0.0.0；同owner对话，真实SID/模型、历史与排队/中断 | 实际消息进入CPU演练同SID并回复；正式8895切新周运行，历史站点保留 |
| GPT-6检测 | 真实profile发现与参考库覆盖；复用ModelTrace/AIG、手动Quick/Full，新增3项canary | Quick真实完成但ModelTrace样本不足，保留inconclusive；AIG token估算单列提示。canary3/3，旧探针effort不完整不能混作high对比或宣称无降智 |
| 程序检测 | API120秒、浏览器900秒，无付费请求；按incident变化回传同owner | 386 Node测试+构建、12页/筛选/谱系详情/同会话fixture通过；历史真实19.4秒视频play/seek通过。新轮尚无视频不伪造Demo |

Python完整suite 242项通过；其后记忆纠错/计量等23项针对性测试通过。
持续检查状态及本次测试回执位于运行根的`implementation/`和`dashboard-checks-*`。
这些测试不证明VLN效果提升，也不证明已完成一周耐久运行。

## 真实CPU闭环

验证run为`validation`，实际SID `01a0d977-6146-75d0-a072-a152b4e5bf7e`。
原worker因字符串与float直接求和失败；Codex保留原始版本、修复输入转换并登记
新worker，得到均值`7/3`和3条样本。它调用Hindsight保留带证据的合成工程经验，
再通过`native-tools deploy`完成新版本捕获、检查和加载。加载后同SID重新派发并
核验worker，最后明确complete。证据索引：`fixtures/native-validation-final.json`。

测试中暴露的问题没有隐藏：并行工程修改使第一次source hash过期，发布被拒；
旧版wait会被无关成功结果唤醒，已修；独立审查发现纠正旁路、journal写失败掩盖
上游成功、无效纠正提前失效旧知识，均补回归后修复。后续工程日志与真实调用费用
保留，不把实现阶段费用混进导航基线。

## 新一周运行

运行root：`/home/user/develop/ClawSpineEvolution/agent-native-20260926/navigation`。
开始：北京时间**2026-09-26 01:16:53**；截止：**2026-10-03 01:16:53**。
新controller：`clawspine-navigation-week-20260926`；初始SID
`01a0d992-0326-7bc1-a464-4db5c89f642f`。

GPU容量10、起步并行2；不是立即占满十卡。R2R/RxR各6 DEV、4 selection，总20条
复用未变任务输入的新测量，Qwen3.8-flash为DSH统一主模型。local VLN-CE-like条件
不称官方等价，后续候选/批次/研究由Codex决定，主线程低频观察基础设施。

资源预检57739实际RTX4090/570.195.03，4场景RGB和depth通过；本轮99项217.94MB
输入闭包重新核验通过。原无关2.7万项全量扫描超时后改用当前任务小闭包，未把超时
当NAS损坏，也未反复占卡。开发机仅发布/读取NAS，GPU经无影本地md-ai-kit调度。

01:25检查：RxR冒烟57742执行完成，外层Codex判pass，首批DEV已经开始；R2R冒烟
57741原生回执不完整，当前负责人正在自行诊断。此时没有新有效导航成绩，不宣布
基线完成或进化提高。实时结果以任务表和Dashboard为准。

## 已部署服务

| 服务 | 用途 |
|---|---|
| `clawspine-agent-native-navigation.service` | 真实Codex负责人和薄执行底座；没有旧Python自主研究循环 |
| `clawspine-evolution-dashboard.service` | 现有8895 Dashboard，新run绑定 |
| `clawspine-dashboard-monitor.service` | 持续程序巡检，异常按变化通知owner，正常无模型调用 |
| `clawspine-memory-postgres.service` | 持久PG，loopback5555 |
| `clawspine-memory-gateway.service` | 云模型协议与用量adapter，loopback8893 |
| `clawspine-hindsight.service` | Hindsight API，loopback8888 |
| `clawspine-memory-accounting.service` | 每60秒将新请求计入唯一usage账本 |
| `clawspine-agent-native-report.timer` | 每4小时用户身份同步飞书；终止时另同步一次 |
| `clawspine-agent-native-backup.timer` | 每12小时备份任务事实与记忆数据库 |
| `clawspine-agent-native-interface.service` | 实验服务正常结束后才接管显式聊天/检测；不重开实验 |

主Dashboard：[办公室私网](http://172.31.1.47:8895)、[Tailscale](http://198.51.100.76:8895)。
首周报告：[飞书实施与进展](https://example.feishu.cn/docx/CMz8dFBtsoR53Sxl4G9cpDUbndd)，
挂在既有任务计划下，创建身份user。文本报告与实时投影同源，不每轮向模型注入全文。

目前内网机器资源足够完成这套CPU服务；不为长期记忆占用GPU。PG通过固定本地
发行版独立运行并由systemd管理，尚未做多机HA，也不宣称达到远期千卡规模。
备份已经做过真实独立恢复；一周故障率/吞吐/记忆净收益仍需本轮测量。

## 后续自主工作的边界

Codex可以改DSH模块、自己的编排和记忆使用方法，通过新版本验证；不能改旧成绩、
当前trial或向机器人透露私有目标。Dashboard优化保留已接受功能，缺失功能不能
作为截图基线合法化。routine UI巡检免费，主动模型检查显式计量。
用户普通聊天不重启旧实验；停止指令停止派发并确认资源释放。

记忆目前对纠正bank采用保守排除派生结论，无法证明精确失效传播时明确回退；
这不是完美语义记忆。研究资料由Codex按需存来源、版本、假设/反例和代码入口，
不把网络调研内容自动变成高优先级指令。后续以有效实验、恢复时间、重复错误和
资源成本判断这套系统是否改进，不用更多日志、更多谱系节点替代结果。
